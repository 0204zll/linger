package integration_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
)

func TestDocumentReplaceMarkdownPostgreSQL(t *testing.T) {
	allowParallelIntegrationTest(t)
	ctx, databaseURL := newNativeDocumentConcurrencyDatabase(t)
	pool, err := pgxpool.New(ctx, databaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)

	var lastImport document.ImportRequest
	importCalls := 0
	var forceStaleApply bool
	runtime := documentRuntimeStub{
		importer: func(_ context.Context, input document.ImportRequest) (document.ImportedState, error) {
			importCalls++
			lastImport = input
			state := append([]byte("md-state:"), input.SourceBytes...)
			digest := sha256.Sum256(state)
			return document.ImportedState{
				StateBytes:           state,
				StateVector:          []byte{1},
				StateBytesSHA256:     hex.EncodeToString(digest[:]),
				FullStateFingerprint: hex.EncodeToString(digest[:]),
				StateHashVersion:     1,
				CompleteAssetIDs:     slices.Clone(input.AllowedAssetIDs),
				CompleteThreadIDs:    []string{},
			}, nil
		},
		apply: func(ctx context.Context, input document.ApplyRequest) (document.ApplyResult, error) {
			if forceStaleApply {
				return document.ApplyResult{Applied: false, ConflictReason: "stale_head"}, nil
			}
			return applyToBody(pool, func(req document.ApplyRequest, _ []byte) ([]byte, []byte, []string, []string, string, error) {
				return req.Restore.TargetStateBytes, []byte{1}, slices.Clone(lastImport.AllowedAssetIDs), []string{}, "", nil
			})(ctx, input)
		},
	}
	service := document.NewWithRuntime(pool, runtime, nil)

	// Non-owner account cannot edit the Document.
	if _, err := service.ReplaceMarkdown(ctx, document.ReplaceMarkdownInput{
		AccountID:  "account_document_b",
		DocumentID: nativeConcurrencyDocumentID,
		Markdown:   "# Unauthorized\n",
	}); !errors.Is(err, document.ErrNotFound) {
		t.Fatalf("unauthorized account: err=%v want ErrNotFound", err)
	}

	// Read current updated_at and confirm stale expected_updated_at returns 409 conflict.
	initial, err := service.Get(ctx, "account_document_a", nativeConcurrencyDocumentID)
	if err != nil {
		t.Fatal(err)
	}
	staleUpdatedAt := initial.UpdatedAt.Add(-time.Minute)
	if _, err := service.ReplaceMarkdown(ctx, document.ReplaceMarkdownInput{
		AccountID:         "account_document_a",
		DocumentID:        nativeConcurrencyDocumentID,
		Markdown:          "# Stale\n",
		ExpectedUpdatedAt: &staleUpdatedAt,
	}); !errors.Is(err, document.ErrVersionConflict) {
		t.Fatalf("stale expected_updated_at: err=%v want ErrVersionConflict", err)
	}

	// Concurrent ExpectedSeq conflict from the Runtime maps to ErrVersionConflict.
	forceStaleApply = true
	if _, err := service.ReplaceMarkdown(ctx, document.ReplaceMarkdownInput{
		AccountID:         "account_document_a",
		DocumentID:        nativeConcurrencyDocumentID,
		Markdown:          "# Race\n",
		ExpectedUpdatedAt: &initial.UpdatedAt,
	}); !errors.Is(err, document.ErrVersionConflict) {
		t.Fatalf("stale seq: err=%v want ErrVersionConflict", err)
	}
	forceStaleApply = false

	// Seed image assets (available + planned + quarantined) and confirm only
	// status='available' image assets are allowlisted for Markdown import.
	if _, err := pool.Exec(ctx, `
		INSERT INTO document_assets(
			id,tenant_id,document_id,created_by_actor_id,filename,media_type,
			sha256,size_bytes,content_object_id,status
		) VALUES
			('document_asset_img_b','tenant_document_a',$1,'actor_human_a','b.png','image/png',repeat('a',64),10,'obj_img_b','available'),
			('document_asset_img_a','tenant_document_a',$1,'actor_human_a','a.jpg','image/jpeg',repeat('b',64),10,'obj_img_a','available'),
			('document_asset_planned','tenant_document_a',$1,'actor_human_a','p.png','image/png',repeat('c',64),10,'obj_planned','planned'),
			('document_asset_quarantined','tenant_document_a',$1,'actor_human_a','q.png','image/png',repeat('d',64),10,'obj_quarantined','quarantined'),
			('document_asset_pdf_unused','tenant_document_a',$1,'actor_human_a','deck.pdf','application/pdf',repeat('e',64),10,'obj_pdf','available')
	`, nativeConcurrencyDocumentID); err != nil {
		t.Fatal(err)
	}

	nextTitle := "Updated Mobile Spec"
	updated, err := service.ReplaceMarkdown(ctx, document.ReplaceMarkdownInput{
		AccountID:         "account_document_a",
		DocumentID:        nativeConcurrencyDocumentID,
		Markdown:          "# Updated\n\n![Photo](document-asset:document_asset_img_a)\n",
		Title:             &nextTitle,
		ExpectedUpdatedAt: &initial.UpdatedAt,
	})
	if err != nil {
		t.Fatalf("replace markdown with available image assets: %v", err)
	}
	if updated.Title != nextTitle {
		t.Fatalf("updated title=%q want %q", updated.Title, nextTitle)
	}
	if !slices.Equal(lastImport.AllowedAssetIDs, []string{"document_asset_img_a", "document_asset_img_b"}) {
		t.Fatalf("allowed asset IDs=%v want sorted available image assets only", lastImport.AllowedAssetIDs)
	}

	// Verify History checkpoint was recorded with manual trigger and body seq advanced.
	var seq int64
	var manualPoints int
	if err := pool.QueryRow(ctx, `SELECT
		(SELECT seq FROM document_bodies WHERE document_id=$1),
		(SELECT count(*) FROM document_revisions WHERE document_id=$1 AND history_trigger='manual')
	`, nativeConcurrencyDocumentID).Scan(&seq, &manualPoints); err != nil {
		t.Fatal(err)
	}
	if seq != 1 || manualPoints < 1 {
		t.Fatalf("after replace: seq=%d manualPoints=%d want seq=1 manualPoints>=1", seq, manualPoints)
	}

	// If the live body references a non-image attachment (e.g. Mail Canvas PDF),
	// whole-Markdown replacement must be refused so the attachment is not dropped.
	if _, err := pool.Exec(ctx, `
		UPDATE document_bodies SET asset_ids=ARRAY['document_asset_pdf_unused']::text[]
		WHERE document_id=$1
	`, nativeConcurrencyDocumentID); err != nil {
		t.Fatal(err)
	}
	callsBeforeRefusal := importCalls
	if _, err := service.ReplaceMarkdown(ctx, document.ReplaceMarkdownInput{
		AccountID:  "account_document_a",
		DocumentID: nativeConcurrencyDocumentID,
		Markdown:   "# Should refuse\n",
	}); !errors.Is(err, document.ErrInvalidInput) {
		t.Fatalf("document with non-image body asset: err=%v want ErrInvalidInput", err)
	}
	if importCalls != callsBeforeRefusal {
		t.Fatalf("expected Import not to run when non-image body asset is present (calls=%d -> %d)", callsBeforeRefusal, importCalls)
	}
}
