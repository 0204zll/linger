package integration_test

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func TestLibraryBatchPublicHTTP(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice := newRoomDocumentRealtimeEnv(t)
	ctx := context.Background()
	if _, err := env.pool.Exec(ctx, `
 INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
 SELECT id,'tenant_acme',id,'blocknote','actor_acme_alice','human','actor_acme_alice','human','active'
 FROM (VALUES ('batch_one'),('batch_two')) d(id);
 INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,document_id,sort_key)
 SELECT 'placement_'||id,tenant_id,'personal','actor_acme_alice','document',id,id FROM documents WHERE id IN ('batch_one','batch_two');
 INSERT INTO document_placements(id,tenant_id,scope_kind,owner_human_actor_id,node_kind,name,sort_key)
 VALUES ('batch_folder','tenant_acme','personal','actor_acme_alice','folder','Batch','Batch');
 `); err != nil {
		t.Fatal(err)
	}
	post := func(action string, input map[string]any, want int) {
		t.Helper()
		code, _, body := env.request(alice, http.MethodPost, "/v0/tenants/tenant_acme/me/library/documents/"+action, input, "")
		if code != want {
			t.Fatalf("%s status=%d want %d body=%s", action, code, want, body)
		}
	}
	selection := map[string]any{"view": "owned", "document_ids": []string{"batch_one", "batch_two"}}
	post("trash", map[string]any{"view": "owned", "document_ids": []string{"batch_one", "batch_one"}}, http.StatusBadRequest)
	post("trash", map[string]any{"view": "shared", "document_ids": []string{"batch_one"}}, http.StatusNotFound)
	post("move", map[string]any{"selection": selection, "destination": map[string]any{"parent_id": "batch_folder"}}, http.StatusNoContent)
	post("trash", selection, http.StatusConflict)
	selection["source_folder_id"] = "batch_folder"
	post("trash", selection, http.StatusNoContent)
	post("trash", selection, http.StatusNotFound)
	for _, id := range []string{"batch_one", "batch_two"} {
		var status, parent string
		var jobs, events int
		err := env.pool.QueryRow(ctx, `SELECT d.status,p.parent_id,
  (SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect' AND args->>'document_id'=$1),
  (SELECT count(*) FROM document_events WHERE document_id=$1 AND event_type='document.access_invalidated')
  FROM documents d JOIN document_placements p ON d.id=p.document_id WHERE d.id=$1`, id).Scan(&status, &parent, &jobs, &events)
		if err != nil || status != "trashed" || parent != "batch_folder" || jobs != 1 || events != 1 {
			t.Fatalf("%s status=%s parent=%s jobs=%d events=%d err=%v", id, status, parent, jobs, events, err)
		}
	}
}

func TestLibraryBatchSharedMappingsAndRollback(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx := context.Background()
	db, pool := newUnifiedDocumentFixture(t, "")
	if _, err := db.ExecContext(ctx, `
 INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status)
 SELECT 'batch_agent_'||n,'tenant_document_a','Draft '||n,'blocknote','actor_agent_a','agent','actor_agent_a','agent','active'
 FROM generate_series(1,30) n;
 INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,status)
 SELECT 'binding_'||id,tenant_id,id,'room','room_document_a','active' FROM documents WHERE id LIKE 'batch_agent_%';
 `); err != nil {
		t.Fatal(err)
	}
	svc := document.New(pool)
	input := document.LibrarySelection{AccountID: "account_document_a", TenantID: "tenant_document_a", View: document.ViewShared}
	for i := 1; i <= 30; i++ {
		input.DocumentIDs = append(input.DocumentIDs, fmt.Sprintf("batch_agent_%d", i))
	}
	folder, err := svc.CreateSharedFolder(ctx, document.SharedFolderInput{AccountID: input.AccountID, TenantID: input.TenantID, Name: "Archive"})
	if err != nil {
		t.Fatal(err)
	}
	other, err := svc.CreateFolder(ctx, document.CreateFolderInput{AccountID: input.AccountID, TenantID: input.TenantID, Name: "Personal"})
	if err != nil {
		t.Fatal(err)
	}
	if err := svc.MoveLibraryDocuments(ctx, input, &other.ID, false); !errors.Is(err, document.ErrNotFound) {
		t.Fatalf("cross-tree move: %v", err)
	}
	bad := input
	bad.DocumentIDs = []string{input.DocumentIDs[0], "document_human_a"}
	if err := svc.TrashLibraryDocuments(ctx, bad); !errors.Is(err, document.ErrNotFound) {
		t.Fatalf("mixed selection: %v", err)
	}
	if err := svc.MoveLibraryDocuments(ctx, input, &folder.ID, false); err != nil {
		t.Fatal(err)
	}
	if err := svc.TrashLibraryDocuments(ctx, input); !errors.Is(err, document.ErrConflict) {
		t.Fatalf("stale selection: %v", err)
	}
	input.SourceFolderID = &folder.ID
	if err := svc.MoveLibraryDocuments(ctx, input, nil, true); err != nil {
		t.Fatal(err)
	}
	input.SourceFolderID = nil
	// Fail after earlier documents have already changed inside the transaction.
	if _, err := db.ExecContext(ctx, `ALTER TABLE documents ADD CONSTRAINT reject_batch_trash CHECK (id <> 'batch_agent_9' OR status <> 'trashed')`); err != nil {
		t.Fatal(err)
	}
	if err := svc.TrashLibraryDocuments(ctx, input); err == nil {
		t.Fatal("expected the forced write failure")
	}
	var active, jobs int
	err = db.QueryRowContext(ctx, `SELECT count(*), (SELECT count(*) FROM river_job WHERE kind='document.runtime_disconnect' AND args->>'document_id' LIKE 'batch_agent_%')
 FROM documents d JOIN document_placements p ON p.document_id=d.id
 JOIN document_context_bindings b ON b.document_id=d.id
 WHERE d.id LIKE 'batch_agent_%' AND d.status='active' AND d.owner_actor_id='actor_agent_a'
 AND p.scope_kind='shared' AND p.owner_human_actor_id='actor_human_a' AND p.parent_id IS NULL AND b.status='active'`).Scan(&active, &jobs)
	if err != nil || active != 30 || jobs != 0 {
		t.Fatalf("active=%d jobs=%d err=%v", active, jobs, err)
	}
	if _, err := db.ExecContext(ctx, `ALTER TABLE documents DROP CONSTRAINT reject_batch_trash`); err != nil {
		t.Fatal(err)
	}
	if err := svc.TrashLibraryDocuments(ctx, input); err != nil {
		t.Fatal(err)
	}
}
