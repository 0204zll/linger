package integration_test

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func TestDocumentPublicationGroupsAndArchives(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, issued, roomID := newAgentCLIIdentity(t)
	ctx := t.Context()

	principal, err := agentcredential.Authenticate(ctx, env.pool, issued.AccessToken)
	if err != nil {
		t.Fatalf("authenticate agent credential: %v", err)
	}
	storeLocal, err := artifactstore.NewLocalStore(env.artifactRoot, 64<<20)
	if err != nil {
		t.Fatalf("open local artifact store: %v", err)
	}

	putObject := func(content []byte) (string, string) {
		t.Helper()
		obj, putErr := storeLocal.Put(ctx, bytes.NewReader(content))
		if putErr != nil {
			t.Fatalf("put artifact object: %v", putErr)
		}
		sum := sha256.Sum256(content)
		return obj.Key, hex.EncodeToString(sum[:])
	}

	mdBody := []byte("# Quarterly Summary\n\nRevenue grew steadily across all regions.\n")
	pngBody := []byte("\x89PNG\r\n\x1a\nfake-png-payload-bytes")
	noteBody := []byte("Secondary note kept until trashed.\n")
	mdKey, mdSHA := putObject(mdBody)
	pngKey, pngSHA := putObject(pngBody)
	noteKey, noteSHA := putObject(noteBody)

	rootFolder := "report-caf\u00e9-v1"
	dirPath := roomID + "/" + rootFolder
	operationID := "message-tree:pub-group-test-001"
	docService := document.New(env.pool)

	tx, err := env.pool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin tx: %v", err)
	}
	published, err := docService.CreateMessageTreeTx(ctx, tx, document.AgentTreePublicationInput{
		Principal:     &principal,
		TenantID:      principal.TenantID,
		AgentID:       principal.AgentID,
		ContextKind:   "room",
		ContextID:     roomID,
		OperationID:   operationID,
		DirectoryPath: dirPath,
		Entries: []document.AgentTreeManifestEntry{
			{Kind: "file", RelativePath: "01-summary.md", MediaType: "text/markdown", SizeBytes: int64(len(mdBody)), SHA256: mdSHA},
			{Kind: "file", RelativePath: "assets/chart.png", MediaType: "image/png", SizeBytes: int64(len(pngBody)), SHA256: pngSHA},
			{Kind: "file", RelativePath: "notes/extra.txt", MediaType: "text/plain", SizeBytes: int64(len(noteBody)), SHA256: noteSHA},
		},
	}, []document.AgentTreeStableFile{
		{
			RelativePath: "01-summary.md",
			MediaType:    "text/markdown",
			SizeBytes:    int64(len(mdBody)),
			SHA256:       mdSHA,
			ObjectKey:    mdKey,
			Excerpt:      document.ExtractTextExcerpt("text/markdown", "01-summary.md", mdBody),
		},
		{
			RelativePath: "assets/chart.png",
			MediaType:    "image/png",
			SizeBytes:    int64(len(pngBody)),
			SHA256:       pngSHA,
			ObjectKey:    pngKey,
		},
		{
			RelativePath: "notes/extra.txt",
			MediaType:    "text/plain",
			SizeBytes:    int64(len(noteBody)),
			SHA256:       noteSHA,
			ObjectKey:    noteKey,
			Excerpt:      document.ExtractTextExcerpt("text/plain", "notes/extra.txt", noteBody),
		},
	})
	if err != nil {
		_ = tx.Rollback(ctx)
		t.Fatalf("CreateMessageTreeTx: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit tx: %v", err)
	}
	groupID := published.PublicationGroupID
	if published.FileCount != 3 || len(published.Documents) != 3 {
		t.Fatalf("unexpected published summary: %+v", published)
	}

	// Create a Thread under roomID and verify Thread room_id normalizes to parent roomID.
	msgStatus, _, msgBody := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/messages",
		humanTextMessage("Root message for folder thread"), "pub-group-thread-root")
	if msgStatus != http.StatusCreated {
		t.Fatalf("create root message status=%d body=%s", msgStatus, msgBody)
	}
	var rootMsg struct {
		ID string `json:"id"`
	}
	decode(t, msgBody, &rootMsg)
	threadID := "room_pub_group_thread_001"
	createThreadRoomFixture(t, env.pool, roomID, threadID, rootMsg.ID)
	otherRoomID := createPrivateRoom(t, env, alice, "Other Room", "pub-group-other-room")

	// Seed a cross-tenant Human to confirm strict tenant isolation.
	if _, err := env.pool.Exec(ctx, `INSERT INTO accounts(id,email,password_hash)
		VALUES('account_outsider','outsider@example.com',$1)`,
		lowCostIntegrationPasswordHash("outsider@example.com", "teamhub-dev-outsider")); err != nil {
		t.Fatalf("seed outsider account: %v", err)
	}
	if _, err := env.pool.Exec(ctx, `INSERT INTO actors(id,tenant_id,kind,display_name,account_id)
		VALUES('actor_other_outsider','tenant_other','human','outsider','account_outsider')`); err != nil {
		t.Fatalf("seed outsider actor: %v", err)
	}
	outsider := env.login("outsider", "teamhub-dev-outsider")

	type itemsResponse struct {
		PublicationGroupID string `json:"publication_group_id"`
		RootPath           string `json:"root_path"`
		FileCount          int    `json:"file_count"`
		TotalBytes         int64  `json:"total_bytes"`
		Items              []struct {
			DocumentID        string  `json:"document_id"`
			DocumentVersionID string  `json:"document_version_id"`
			RelativePath      string  `json:"relative_path"`
			Name              string  `json:"name"`
			MediaType         string  `json:"media_type"`
			SizeBytes         int64   `json:"size_bytes"`
			Excerpt           *string `json:"excerpt"`
		} `json:"items"`
	}

	// 1. Unauthenticated caller receives 401.
	anonStatus, _, _ := env.request(&http.Client{}, http.MethodGet,
		"/v0/document-publication-groups/"+groupID+"/items", nil, "")
	if anonStatus != http.StatusUnauthorized {
		t.Fatalf("unauthenticated items status=%d want=401", anonStatus)
	}

	// 2. Indexed listing succeeds with parent room_id, Thread room_id, and omitted room_id.
	for _, queryRoom := range []string{"", roomID, threadID} {
		target := "/v0/document-publication-groups/" + groupID + "/items"
		if queryRoom != "" {
			target += "?room_id=" + url.QueryEscape(queryRoom)
		}
		status, _, body := env.request(alice, http.MethodGet, target, nil, "")
		if status != http.StatusOK {
			t.Fatalf("indexed items (room_id=%q) status=%d body=%s", queryRoom, status, body)
		}
		var resp itemsResponse
		decode(t, body, &resp)
		if resp.FileCount != 3 || len(resp.Items) != 3 || resp.RootPath != rootFolder {
			t.Fatalf("indexed items (room_id=%q) unexpected resp=%+v", queryRoom, resp)
		}
		if resp.Items[0].RelativePath != "01-summary.md" || resp.Items[0].Excerpt == nil ||
			!strings.Contains(*resp.Items[0].Excerpt, "Revenue grew steadily") {
			t.Fatalf("indexed item 0 unexpected: %+v", resp.Items[0])
		}
		if resp.Items[1].RelativePath != "assets/chart.png" || resp.Items[1].Excerpt != nil {
			t.Fatalf("indexed item 1 unexpected: %+v", resp.Items[1])
		}
	}

	// 3. Mismatched room_id and cross-tenant caller both receive 404.
	if status, _, _ := env.request(alice, http.MethodGet,
		"/v0/document-publication-groups/"+groupID+"/items?room_id="+url.QueryEscape(otherRoomID), nil, ""); status != http.StatusNotFound {
		t.Fatalf("mismatched room_id status=%d want=404", status)
	}
	if status, _, _ := env.request(outsider, http.MethodGet,
		"/v0/document-publication-groups/"+groupID+"/items", nil, ""); status != http.StatusNotFound {
		t.Fatalf("cross-tenant items status=%d want=404", status)
	}
	if status, _, _ := env.request(outsider, http.MethodGet,
		"/v0/document-publication-groups/"+groupID+"/archive.zip", nil, ""); status != http.StatusNotFound {
		t.Fatalf("cross-tenant archive status=%d want=404", status)
	}
	if status, _, _ := env.request(alice, http.MethodGet,
		"/v0/document-publication-groups/document_publication_group_missing/items", nil, ""); status != http.StatusNotFound {
		t.Fatalf("missing group status=%d want=404", status)
	}

	// 4. Trashing one Document hides it from both /items and /archive.zip.
	trashedDocID := published.Documents[2].DocumentID
	if _, err := env.pool.Exec(ctx, `UPDATE documents SET status='trashed', trashed_at=clock_timestamp() WHERE id=$1`, trashedDocID); err != nil {
		t.Fatalf("trash document: %v", err)
	}
	status, _, afterTrashBody := env.request(alice, http.MethodGet,
		"/v0/document-publication-groups/"+groupID+"/items?room_id="+url.QueryEscape(threadID), nil, "")
	if status != http.StatusOK {
		t.Fatalf("items after trash status=%d body=%s", status, afterTrashBody)
	}
	var afterTrash itemsResponse
	decode(t, afterTrashBody, &afterTrash)
	if afterTrash.FileCount != 2 || len(afterTrash.Items) != 2 {
		t.Fatalf("expected 2 active items after trash, got %+v", afterTrash)
	}

	// 5. ZIP archive streams cleanly via Thread room_id with ASCII filename fallback + RFC 5987 filename*.
	zipStatus, zipHeaders, zipBytes := env.request(alice, http.MethodGet,
		"/v0/document-publication-groups/"+groupID+"/archive.zip?room_id="+url.QueryEscape(threadID), nil, "")
	if zipStatus != http.StatusOK {
		t.Fatalf("archive.zip status=%d body=%s", zipStatus, zipBytes)
	}
	if ct := zipHeaders.Get("Content-Type"); ct != "application/zip" {
		t.Fatalf("Content-Type=%q want=application/zip", ct)
	}
	disp := zipHeaders.Get("Content-Disposition")
	if !strings.Contains(disp, `filename="`) || !strings.Contains(strings.ToLower(disp), "filename*=utf-8''") {
		t.Fatalf("expected ASCII fallback filename= and RFC 5987 filename*= in Content-Disposition=%q", disp)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBytes), int64(len(zipBytes)))
	if err != nil {
		t.Fatalf("parse returned ZIP: %v", err)
	}
	if len(zr.File) != 2 {
		t.Fatalf("zip file count=%d want=2", len(zr.File))
	}
	gotMethods := map[string]uint16{}
	gotContents := map[string][]byte{}
	for _, f := range zr.File {
		rc, openErr := f.Open()
		if openErr != nil {
			t.Fatalf("open zip entry %s: %v", f.Name, openErr)
		}
		data, readErr := io.ReadAll(rc)
		_ = rc.Close()
		if readErr != nil {
			t.Fatalf("read zip entry %s: %v", f.Name, readErr)
		}
		gotMethods[f.Name] = f.Method
		gotContents[f.Name] = data
	}
	if gotMethods[rootFolder+"/01-summary.md"] != zip.Deflate || !bytes.Equal(gotContents[rootFolder+"/01-summary.md"], mdBody) {
		t.Fatalf("unexpected md zip entry: method=%d body=%q", gotMethods[rootFolder+"/01-summary.md"], gotContents[rootFolder+"/01-summary.md"])
	}
	if gotMethods[rootFolder+"/assets/chart.png"] != zip.Store || !bytes.Equal(gotContents[rootFolder+"/assets/chart.png"], pngBody) {
		t.Fatalf("unexpected png zip entry: method=%d len=%d", gotMethods[rootFolder+"/assets/chart.png"], len(gotContents[rootFolder+"/assets/chart.png"]))
	}

	// 6. Legacy fallback (pre-00919 group without index rows) works for parent, Thread, and omitted room_id.
	if _, err := env.pool.Exec(ctx, `DELETE FROM document_publication_groups WHERE id=$1`, groupID); err != nil {
		t.Fatalf("delete index row for legacy test: %v", err)
	}
	for _, queryRoom := range []string{"", roomID, threadID} {
		target := "/v0/document-publication-groups/" + groupID + "/items"
		if queryRoom != "" {
			target += "?room_id=" + url.QueryEscape(queryRoom)
		}
		legacyStatus, _, legacyBody := env.request(alice, http.MethodGet, target, nil, "")
		if legacyStatus != http.StatusOK {
			t.Fatalf("legacy items (room_id=%q) status=%d body=%s", queryRoom, legacyStatus, legacyBody)
		}
		var resp itemsResponse
		decode(t, legacyBody, &resp)
		if resp.FileCount != 2 || len(resp.Items) != 2 {
			t.Fatalf("legacy items (room_id=%q) unexpected resp=%+v", queryRoom, resp)
		}
		if resp.Items[0].Name != "01-summary.md" || resp.Items[0].Excerpt == nil ||
			!strings.Contains(*resp.Items[0].Excerpt, "Revenue grew steadily") {
			t.Fatalf("legacy excerpt not extracted on demand: %+v", resp.Items[0])
		}
	}
	if status, _, _ := env.request(alice, http.MethodGet,
		"/v0/document-publication-groups/"+groupID+"/items?room_id="+url.QueryEscape(otherRoomID), nil, ""); status != http.StatusNotFound {
		t.Fatalf("legacy mismatched room_id status=%d want=404", status)
	}

	// 7. Mid-stream error when opening the 2nd object must NOT emit a valid EOCD / ZIP directory.
	if err := storeLocal.Delete(ctx, pngKey); err != nil {
		t.Fatalf("delete second artifact object: %v", err)
	}
	partialStatus, _, partialBytes := env.request(alice, http.MethodGet,
		"/v0/document-publication-groups/"+groupID+"/archive.zip?room_id="+url.QueryEscape(threadID), nil, "")
	if partialStatus != http.StatusOK {
		t.Fatalf("mid-stream failure expected committed 200 status, got %d", partialStatus)
	}
	if _, err := zip.NewReader(bytes.NewReader(partialBytes), int64(len(partialBytes))); err == nil {
		t.Fatalf("mid-stream failed ZIP unexpectedly parsed as a valid archive (len=%d)", len(partialBytes))
	}
}
