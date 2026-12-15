package localtools

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"mime"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// workspacePreview is an Operation-scoped loopback HTTP server that serves
// files strictly inside the Operation's WorkingDirectory over an unguessable
// per-Operation token prefix. It lets Playwright safely preview workspace HTML
// (including ES modules and relative assets) without enabling file:// access
// in Chromium or spawning ad-hoc shell servers.
type workspacePreview struct {
	mu       sync.Mutex
	rootReal string
	root     *os.Root
	prefix   string
	baseURL  string
	server   *http.Server
	closed   bool
}

func openWorkspacePreview(workingDir string) (*workspacePreview, error) {
	if !filepath.IsAbs(workingDir) {
		return nil, errors.New("workspace preview requires an absolute working directory")
	}
	rootReal, err := filepath.EvalSymlinks(workingDir)
	if err != nil {
		return nil, fmt.Errorf("resolve workspace root: %w", err)
	}
	root, err := os.OpenRoot(rootReal)
	if err != nil {
		return nil, fmt.Errorf("open workspace root: %w", err)
	}
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		_ = root.Close()
		return nil, err
	}
	token := rand.Text()
	p := &workspacePreview{
		rootReal: rootReal,
		root:     root,
		prefix:   "/preview/" + token + "/",
		baseURL:  "http://" + listener.Addr().String() + "/preview/" + token + "/",
	}
	p.server = &http.Server{
		Handler:           http.HandlerFunc(p.serveHTTP),
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() { _ = p.server.Serve(listener) }()
	return p, nil
}

func (p *workspacePreview) close() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	p.mu.Unlock()
	_ = p.server.Close()
	if p.root != nil {
		_ = p.root.Close()
	}
}

func (p *workspacePreview) urlFor(realTarget, rawQuery, fragment string) (string, error) {
	rel, err := filepath.Rel(p.rootReal, realTarget)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", errors.New("file is outside the task workspace")
	}
	parts := strings.Split(filepath.ToSlash(rel), "/")
	for i, part := range parts {
		parts[i] = url.PathEscape(part)
	}
	u := p.baseURL + strings.Join(parts, "/")
	if rawQuery != "" {
		u += "?" + rawQuery
	}
	if fragment != "" {
		u += "#" + fragment
	}
	return u, nil
}

func (p *workspacePreview) serveHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if !strings.HasPrefix(r.URL.Path, p.prefix) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	rel := strings.TrimPrefix(r.URL.Path, p.prefix)
	if rel == "" || strings.ContainsRune(rel, '\x00') || hasDotSegment(rel) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	candidate := filepath.Join(p.rootReal, filepath.FromSlash(rel))
	realTarget, err := filepath.EvalSymlinks(candidate)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if !pathWithinRoot(p.rootReal, realTarget) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	relReal, relErr := filepath.Rel(p.rootReal, realTarget)
	if relErr != nil || relReal == "." || hasDotSegment(filepath.ToSlash(relReal)) {
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	// Stat through the confined os.Root before opening so a Unix FIFO or
	// device node in the workspace cannot block the HTTP handler in Open.
	preInfo, err := p.root.Lstat(relReal)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	if !preInfo.Mode().IsRegular() {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	// Open through the confined os.Root handle and stat the opened descriptor
	// so symlink swaps or renames after EvalSymlinks cannot escape rootReal.
	f, err := p.root.Open(relReal)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			http.Error(w, "not found", http.StatusNotFound)
			return
		}
		http.Error(w, "forbidden", http.StatusForbidden)
		return
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() {
		http.Error(w, "not found", http.StatusNotFound)
		return
	}
	if ct := previewContentType(realTarget); ct != "" {
		w.Header().Set("Content-Type", ct)
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Security-Policy", "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'")
	http.ServeContent(w, r, info.Name(), info.ModTime(), f)
}

func hasDotSegment(slashPath string) bool {
	for _, seg := range strings.Split(slashPath, "/") {
		if strings.HasPrefix(seg, ".") && seg != "" {
			return true
		}
	}
	return false
}

func previewContentType(path string) string {
	switch strings.ToLower(filepath.Ext(path)) {
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".wasm":
		return "application/wasm"
	default:
		return mime.TypeByExtension(filepath.Ext(path))
	}
}

// rewriteWorkspaceFileNavigate rewrites a browser_navigate file:// URL that
// resolves strictly inside op.spec.WorkingDirectory to the Operation's private
// loopback preview server. Any file:// URL outside the workspace is rejected
// with errNotSent so Chromium never receives arbitrary file:// requests.
func (op *operation) rewriteWorkspaceFileNavigate(name string, args json.RawMessage) (json.RawMessage, error) {
	if name != "browser_navigate" {
		return args, nil
	}
	var obj map[string]any
	if err := json.Unmarshal(args, &obj); err != nil {
		return args, nil //nolint:nilerr // non-object arguments are left to the tool schema validator
	}
	rawURL, _ := obj["url"].(string)
	trimmed := strings.TrimSpace(rawURL)
	if !strings.HasPrefix(strings.ToLower(trimmed), "file:") {
		return args, nil
	}
	if op.spec.WorkingDirectory == "" {
		return nil, codedErrorf("FILE_URL_OUTSIDE_WORKSPACE", "file:// URLs require an active workspace directory: %w", errNotSent)
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(parsed.Scheme, "file") {
		return nil, codedErrorf("FILE_URL_INVALID", "invalid file:// URL: %w", errNotSent)
	}
	if parsed.Host != "" && !strings.EqualFold(parsed.Host, "localhost") {
		return nil, codedErrorf("FILE_URL_OUTSIDE_WORKSPACE", "remote or UNC file:// URLs are not allowed: %w", errNotSent)
	}
	localPath, err := fileURLToLocalPath(parsed)
	if err != nil {
		return nil, codedErrorf("FILE_URL_OUTSIDE_WORKSPACE", "%w: %w", err, errNotSent)
	}
	realTarget, err := resolveContainedFile(localPath, op.spec.WorkingDirectory)
	if err != nil {
		return nil, codedErrorf("FILE_URL_OUTSIDE_WORKSPACE", "only existing files inside the task workspace can be previewed via file:// (%w): %w", err, errNotSent)
	}
	op.mu.Lock()
	preview := op.preview
	op.mu.Unlock()
	if preview == nil {
		started, err := openWorkspacePreview(op.spec.WorkingDirectory)
		if err != nil {
			return nil, codedErrorf("WORKSPACE_PREVIEW_UNAVAILABLE", "%w: %w", err, errNotSent)
		}
		op.mu.Lock()
		if op.preview == nil {
			op.preview = started
			preview = started
		} else {
			preview = op.preview
			started.close()
		}
		op.mu.Unlock()
	}
	rewritten, err := preview.urlFor(realTarget, parsed.RawQuery, parsed.Fragment)
	if err != nil {
		return nil, codedErrorf("FILE_URL_OUTSIDE_WORKSPACE", "%w: %w", err, errNotSent)
	}
	obj["url"] = rewritten
	encoded, err := json.Marshal(obj)
	if err != nil {
		return nil, err
	}
	return encoded, nil
}
