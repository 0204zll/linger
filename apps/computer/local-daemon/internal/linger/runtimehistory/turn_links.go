package runtimehistory

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
)

const (
	turnLinksFileName = ".linger-turns.json"
	maxTurnLinksBytes = 256 << 10
)

var turnLinksMu sync.Mutex

type turnLinksDocument struct {
	Turns map[string]string `json:"turns"`
}

func readTurnLinks(root *os.Root, relPath string) map[string]string {
	info, err := root.Lstat(relPath)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > maxTurnLinksBytes {
		return nil
	}
	file, err := root.Open(relPath)
	if err != nil {
		return nil
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, maxTurnLinksBytes+1))
	if err != nil || len(raw) > maxTurnLinksBytes {
		return nil
	}
	var doc turnLinksDocument
	if json.Unmarshal(raw, &doc) != nil || len(doc.Turns) == 0 {
		return nil
	}
	return doc.Turns
}

func mergeTurnLinks(root *os.Root, relDir string, updates map[string]string) error {
	if len(updates) == 0 {
		return nil
	}
	turnLinksMu.Lock()
	defer turnLinksMu.Unlock()

	relPath := filepath.Join(relDir, turnLinksFileName)
	if info, err := root.Lstat(relPath); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fail("turn_links_invalid")
		}
	}
	links := readTurnLinks(root, relPath)
	if links == nil {
		links = make(map[string]string, len(updates))
	}
	changed := false
	for nativeTurnID, daemonTurnID := range updates {
		if nativeTurnID == "" || daemonTurnID == "" {
			continue
		}
		if _, exists := links[nativeTurnID]; exists {
			continue
		}
		links[nativeTurnID] = daemonTurnID
		changed = true
	}
	if !changed {
		return nil
	}
	encoded, err := json.Marshal(turnLinksDocument{Turns: links})
	if err != nil {
		return err
	}
	if len(encoded) > maxTurnLinksBytes {
		return nil
	}
	var nonce [8]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return err
	}
	tmpPath := filepath.Join(relDir, fmt.Sprintf(".linger-turns-%s.tmp", hex.EncodeToString(nonce[:])))
	file, err := root.OpenFile(tmpPath, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, writeErr := file.Write(encoded)
	if writeErr == nil {
		writeErr = file.Sync()
	}
	if closeErr := file.Close(); writeErr == nil {
		writeErr = closeErr
	}
	if writeErr != nil {
		_ = root.Remove(tmpPath)
		return writeErr
	}
	if err := root.Rename(tmpPath, relPath); err != nil {
		_ = root.Remove(tmpPath)
		return err
	}
	return nil
}

// RecordAntigravityTurn records a durable mapping from native Antigravity turn
// keys written at or after startOffset to daemonTurnID so native history reads
// link turns accurately across no-tool runs, ID-less records, and multi-turn sessions.
// It reports whether at least one native turn key was found at or after startOffset.
func RecordAntigravityTurn(storeRoot, sessionID, daemonTurnID string, startOffset int64) (bool, error) {
	if strings.TrimSpace(storeRoot) == "" || !threadIDRE.MatchString(sessionID) || strings.TrimSpace(daemonTurnID) == "" {
		return false, nil
	}
	file, info, err := OpenAntigravityTranscript(storeRoot, sessionID)
	if err != nil {
		return false, err
	}
	defer file.Close()
	size := info.Size()
	if size <= 0 || size > maxRolloutBytes {
		return false, nil
	}
	if startOffset < 0 || size < startOffset {
		startOffset = 0
	}
	raw := make([]byte, int(size))
	if _, err := io.ReadFull(io.NewSectionReader(file, 0, size), raw); err != nil {
		return false, err
	}
	hasNewline := len(raw) > 0 && raw[len(raw)-1] == '\n'
	lines := bytes.Split(raw, []byte{'\n'})
	if hasNewline {
		lines = lines[:len(lines)-1]
	}

	updates := map[string]string{}
	sawAnyUserInput := false
	firstStepAtOrAfter := ""
	var offset int64
	for ordinal, rawLine := range lines {
		lineStart := offset
		offset += int64(len(rawLine)) + 1
		line := bytes.TrimSuffix(rawLine, []byte{'\r'})
		if len(line) == 0 {
			continue
		}
		var value map[string]any
		if json.Unmarshal(line, &value) != nil {
			break
		}
		kind := stringValue(value, "type", 256)
		stepTurn := antigravityRawStepTurnID(value, ordinal)
		if kind == "USER_INPUT" {
			sawAnyUserInput = true
			if lineStart >= startOffset {
				updates[stepTurn] = daemonTurnID
			}
		} else if lineStart >= startOffset && firstStepAtOrAfter == "" {
			firstStepAtOrAfter = stepTurn
		}
	}
	if len(updates) == 0 && !sawAnyUserInput && startOffset == 0 && firstStepAtOrAfter != "" {
		updates[firstStepAtOrAfter] = daemonTurnID
	}
	if len(updates) == 0 {
		return false, nil
	}
	root, err := os.OpenRoot(storeRoot)
	if err != nil {
		return false, err
	}
	defer root.Close()
	relDir := filepath.Join("brain", sessionID, ".system_generated", "logs")
	for _, segment := range []string{
		"brain",
		filepath.Join("brain", sessionID),
		filepath.Join("brain", sessionID, ".system_generated"),
		relDir,
	} {
		segInfo, statErr := root.Lstat(segment)
		if statErr != nil || segInfo.Mode()&os.ModeSymlink != 0 || !segInfo.IsDir() {
			return false, fail("transcript_unavailable")
		}
	}
	if err := mergeTurnLinks(root, relDir, updates); err != nil {
		return false, err
	}
	return true, nil
}

func antigravityRawStepTurnID(value map[string]any, ordinal int) string {
	if raw, ok := value["step_index"].(float64); ok && raw >= 0 && math.Trunc(raw) == raw && raw <= maxJSONSafeInteger {
		return "step-" + strconv.FormatInt(int64(raw), 10)
	}
	return "ordinal-" + strconv.Itoa(ordinal)
}

func openPiTranscriptInSessionDir(sessionDir, sessionID string) (*os.Root, *os.File, os.FileInfo, error) {
	if strings.TrimSpace(sessionDir) == "" || !threadIDRE.MatchString(sessionID) {
		return nil, nil, nil, fail("transcript_unavailable")
	}
	root, err := os.OpenRoot(sessionDir)
	if err != nil {
		return nil, nil, nil, err
	}
	dir, err := root.Open(".")
	if err != nil {
		_ = root.Close()
		return nil, nil, nil, err
	}
	entries, err := dir.ReadDir(maxDirectoryEntries + 1)
	closeErr := dir.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		_ = root.Close()
		return nil, nil, nil, err
	}
	if closeErr != nil {
		_ = root.Close()
		return nil, nil, nil, closeErr
	}
	if len(entries) > maxDirectoryEntries {
		_ = root.Close()
		return nil, nil, nil, fail("transcript_scan_limit")
	}
	transcript := ""
	suffix := "_" + sessionID + ".jsonl"
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), suffix) {
			continue
		}
		if entry.Type()&os.ModeSymlink != 0 || entry.IsDir() {
			_ = root.Close()
			return nil, nil, nil, fail("transcript_symlink")
		}
		if transcript != "" {
			_ = root.Close()
			return nil, nil, nil, fail("transcript_session_ambiguous")
		}
		transcript = entry.Name()
	}
	if transcript == "" {
		_ = root.Close()
		return nil, nil, nil, fail("transcript_unavailable")
	}
	file, err := root.Open(transcript)
	if err != nil {
		_ = root.Close()
		return nil, nil, nil, err
	}
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		_ = file.Close()
		_ = root.Close()
		return nil, nil, nil, fail("transcript_unavailable")
	}
	return root, file, info, nil
}

// PiTranscriptOffset returns the current byte size of a Pi session transcript,
// or 0 if the transcript does not exist yet.
func PiTranscriptOffset(sessionDir, sessionID string) int64 {
	root, file, info, err := openPiTranscriptInSessionDir(sessionDir, sessionID)
	if err != nil {
		return 0
	}
	_ = file.Close()
	_ = root.Close()
	if info.Size() < 0 {
		return 0
	}
	return info.Size()
}

// RecordPiTurn records a durable mapping from Pi user-message entry IDs written
// at or after startOffset to daemonTurnID so native history reads correlate Pi
// runs accurately across no-tool turns, in-flight calls, and successive runs.
// It reports whether at least one user-message entry was found at or after startOffset.
func RecordPiTurn(sessionDir, sessionID, daemonTurnID string, startOffset int64) (bool, error) {
	if strings.TrimSpace(sessionDir) == "" || !threadIDRE.MatchString(sessionID) || strings.TrimSpace(daemonTurnID) == "" {
		return false, nil
	}
	root, file, info, err := openPiTranscriptInSessionDir(sessionDir, sessionID)
	if err != nil {
		return false, err
	}
	defer root.Close()
	defer file.Close()

	size := info.Size()
	if size <= 0 || size > maxRolloutBytes {
		return false, nil
	}
	if startOffset < 0 || size < startOffset {
		startOffset = 0
	}
	raw := make([]byte, int(size))
	if _, err := io.ReadFull(io.NewSectionReader(file, 0, size), raw); err != nil {
		return false, err
	}
	hasNewline := len(raw) > 0 && raw[len(raw)-1] == '\n'
	lines := bytes.Split(raw, []byte{'\n'})
	if hasNewline {
		lines = lines[:len(lines)-1]
	}

	updates := map[string]string{}
	var offset int64
	for _, rawLine := range lines {
		lineStart := offset
		offset += int64(len(rawLine)) + 1
		if lineStart < startOffset {
			continue
		}
		line := bytes.TrimSuffix(rawLine, []byte{'\r'})
		if len(line) == 0 {
			continue
		}
		var value map[string]any
		if json.Unmarshal(line, &value) != nil {
			break
		}
		if stringValue(value, "type", 256) != "message" {
			continue
		}
		message := objectValue(value["message"])
		if stringValue(message, "role", 64) != "user" {
			continue
		}
		if id := stringValue(value, "id", 256); id != "" {
			updates[id] = daemonTurnID
		}
	}
	if len(updates) == 0 {
		return false, nil
	}
	if err := mergeTurnLinks(root, ".", updates); err != nil {
		return false, err
	}
	return true, nil
}
