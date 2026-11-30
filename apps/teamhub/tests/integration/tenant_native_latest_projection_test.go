package integration_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/tests/testsupport/database"
)

func TestNativeLatestProjectionCoalescesConcurrentConsumers(t *testing.T) {
	allowParallelIntegrationTest(t)
	_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
	var calls atomic.Int32
	entered := make(chan struct{}, 4)
	release := make(chan struct{})
	documents := document.NewWithRuntime(pool, documentRuntimeStub{export: func(ctx context.Context, input document.ExportRuntimeRequest) (document.ExportRuntimeResult, error) {
		calls.Add(1)
		entered <- struct{}{}
		select {
		case <-release:
		case <-ctx.Done():
			return document.ExportRuntimeResult{}, ctx.Err()
		}
		content := []byte("shared native revision")
		return document.ExportRuntimeResult{
			MediaType: "text/markdown", Bytes: content,
			SizeBytes: int64(len(content)), SHA256: semanticDigest(content),
			CompleteAssetIDs: []string{}, CompleteThreadIDs: []string{}, Warnings: []string{},
		}, nil
	}}, objects)
	results := make(chan error, 4)
	for range 4 {
		go func() {
			projection, err := documents.LatestDocumentRuntimeProjection(t.Context(), "document_human_a")
			if err == nil && string(projection.Bytes) != "shared native revision" {
				err = errors.New("consumer received a different native revision")
			}
			results <- err
		}()
	}
	select {
	case <-entered:
	case <-time.After(30 * time.Second):
		close(release)
		t.Fatal("native computation did not start")
	}
	// Give all consumers time to reach the same deliberately blocked compute.
	select {
	case <-time.After(200 * time.Millisecond):
	case <-t.Context().Done():
	}
	close(release)
	for range 4 {
		if err := <-results; err != nil {
			t.Error(err)
		}
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("four consumers computed the same frozen revision %d times; want once", got)
	}
	t.Run("one canceled consumer preserves remaining compute", func(t *testing.T) {
		if _, err := pool.Exec(t.Context(), `DELETE FROM document_latest_projections WHERE document_id='document_human_a' AND representation_format='markdown'`); err != nil {
			t.Fatal(err)
		}
		entered := make(chan struct{}, 2)
		release := make(chan struct{})
		var computations atomic.Int32
		service := document.NewWithRuntime(pool, documentRuntimeStub{export: func(ctx context.Context, input document.ExportRuntimeRequest) (document.ExportRuntimeResult, error) {
			computations.Add(1)
			entered <- struct{}{}
			select {
			case <-release:
			case <-ctx.Done():
				return document.ExportRuntimeResult{}, ctx.Err()
			}
			content := []byte("surviving consumer")
			return document.ExportRuntimeResult{MediaType: "text/markdown", Bytes: content, SizeBytes: int64(len(content)), SHA256: semanticDigest(content), CompleteAssetIDs: []string{}, CompleteThreadIDs: []string{}, Warnings: []string{}}, nil
		}}, objects)
		firstCtx, cancel := context.WithCancel(t.Context())
		defer cancel()
		first := make(chan error, 1)
		second := make(chan error, 1)
		go func() { _, err := service.LatestDocumentRuntimeProjection(firstCtx, "document_human_a"); first <- err }()
		select {
		case <-entered:
		case <-time.After(30 * time.Second):
			close(release)
			t.Fatal("compute did not start")
		}
		go func() {
			projection, err := service.LatestDocumentRuntimeProjection(t.Context(), "document_human_a")
			if err == nil && string(projection.Bytes) != "surviving consumer" {
				err = errors.New("wrong surviving result")
			}
			second <- err
		}()
		time.Sleep(200 * time.Millisecond)
		cancel()
		if err := <-first; !errors.Is(err, context.Canceled) {
			close(release)
			t.Fatalf("canceled consumer: %v", err)
		}
		close(release)
		if err := <-second; err != nil {
			t.Fatal(err)
		}
		if computations.Load() != 1 {
			t.Fatalf("cancellation triggered duplicate compute: %d", computations.Load())
		}
	})
	t.Run("all canceled consumers allow retry", func(t *testing.T) {
		if _, err := pool.Exec(t.Context(), `DELETE FROM document_latest_projections WHERE document_id='document_human_a' AND representation_format='markdown'`); err != nil {
			t.Fatal(err)
		}
		entered, canceled := make(chan struct{}), make(chan struct{})
		var computations atomic.Int32
		service := document.NewWithRuntime(pool, documentRuntimeStub{export: func(ctx context.Context, input document.ExportRuntimeRequest) (document.ExportRuntimeResult, error) {
			if computations.Add(1) == 1 {
				close(entered)
				<-ctx.Done()
				close(canceled)
				return document.ExportRuntimeResult{}, ctx.Err()
			}
			content := []byte("retry result")
			return document.ExportRuntimeResult{MediaType: "text/markdown", Bytes: content, SizeBytes: int64(len(content)), SHA256: semanticDigest(content), CompleteAssetIDs: []string{}, CompleteThreadIDs: []string{}, Warnings: []string{}}, nil
		}}, objects)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		result := make(chan error, 1)
		go func() { _, err := service.LatestDocumentRuntimeProjection(ctx, "document_human_a"); result <- err }()
		select {
		case <-entered:
		case <-time.After(30 * time.Second):
			t.Fatal("compute did not start")
		}
		cancel()
		if err := <-result; !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled consumer: %v", err)
		}
		select {
		case <-canceled:
		case <-time.After(30 * time.Second):
			t.Fatal("abandoned compute not canceled")
		}
		projection, err := service.LatestDocumentRuntimeProjection(t.Context(), "document_human_a")
		if err != nil || string(projection.Bytes) != "retry result" || computations.Load() != 2 {
			t.Fatalf("retry result=%q calls=%d error=%v", projection.Bytes, computations.Load(), err)
		}
	})
}

func TestLatestReadRetriesSettlementSerializationFailure(t *testing.T) {
	allowParallelIntegrationTest(t)
	_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
	if _, err := pool.Exec(t.Context(), `
		CREATE SEQUENCE latest_settle_retry_test_seq;
		CREATE FUNCTION reject_latest_settle_once() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF nextval('latest_settle_retry_test_seq') = 1 THEN
				RAISE EXCEPTION 'latest settle serialization test' USING ERRCODE='40001';
			END IF;
			RETURN NEW;
		END $$;
		CREATE TRIGGER reject_latest_settle_once
			BEFORE INSERT OR UPDATE ON document_latest_projections
			FOR EACH ROW EXECUTE FUNCTION reject_latest_settle_once()`); err != nil {
		t.Fatal(err)
	}
	runtimeCalls := 0
	countingObjects := &countingLatestUploadStore{ObjectStore: objects}
	documents := document.NewWithRuntime(pool, documentRuntimeStub{export: func(
		_ context.Context,
		input document.ExportRuntimeRequest,
	) (document.ExportRuntimeResult, error) {
		runtimeCalls++
		content := []byte("# settle retry\n")
		return document.ExportRuntimeResult{
			MediaType: "text/markdown",
			Bytes:     content, SizeBytes: int64(len(content)), SHA256: semanticDigest(content),
			CompleteAssetIDs: []string{}, CompleteThreadIDs: []string{}, Warnings: []string{},
		}, nil
	}}, countingObjects)
	if _, err := documents.LatestDocumentRuntimeProjection(t.Context(), "document_human_a"); err != nil {
		t.Fatal(err)
	}
	var attempts int64
	if err := pool.QueryRow(t.Context(), `SELECT last_value FROM latest_settle_retry_test_seq`).Scan(&attempts); err != nil {
		t.Fatal(err)
	}
	if attempts != 2 {
		t.Fatalf("settle attempts=%d want=2 (one 40001 then success)", attempts)
	}
	var settled int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM document_latest_projections
		WHERE tenant_id='tenant_document_a' AND document_id='document_human_a'
		  AND revision_id='revision_semantic_base' AND representation_format='markdown'`).Scan(&settled); err != nil {
		t.Fatal(err)
	}
	if settled != 1 || runtimeCalls != 1 || countingObjects.puts.Load() != 1 {
		t.Fatalf("settled=%d runtime_calls=%d puts=%d want 1/1/1", settled, runtimeCalls, countingObjects.puts.Load())
	}
	var cleanupJobs int
	if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM river_job
		WHERE kind='document.latest_projection_object_cleanup'`).Scan(&cleanupJobs); err != nil || cleanupJobs != 1 {
		t.Fatalf("cleanup intent jobs=%d err=%v, want 1", cleanupJobs, err)
	}
}

type countingLatestUploadStore struct {
	artifactstore.ObjectStore
	puts atomic.Int32
}

func (s *countingLatestUploadStore) PutIfAbsent(ctx context.Context, key string, reader io.Reader, size int64, digest [32]byte) (artifactstore.Object, bool, error) {
	s.puts.Add(1)
	return s.ObjectStore.PutIfAbsent(ctx, key, reader, size, digest)
}

func TestLatestProjectionConcurrentSettlementsDoNotConflict(t *testing.T) {
	allowParallelIntegrationTest(t)
	_, pool, objects := newUnifiedDocumentSemanticMutationFixture(t)
	tracedPool, tracer := database.TracedPool(t, pool, 16)

	const docCount = 8
	baseState := []byte{1, 2, 3}
	baseDigest := semanticDigest(baseState)
	if _, err := pool.Exec(t.Context(), `
		INSERT INTO documents(
			id,tenant_id,title,format,owner_actor_id,owner_actor_kind,
			creator_actor_id,creator_actor_kind,status
		)
		SELECT 'document_proj_'||i,'tenant_document_a','Projection '||i,'blocknote',
			'actor_human_a','human','actor_human_a','human','active'
		FROM generate_series(0,$1::int-1) i;
		INSERT INTO document_revisions(
			id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
			state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id
		)
		SELECT 'revision_proj_'||i,'tenant_document_a','document_proj_'||i,1,'\x01',$2,
			$3,$2,'[]'::jsonb,'actor_human_a'
		FROM generate_series(0,$1::int-1) i;
		INSERT INTO document_bodies(
			document_id,seq,state,state_vector,asset_ids,thread_ids,last_editor_ids
		)
		SELECT 'document_proj_'||i,1,$3,'\x01','{}'::text[],'{}'::text[],ARRAY['actor_human_a']::text[]
		FROM generate_series(0,$1::int-1) i`,
		pgx.QueryExecModeSimpleProtocol, docCount, baseDigest, baseState); err != nil {
		t.Fatal(err)
	}

	mediaTypeForFormat := func(format string) string {
		switch format {
		case "html":
			return "text/html"
		case "blocks":
			return "application/json"
		default:
			return "text/markdown"
		}
	}
	runtime := documentRuntimeStub{export: func(_ context.Context, input document.ExportRuntimeRequest) (document.ExportRuntimeResult, error) {
		content := []byte(input.RevisionID + ":" + input.RepresentationFormat)
		return document.ExportRuntimeResult{
			MediaType:         mediaTypeForFormat(input.RepresentationFormat),
			Bytes:             content,
			SizeBytes:         int64(len(content)),
			SHA256:            semanticDigest(content),
			CompleteAssetIDs:  []string{},
			CompleteThreadIDs: []string{},
			Warnings:          []string{},
		}, nil
	}}
	documents := document.NewWithRuntime(tracedPool, runtime, objects)

	t.Run("different documents settle concurrently without serialization failures", func(t *testing.T) {
		tracer.Reset()
		start := make(chan struct{})
		errs := make([]error, docCount)
		projections := make([]document.LatestRuntimeProjection, docCount)
		var group sync.WaitGroup
		for index := range docCount {
			group.Go(func() {
				<-start
				docID := fmt.Sprintf("document_proj_%d", index)
				projections[index], errs[index] = documents.LatestDocumentRuntimeProjection(t.Context(), docID)
			})
		}
		close(start)
		group.Wait()
		for index := range docCount {
			want := fmt.Sprintf("revision_proj_%d:markdown", index)
			if errs[index] != nil || string(projections[index].Bytes) != want {
				t.Fatalf("document_proj_%d projection=%q err=%v, want %q", index, projections[index].Bytes, errs[index], want)
			}
		}
		var settled int
		if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM document_latest_projections
			WHERE document_id LIKE 'document_proj_%' AND representation_format='markdown'`).Scan(&settled); err != nil || settled != docCount {
			t.Fatalf("settled projections=%d err=%v, want %d", settled, err, docCount)
		}
		if failures := tracer.Failures(); failures != 0 {
			t.Fatalf("concurrent settlements across Documents aborted %d times", failures)
		}
	})

	t.Run("same document different formats settle concurrently without serialization failures", func(t *testing.T) {
		tracer.Reset()
		formats := []string{"markdown", "html", "blocks"}
		start := make(chan struct{})
		errs := make([]error, len(formats))
		downloads := make([]document.AgentFileDownload, len(formats))
		var group sync.WaitGroup
		for index, format := range formats {
			group.Go(func() {
				<-start
				downloads[index], errs[index] = documents.DownloadAgentFileAs(
					t.Context(), "tenant_document_a", "agent_document_a", "document_human_a", format,
				)
			})
		}
		close(start)
		group.Wait()
		for index, format := range formats {
			if errs[index] != nil {
				t.Fatalf("format %s download failed: %v", format, errs[index])
			}
			reader, openErr := objects.Open(t.Context(), downloads[index].ObjectKey)
			if openErr != nil {
				t.Fatalf("format %s open object: %v", format, openErr)
			}
			contents, readErr := io.ReadAll(reader)
			_ = reader.Close()
			want := "revision_semantic_base:" + format
			if readErr != nil || string(contents) != want {
				t.Fatalf("format %s contents=%q err=%v, want %q", format, contents, readErr, want)
			}
		}
		var settled int
		if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM document_latest_projections
			WHERE document_id='document_human_a'`).Scan(&settled); err != nil || settled != len(formats) {
			t.Fatalf("same-document settled formats=%d err=%v, want %d", settled, err, len(formats))
		}
		if failures := tracer.Failures(); failures != 0 {
			t.Fatalf("concurrent settlements across formats aborted %d times", failures)
		}
	})

	t.Run("stale revision cannot overwrite a newer settled revision", func(t *testing.T) {
		tracer.Reset()
		if _, err := pool.Exec(t.Context(), `DELETE FROM document_latest_projections
			WHERE document_id='document_human_a' AND representation_format='markdown'`); err != nil {
			t.Fatal(err)
		}
		blocker := &latestUploadBarrierStore{
			ObjectStore: objects,
			entered:     make(chan string, 1),
			release:     make(chan struct{}),
		}
		barrierService := document.NewWithRuntime(tracedPool, runtime, blocker)
		staleDone := make(chan struct {
			projection document.LatestRuntimeProjection
			err        error
		}, 1)
		go func() {
			projection, err := barrierService.LatestDocumentRuntimeProjection(t.Context(), "document_human_a")
			staleDone <- struct {
				projection document.LatestRuntimeProjection
				err        error
			}{projection, err}
		}()

		var staleObjectKey string
		select {
		case staleObjectKey = <-blocker.entered:
		case <-time.After(15 * time.Second):
			close(blocker.release)
			t.Fatal("stale upload did not reach barrier")
		}

		if _, err := pool.Exec(t.Context(), `
			INSERT INTO document_revisions(
				id,tenant_id,document_id,persisted_seq,state_vector,full_state_fingerprint,
				state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id
			) SELECT 'revision_stale_newer',tenant_id,document_id,2,state_vector,full_state_fingerprint,
				state_bytes,state_bytes_sha256,asset_manifest,created_by_actor_id
			  FROM document_revisions WHERE id='revision_semantic_base';
			UPDATE document_bodies SET seq=2 WHERE document_id='document_human_a'`,
			pgx.QueryExecModeSimpleProtocol); err != nil {
			close(blocker.release)
			t.Fatal(err)
		}
		newer, err := documents.LatestDocumentRuntimeProjection(t.Context(), "document_human_a")
		if err != nil || string(newer.Bytes) != "revision_stale_newer:markdown" {
			close(blocker.release)
			t.Fatalf("newer projection=%q err=%v", newer.Bytes, err)
		}

		close(blocker.release)
		stale := <-staleDone
		if stale.err != nil || string(stale.projection.Bytes) != "revision_stale_newer:markdown" {
			t.Fatalf("retried stale reader=%q err=%v, want newer revision", stale.projection.Bytes, stale.err)
		}
		var settledRevision string
		if err := pool.QueryRow(t.Context(), `SELECT revision_id FROM document_latest_projections
			WHERE document_id='document_human_a' AND representation_format='markdown'`).Scan(&settledRevision); err != nil || settledRevision != "revision_stale_newer" {
			t.Fatalf("settled revision=%q err=%v, want revision_stale_newer", settledRevision, err)
		}
		var cleanupJobs int
		if err := pool.QueryRow(t.Context(), `SELECT count(*) FROM river_job
			WHERE kind='document.latest_projection_object_cleanup' AND args->>'object_key'=$1`,
			staleObjectKey).Scan(&cleanupJobs); err != nil || cleanupJobs < 1 {
			t.Fatalf("abandoned stale object cleanup jobs=%d err=%v, want >=1", cleanupJobs, err)
		}
		if failures := tracer.Failures(); failures != 0 {
			t.Fatalf("stale vs newer settlement aborted %d times", failures)
		}
	})
}
