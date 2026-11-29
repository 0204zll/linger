package localtools

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func testFileURL(p string) string {
	slash := filepath.ToSlash(p)
	if runtime.GOOS == "windows" {
		return "file:///" + slash
	}
	return (&url.URL{Scheme: "file", Path: slash}).String()
}

func TestWorkspacePreviewRewritesAndServesWorkspaceFilesOnly(t *testing.T) {
	root := t.TempDir()
	workDir := filepath.Join(root, "workspace")
	outsideDir := filepath.Join(root, "outside")
	if err := os.MkdirAll(filepath.Join(workDir, "sub dir"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outsideDir, 0o700); err != nil {
		t.Fatal(err)
	}
	htmlPath := filepath.Join(workDir, "sub dir", "index.html")
	jsPath := filepath.Join(workDir, "sub dir", "app.mjs")
	secretPath := filepath.Join(outsideDir, "secret.html")
	if err := os.WriteFile(htmlPath, []byte("<h1>Preview OK</h1>"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(jsPath, []byte("export const x = 1;"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secretPath, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	dotEnvPath := filepath.Join(workDir, ".env")
	if err := os.WriteFile(dotEnvPath, []byte("SECRET=1"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workDir, ".git"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workDir, ".git", "config"), []byte("[core]"), 0o600); err != nil {
		t.Fatal(err)
	}
	escapeLink := filepath.Join(workDir, "escape.html")
	symlinkCreated := os.Symlink(secretPath, escapeLink) == nil
	dotLink := filepath.Join(workDir, "dotlink.txt")
	dotSymlinkCreated := os.Symlink(dotEnvPath, dotLink) == nil

	op := &operation{spec: provider.OperationSpec{WorkingDirectory: workDir}, cancel: func() {}}
	t.Cleanup(func() { op.preview.close() })

	// 1. Non-file URLs pass through unchanged.
	httpArgs := json.RawMessage(`{"url":"https://example.com/a"}`)
	gotHTTP, err := op.rewriteWorkspaceFileNavigate("browser_navigate", httpArgs)
	if err != nil || string(gotHTTP) != string(httpArgs) {
		t.Fatalf("http passthrough: got=%s err=%v", gotHTTP, err)
	}

	// 2. Workspace file:// URL with spaces, query, and fragment is rewritten to loopback preview.
	rawURL := testFileURL(htmlPath) + "?mode=3d#cam1"
	inArgs, _ := json.Marshal(map[string]any{"url": rawURL})
	rewrittenArgs, err := op.rewriteWorkspaceFileNavigate("browser_navigate", inArgs)
	if err != nil {
		t.Fatalf("rewrite workspace file: %v", err)
	}
	var out struct {
		URL string `json:"url"`
	}
	if err := json.Unmarshal(rewrittenArgs, &out); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(out.URL, "http://127.0.0.1:") || !strings.Contains(out.URL, "/preview/") || !strings.HasSuffix(out.URL, "?mode=3d#cam1") {
		t.Fatalf("unexpected rewritten URL: %q", out.URL)
	}

	// 3. Rewritten HTML and sibling ES module are served with accurate MIME types.
	resp, err := http.Get(out.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "<h1>Preview OK</h1>" || !strings.Contains(resp.Header.Get("Content-Type"), "text/html") || !strings.Contains(resp.Header.Get("Content-Security-Policy"), "connect-src 'self'") {
		t.Fatalf("html fetch: status=%d ct=%q csp=%q body=%q", resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Content-Security-Policy"), body)
	}
	for _, hidden := range []string{".env", ".git/config"} {
		hResp, err := http.Get(op.preview.baseURL + hidden)
		if err != nil {
			t.Fatal(err)
		}
		_ = hResp.Body.Close()
		if hResp.StatusCode != http.StatusForbidden {
			t.Fatalf("hidden path %q status = %d, want 403", hidden, hResp.StatusCode)
		}
	}
	jsURL := strings.Replace(strings.Split(out.URL, "?")[0], "index.html", "app.mjs", 1)
	jsResp, err := http.Get(jsURL)
	if err != nil {
		t.Fatal(err)
	}
	_ = jsResp.Body.Close()
	if jsResp.StatusCode != http.StatusOK || !strings.Contains(jsResp.Header.Get("Content-Type"), "text/javascript") {
		t.Fatalf("mjs fetch: status=%d ct=%q", jsResp.StatusCode, jsResp.Header.Get("Content-Type"))
	}

	// 4. Wrong token prefix and traversal attempts are forbidden.
	parsedPreview, _ := url.Parse(out.URL)
	badPrefixResp, err := http.Get("http://" + parsedPreview.Host + "/preview/wrong-token/sub%20dir/index.html")
	if err != nil {
		t.Fatal(err)
	}
	_ = badPrefixResp.Body.Close()
	if badPrefixResp.StatusCode != http.StatusForbidden {
		t.Fatalf("wrong token status = %d, want 403", badPrefixResp.StatusCode)
	}
	if symlinkCreated {
		symResp, err := http.Get(op.preview.baseURL + "escape.html")
		if err != nil {
			t.Fatal(err)
		}
		_ = symResp.Body.Close()
		if symResp.StatusCode != http.StatusForbidden {
			t.Fatalf("symlink escape over HTTP status = %d, want 403", symResp.StatusCode)
		}
	}
	if dotSymlinkCreated {
		dotResp, err := http.Get(op.preview.baseURL + "dotlink.txt")
		if err != nil {
			t.Fatal(err)
		}
		_ = dotResp.Body.Close()
		if dotResp.StatusCode != http.StatusForbidden {
			t.Fatalf("symlink to dotfile over HTTP status = %d, want 403", dotResp.StatusCode)
		}
	}

	// 5. Outside-workspace file://, symlink escape, and UNC paths fail with errNotSent.
	badURLs := []string{
		testFileURL(secretPath),
		"file://evil-host/share/secret.html",
		"file:///C:/workspace/index.html:stream",
	}
	if symlinkCreated {
		badURLs = append(badURLs, testFileURL(escapeLink))
	}
	for _, bad := range badURLs {
		args, _ := json.Marshal(map[string]any{"url": bad})
		if _, err := op.rewriteWorkspaceFileNavigate("browser_navigate", args); !errors.Is(err, errNotSent) {
			t.Fatalf("bad URL %q: err=%v, want errNotSent", bad, err)
		}
	}

	// 6. file:// is still rejected when WorkingDirectory is empty.
	emptyOp := &operation{spec: provider.OperationSpec{}, cancel: func() {}}
	fileArgs := json.RawMessage(`{"url":"file:///etc/passwd"}`)
	if _, err := emptyOp.rewriteWorkspaceFileNavigate("browser_navigate", fileArgs); !errors.Is(err, errNotSent) {
		t.Fatalf("empty WorkingDirectory file:// err=%v, want errNotSent", err)
	}
	if got, err := emptyOp.rewriteWorkspaceFileNavigate("browser_navigate", httpArgs); err != nil || string(got) != string(httpArgs) {
		t.Fatalf("empty WorkingDirectory https passthrough: got=%s err=%v", got, err)
	}
}
