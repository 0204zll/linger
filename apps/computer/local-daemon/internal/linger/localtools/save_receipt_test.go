package localtools

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/computerconfig"
)

func TestSaveReceiptTrackerVerifiesOnlyNewlyWrittenRegularFiles(t *testing.T) {
	dir := t.TempDir()

	// 1. Pre-existing untouched file MUST NOT return a receipt (prevents path/size probing).
	oldPath := filepath.Join(dir, "existing.txt")
	if err := os.WriteFile(oldPath, []byte("secret-existing-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-5 * time.Second)
	if err := os.Chtimes(oldPath, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	var tracker saveReceiptTracker
	tokOld := tracker.Mark(oldPath)
	if rec, ok := tracker.Verify(tokOld); ok || rec.Verified || rec.SizeBytes != 0 {
		t.Fatalf("pre-existing untouched file leaked receipt: rec=%+v ok=%v", rec, ok)
	}

	// 2. Non-existent file returns verified=false cleanly.
	missingPath := filepath.Join(dir, "missing.txt")
	tokMissing := tracker.Mark(missingPath)
	if rec, ok := tracker.Verify(tokMissing); ok || rec.Verified {
		t.Fatalf("missing file returned verified receipt: %+v", rec)
	}

	// 3. Newly written regular file at or after dispatchTime returns verified=true with exact size.
	newPath := filepath.Join(dir, "saved.txt")
	now := time.Now().Add(-2 * time.Second)
	tracker.nowFn = func() time.Time { return now }
	tokNew := tracker.Mark(newPath)
	payload := []byte("hello saved file")
	if err := os.WriteFile(newPath, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	rec, ok := tracker.Verify(tokNew)
	if !ok || !rec.Verified || rec.SizeBytes != int64(len(payload)) {
		t.Fatalf("newly saved file failed verification: rec=%+v ok=%v", rec, ok)
	}
	if last := tracker.LastVerified(); last == nil || last.Path != newPath || last.SizeBytes != int64(len(payload)) {
		t.Fatalf("LastVerified() = %+v, want path=%s size=%d", last, newPath, len(payload))
	}

	// 4. Empty (0-byte) file is rejected.
	emptyPath := filepath.Join(dir, "empty.txt")
	tokEmpty := tracker.Mark(emptyPath)
	if err := os.WriteFile(emptyPath, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if rec, ok := tracker.Verify(tokEmpty); ok || rec.Verified {
		t.Fatalf("0-byte file should not verify: %+v", rec)
	}

	// 5. Symlink is rejected (os.Lstat must not follow symlinks).
	linkPath := filepath.Join(dir, "link.txt")
	tokLink := tracker.Mark(linkPath)
	if err := os.Symlink(newPath, linkPath); err != nil {
		t.Fatal(err)
	}
	if rec, ok := tracker.Verify(tokLink); ok || rec.Verified {
		t.Fatalf("symlink should not verify: %+v", rec)
	}

	// 6. Overwritten pre-existing file with newer mtime verifies cleanly.
	tokOverwrite := tracker.Mark(oldPath)
	updated := []byte("overwritten-content-v2")
	if err := os.WriteFile(oldPath, updated, 0o600); err != nil {
		t.Fatal(err)
	}
	rec, ok = tracker.Verify(tokOverwrite)
	if !ok || !rec.Verified || rec.SizeBytes != int64(len(updated)) {
		t.Fatalf("overwritten file failed verification: rec=%+v ok=%v", rec, ok)
	}
}

func TestHandleSaveReceiptCallRollbackFlag(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "doc.txt")
	fOff := computerconfig.DefaultUIFeatures()
	fOff.SaveV2 = false
	uOff := &uiExecution{features: fOff}
	markRaw, err := uOff.handleSaveReceiptCall("mark", json.RawMessage(`{"path":"`+filepath.ToSlash(target)+`"}`))
	if err != nil || !strings.Contains(string(markRaw), `"token":""`) {
		t.Fatalf("disabled save_v2 mark = %s err=%v, want empty token", markRaw, err)
	}
	verifyRaw, err := uOff.handleSaveReceiptCall("verify", json.RawMessage(`{"token":"anything"}`))
	if err != nil || !strings.Contains(string(verifyRaw), `"verified":false`) {
		t.Fatalf("disabled save_v2 verify = %s err=%v, want verified:false", verifyRaw, err)
	}
}
