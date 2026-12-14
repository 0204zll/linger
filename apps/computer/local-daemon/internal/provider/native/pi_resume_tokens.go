package native

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/runtimehistory"
)

const (
	maxPiResumeBytes   = 64 << 20
	maxPiResumeEntries = 64 << 10
)

// EstimatePiResumeTokens counts prompt text and Pi's projected active branch.
// An unverified transcript must go through Pi's normal resume.
func EstimatePiResumeTokens(ctx context.Context, prompt string, spec RunSpec) (int, bool) {
	if !piValidSessionID(spec.ResumeID) || spec.Dir == "" || spec.RuntimeHome == "" {
		return 0, false
	}
	for _, path := range []string{filepath.Dir(spec.RuntimeHome), spec.RuntimeHome} {
		if info, err := os.Lstat(path); err != nil || !info.IsDir() {
			return 0, false
		}
	}
	root, err := os.OpenRoot(spec.RuntimeHome)
	if err != nil {
		return 0, false
	}
	defer root.Close()
	file, info, err := runtimehistory.OpenPiTranscript(ctx, root, spec.ResumeID)
	if err != nil {
		return 0, false
	}
	defer file.Close()
	if info.Size() <= 0 || info.Size() > maxPiResumeBytes {
		return 0, false
	}
	dir, err := filepath.EvalSymlinks(spec.Dir)
	if err != nil {
		return 0, false
	}
	scanner := bufio.NewScanner(io.NewSectionReader(file, 0, info.Size()))
	scanner.Buffer(make([]byte, 64<<10), 8<<20)
	if !scanner.Scan() || !json.Valid(scanner.Bytes()) || !piSessionHeaderValid(bytes.NewReader(scanner.Bytes()), spec.ResumeID, dir) {
		return 0, false
	}
	entries := make(map[string]*piSessionEntry)
	leaf := ""
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var entry piSessionEntry
		if ctx.Err() != nil || len(entries) >= maxPiResumeEntries || json.Unmarshal(line, &entry) != nil ||
			entry.ID == "" || entry.Type == "" || entry.Type == "session" || entries[entry.ID] != nil {
			return 0, false
		}
		entries[entry.ID] = &entry
		leaf = entry.ID
	}
	if scanner.Err() != nil || ctx.Err() != nil {
		return 0, false
	}
	// Branches can share ancestors, but revisiting an ID in the same walk
	// means a cycle. Validate even the history hidden by compaction.
	visited := make(map[string]string, len(entries))
	for start := range entries {
		for id := start; id != ""; id = entries[id].ParentID {
			if entries[id] == nil || visited[id] == start || ctx.Err() != nil {
				return 0, false
			}
			if visited[id] != "" {
				break
			}
			visited[id] = start
		}
	}
	path := make([]piSessionEntry, 0, len(entries))
	for leaf != "" {
		entry := entries[leaf]
		path = append(path, *entry)
		leaf = entry.ParentID
	}
	slices.Reverse(path)

	tokens := piTextTokens(spec.SystemPrompt) + piTextTokens(prompt)
	for _, instructions := range []*string{spec.BaseInstructions, spec.DeveloperInstructions} {
		if instructions != nil {
			tokens += piTextTokens(*instructions)
		}
	}
	for _, entry := range piBuildSessionProjection(path) {
		if ctx.Err() != nil {
			return 0, false
		}
		for _, msg := range entry.messages {
			tokens += piResumeMessageTokens(msg)
		}
	}
	return tokens, true
}

func piTextTokens(text string) int {
	ascii, nonASCII := 0, 0
	for _, r := range text {
		if r <= 0x7f {
			ascii++
		} else {
			nonASCII++
		}
	}
	return (ascii+3)/4 + (nonASCII*2+2)/3
}

func piResumeMessageTokens(msg piContextMsg) int {
	tokens := piTextTokens(msg.Summary) + piTextTokens(msg.Command) + piTextTokens(msg.Output)
	for _, section := range msg.Sections {
		tokens += piTextTokens(section)
	}
	if piIsJSONString(msg.Content) {
		var text string
		if json.Unmarshal(msg.Content, &text) == nil {
			tokens += piTextTokens(text)
		}
		return tokens
	}
	var blocks []piContentBlock
	if json.Unmarshal(msg.Content, &blocks) == nil {
		for _, block := range blocks {
			switch block.Type {
			case "text":
				tokens += piTextTokens(block.Text)
			case "thinking":
				tokens += piTextTokens(block.Thinking)
			case "toolCall":
				tokens += piTextTokens(block.Name) + piTextTokens(string(block.Arguments))
			}
		}
	}
	return tokens
}
