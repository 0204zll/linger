//go:build unix

package localtools

import (
	"net/http"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestWorkspacePreviewRejectsFIFOWithoutBlocking(t *testing.T) {
	workDir := t.TempDir()
	fifoPath := filepath.Join(workDir, "hang.html")
	if err := syscall.Mkfifo(fifoPath, 0o600); err != nil {
		t.Fatal(err)
	}
	preview, err := openWorkspacePreview(workDir)
	if err != nil {
		t.Fatal(err)
	}
	defer preview.close()

	client := &http.Client{Timeout: 2 * time.Second}
	resp, err := client.Get(preview.baseURL + "hang.html")
	if err != nil {
		t.Fatalf("GET FIFO blocked or failed: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("FIFO status = %d, want 404", resp.StatusCode)
	}
}
