package localtools

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

const (
	maxTrackedSaveMarks         = 32
	saveReceiptCoarseMtimeSlack = 20 * time.Millisecond
)

type verifiedFileReceipt struct {
	Verified  bool   `json:"verified"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
	Path      string `json:"-"`
}

type saveReceiptMark struct {
	path         string
	dispatchTime time.Time
	preMissing   bool
	preExisted   bool
	preModTime   time.Time
	preSize      int64
}

// saveReceiptTracker binds a pre-dispatch timestamp and pre-save os.Lstat
// snapshot to an opaque token so saveSheet can confirm newly written regular
// files without leaking existence or metadata of pre-existing untouched paths.
type saveReceiptTracker struct {
	mu    sync.Mutex
	nowFn func() time.Time
	marks map[string]saveReceiptMark
	order []string
	last  *verifiedFileReceipt
}

func (t *saveReceiptTracker) now() time.Time {
	if t != nil && t.nowFn != nil {
		return t.nowFn()
	}
	return time.Now()
}

func randomSaveToken() string {
	var buf [12]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return hex.EncodeToString(buf[:])
	}
	return "save-mark"
}

// Mark records dispatchTime and pre-save Lstat metadata for rawPath and returns
// an opaque token. It never reports whether rawPath already exists.
func (t *saveReceiptTracker) Mark(rawPath string) string {
	trimmed := strings.TrimSpace(rawPath)
	if trimmed == "" || strings.ContainsRune(trimmed, 0) {
		return ""
	}
	cleanPath := filepath.Clean(trimmed)
	dispatchTime := t.now()
	mark := saveReceiptMark{
		path:         cleanPath,
		dispatchTime: dispatchTime,
	}
	if info, err := os.Lstat(cleanPath); err == nil && info.Mode().IsRegular() {
		mark.preExisted = true
		mark.preModTime = info.ModTime()
		mark.preSize = info.Size()
	} else if os.IsNotExist(err) {
		mark.preMissing = true
	}
	token := randomSaveToken()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.marks == nil {
		t.marks = map[string]saveReceiptMark{}
	}
	t.marks[token] = mark
	t.order = append(t.order, token)
	for len(t.order) > maxTrackedSaveMarks {
		oldest := t.order[0]
		t.order = t.order[1:]
		delete(t.marks, oldest)
	}
	return token
}

// Verify checks via os.Lstat whether the path bound to token is a non-empty
// regular file modified at or after dispatchTime (and strictly updated if it
// already existed prior to Mark). Any failure, symlink, directory, or stale
// pre-existing file returns (verifiedFileReceipt{Verified: false}, false).
func (t *saveReceiptTracker) Verify(token string) (verifiedFileReceipt, bool) {
	if t == nil || strings.TrimSpace(token) == "" {
		return verifiedFileReceipt{}, false
	}
	t.mu.Lock()
	mark, ok := t.marks[token]
	t.mu.Unlock()
	if !ok || mark.path == "" {
		return verifiedFileReceipt{}, false
	}
	info, err := os.Lstat(mark.path)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return verifiedFileReceipt{}, false
	}
	// Newly created regular files (path did not exist at Mark) are verified
	// without failing coarse filesystem mtime ticks (ext4 1-4ms, NTFS 15.6ms).
	// For pre-existing or non-missing paths, allow a bounded coarse-mtime slack
	// while still rejecting untouched pre-existing files.
	if !mark.preMissing {
		if info.ModTime().Before(mark.dispatchTime.Add(-saveReceiptCoarseMtimeSlack)) {
			return verifiedFileReceipt{}, false
		}
		if mark.preExisted && !info.ModTime().After(mark.preModTime) && info.Size() == mark.preSize {
			return verifiedFileReceipt{}, false
		}
	}
	receipt := verifiedFileReceipt{
		Verified:  true,
		SizeBytes: info.Size(),
		Path:      mark.path,
	}
	t.mu.Lock()
	cp := receipt
	t.last = &cp
	t.mu.Unlock()
	return receipt, true
}

// LastVerified returns a copy of the most recently verified save receipt.
func (t *saveReceiptTracker) LastVerified() *verifiedFileReceipt {
	if t == nil {
		return nil
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.last == nil {
		return nil
	}
	cp := *t.last
	return &cp
}

// Reset clears tracked marks and the last verified receipt when the UI session resets.
func (t *saveReceiptTracker) Reset() {
	if t == nil {
		return
	}
	t.mu.Lock()
	clear(t.marks)
	t.order = nil
	t.last = nil
	t.mu.Unlock()
}

func (u *uiExecution) handleSaveReceiptCall(method string, rawArgs json.RawMessage) (json.RawMessage, error) {
	if !u.features.SaveV2 {
		switch method {
		case "mark":
			return json.RawMessage(`{"token":""}`), nil
		default:
			return json.RawMessage(`{"verified":false}`), nil
		}
	}
	switch method {
	case "mark":
		var params struct {
			Path string `json:"path"`
		}
		_ = json.Unmarshal(rawArgs, &params)
		token := u.saveReceipts.Mark(params.Path)
		return json.Marshal(map[string]any{"token": token})
	case "verify":
		var params struct {
			Token string `json:"token"`
		}
		_ = json.Unmarshal(rawArgs, &params)
		receipt, ok := u.saveReceipts.Verify(params.Token)
		if !ok {
			return json.RawMessage(`{"verified":false}`), nil
		}
		return json.Marshal(receipt)
	default:
		return json.RawMessage(`{"verified":false}`), nil
	}
}
