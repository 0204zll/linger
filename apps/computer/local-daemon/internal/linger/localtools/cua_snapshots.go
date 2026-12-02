package localtools

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// snapshotRowsKept bounds how many reads the Computer remembers, across
// windows. Each input to the Computer's own browser adds about three reads
// (the tab check, the read after it and the tab count), and an Agent acts on
// its latest read; a full browser tree is a few hundred kilobytes, so the
// bound also caps memory. The current snapshot ID survives row eviction.
const snapshotRowsKept = 16

// snapshotRows remembers the rows of the window reads that pass through one
// driver connection. Cua keeps one snapshot per window, and any read replaces
// it, including the Computer's own reads between the Agent's read and its
// input, such as the tab count of the Computer's own browser. remap carries a
// token of an older read over to the current snapshot when that row reads the
// same in both, so the Computer's own reads never stale the Agent's tokens.
type snapshotRows struct {
	mu sync.Mutex
	// reads maps a snapshot_id to its window and its rows by index.
	reads map[string]snapshotRead
	order []string
	// current is, per window, the snapshot_id of its latest read, or empty
	// when a script may have read it since.
	current map[string]windowSnapshot
	// All connections to the same desktop share this counter, not their rows.
	generation *atomic.Uint64
}

type snapshotRead struct {
	window     string
	rows       map[string]string
	generation uint64
}

type windowSnapshot struct {
	id         string
	generation uint64
}

func newSnapshotRows(generation *atomic.Uint64) *snapshotRows {
	return &snapshotRows{reads: map[string]snapshotRead{}, current: map[string]windowSnapshot{}, generation: generation}
}

// observe records the rows of a read, or forgets the current snapshots after
// a script, whose reads run inside the driver: the reads it made after its
// last input are recorded from its result once the fence for it is set.
func (s *snapshotRows) observe(params any, result json.RawMessage) {
	call, _ := params.(map[string]any)
	name, _ := call["name"].(string)
	if name == "run_script" {
		s.mu.Lock()
		clear(s.current)
		s.mu.Unlock()
		return
	}
	if name != "get_window_state" {
		return
	}
	var reply struct {
		Structured windowRead `json:"structuredContent"`
	}
	if json.Unmarshal(result, &reply) == nil {
		s.record(reply.Structured)
	}
}

// windowRead is the part of a get_window_state result that names its rows.
type windowRead struct {
	Snapshot string  `json:"snapshot_id"`
	PID      float64 `json:"pid"`
	Window   float64 `json:"window_id"`
	Tree     string  `json:"tree_markdown"`
	Diff     string  `json:"tree_diff"`
	Since    string  `json:"since"`
	Status   string  `json:"since_status"`
}

// record keeps the rows of read as its window's current snapshot.
func (s *snapshotRows) record(read windowRead) {
	if read.Snapshot == "" {
		return
	}
	window := fmt.Sprintf("%g:%g", read.PID, read.Window)
	rows := map[string]string{}
	s.mu.Lock()
	defer s.mu.Unlock()
	text := read.Tree
	if read.Status == "no_change" && text == "" {
		baseID := read.Since
		if baseID == "" {
			baseID = s.current[window].id
		}
		if base, ok := s.reads[baseID]; ok && base.window == window {
			maps.Copy(rows, base.rows)
		}
	} else if read.Status == "diff" {
		text = read.Diff
		// Rows a diff does not list keep their index, unless Cua's
		// "reindexed:" line, the only sign it gives, says the indices
		// shifted.
		if base, ok := s.reads[read.Since]; ok && base.window == window && !strings.Contains(read.Diff, "reindexed:") {
			maps.Copy(rows, base.rows)
		}
	}
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimLeft(line, " ")
		removed := strings.HasPrefix(trimmed, "- [") && read.Status == "diff"
		index, row, ok := snapshotRow(trimmed)
		if !ok {
			continue
		}
		if removed {
			delete(rows, index)
			continue
		}
		rows[index] = row
	}
	if _, known := s.reads[read.Snapshot]; !known {
		s.order = append(s.order, read.Snapshot)
	}
	generation := s.generation.Load()
	s.reads[read.Snapshot] = snapshotRead{window: window, rows: rows, generation: generation}
	s.current[window] = windowSnapshot{id: read.Snapshot, generation: generation}
	for len(s.order) > snapshotRowsKept {
		delete(s.reads, s.order[0])
		s.order = s.order[1:]
	}
}

// snapshotRow splits a row such as `- [12] AXLink "Kettle"` or a diff row
// such as `~ [12] AXLink "Kettle"` into its index and the row from the index
// on. Indentation differs between a full and a filtered read, so it is
// dropped.
func snapshotRow(line string) (index, row string, ok bool) {
	for _, mark := range []string{"- ", "+ ", "~ "} {
		line = strings.TrimPrefix(line, mark)
	}
	if !strings.HasPrefix(line, "[") {
		return "", "", false
	}
	index, _, ok = strings.Cut(line[1:], "] ")
	if !ok || index == "" || strings.Trim(index, "0123456789") != "" {
		return "", "", false
	}
	return index, line, true
}

// scriptToken finds an element token written into a script or its args.
var scriptToken = regexp.MustCompile(`\bs[0-9a-f]{8}:[0-9]+\b`)

// staleWindowToken requires evidence from this connection for the named
// window, observed after the last input to the shared desktop.
func (s *snapshotRows) staleWindowToken(arguments map[string]any) bool {
	token, _ := arguments["element_token"].(string)
	id, _, ok := strings.Cut(token, ":")
	if !ok {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	window := fmt.Sprintf("%v:%v", arguments["pid"], arguments["window_id"])
	generation := s.generation.Load()
	if read, known := s.reads[id]; known {
		return read.window != window || read.generation != generation
	}
	current, known := s.current[window]
	return !known || current.id != id || current.generation != generation
}

// remap points element_token, and each token written into a script, at the
// window's current snapshot when the token names an older read whose row
// reads the same there. A row that changed, or a read the Computer does not
// remember, keeps its token, which Cua then refuses as stale.
func (s *snapshotRows) remap(arguments map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if token, ok := arguments["element_token"].(string); ok {
		arguments["element_token"] = s.carry(token)
	}
	if script, ok := arguments["script"].(string); ok {
		arguments["script"] = scriptToken.ReplaceAllStringFunc(script, s.carry)
	}
}

// sent fences off every read so far: the input just sent may have changed
// the page, so a token of an earlier read must not land on a row that only
// reads the same. A read changes nothing, so it fences nothing: the Agent's
// own read must still carry over the Computer's reads before its next input.
func (s *snapshotRows) sent(name string) {
	if cuaReadTools[name] || name == "clipboard_write" {
		return
	}
	s.generation.Add(1)
}

// unpressable reports whether token names a remembered row that lists no
// press action, such as a web page's static text, which lists none; Cua then
// warns that the press may not have taken.
func (s *snapshotRows) unpressable(token string) bool {
	snapshot, index, ok := strings.Cut(token, ":")
	if !ok {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	row, ok := s.reads[snapshot].rows[index]
	if !ok {
		return false
	}
	_, actions, _ := strings.Cut(row, "[actions=[")
	return !strings.Contains(actions, "press")
}

// rowByToken returns the remembered row text after `[N] ` for token, if present.
func (s *snapshotRows) rowByToken(token string) (string, bool) {
	if s == nil {
		return "", false
	}
	snapshot, index, ok := strings.Cut(token, ":")
	if !ok {
		return "", false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	row, found := s.reads[snapshot].rows[index]
	if !found {
		return "", false
	}
	_, body, ok := strings.Cut(row, "] ")
	if !ok {
		return "", false
	}
	return body, true
}

// hasBaseline reports whether (pid, window) has a recorded snapshot on this
// connection, so a post-input read can safely request since: "latest".
func (s *snapshotRows) hasBaseline(pid, window any) bool {
	if s == nil {
		return false
	}
	key := windowSnapshotKey(pid, window)
	if key == "" {
		return false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.current[key]
	return ok && current.id != ""
}

// forgetWindow removes the recorded current snapshot for (pid, window) when
// the window disappears from list_windows, so a reused CGWindowID that later
// reopens is not treated as already observed.
func (s *snapshotRows) forgetWindow(pid, window any) {
	if s == nil {
		return
	}
	key := windowSnapshotKey(pid, window)
	if key == "" {
		return
	}
	s.mu.Lock()
	delete(s.current, key)
	s.mu.Unlock()
}

// currentRows returns a copy of the latest remembered tree rows for
// (pid, window), or nil when none are available.
func (s *snapshotRows) currentRows(pid, window any) map[string]string {
	if s == nil {
		return nil
	}
	key := windowSnapshotKey(pid, window)
	if key == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	current, ok := s.current[key]
	if !ok || current.id == "" {
		return nil
	}
	read, ok := s.reads[current.id]
	if !ok || len(read.rows) == 0 {
		return nil
	}
	return maps.Clone(read.rows)
}

// parseSnapshotRows extracts index->row entries from a full accessibility tree
// markdown string using the same normalization as snapshotRows.record.
func parseSnapshotRows(text string) map[string]string {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	rows := map[string]string{}
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimLeft(line, " ")
		if index, row, ok := snapshotRow(trimmed); ok {
			rows[index] = row
		}
	}
	if len(rows) == 0 {
		return nil
	}
	return rows
}

func windowSnapshotKey(pid, window any) string {
	p, okP := asFloat64(pid)
	w, okW := asFloat64(window)
	if !okP || !okW {
		return ""
	}
	return fmt.Sprintf("%g:%g", p, w)
}

func asFloat64(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		return v, true
	case int:
		return float64(v), true
	case int64:
		return float64(v), true
	default:
		return 0, false
	}
}

// carry returns the token on the current snapshot of its window, or the
// token itself.
func (s *snapshotRows) carry(token string) string {
	snapshot, index, ok := strings.Cut(token, ":")
	if !ok {
		return token
	}
	read, known := s.reads[snapshot]
	if !known || read.generation != s.generation.Load() {
		return token
	}
	current := s.current[read.window].id
	if current == "" || current == snapshot {
		return token
	}
	if row, ok := read.rows[index]; ok && s.reads[current].rows[index] == row {
		return current + ":" + index
	}
	return token
}

func removedDiffLineID(line string) (id int, indent string, ok bool) {
	trimmed := strings.TrimLeft(line, " ")
	if !strings.HasPrefix(trimmed, "- [") {
		return 0, "", false
	}
	idStr, _, found := strings.Cut(trimmed[3:], "] ")
	if !found || idStr == "" || strings.Trim(idStr, "0123456789") != "" {
		return 0, "", false
	}
	n, err := strconv.Atoi(idStr)
	if err != nil {
		return 0, "", false
	}
	return n, line[:len(line)-len(trimmed)], true
}

// compactRemovedDiffLines collapses runs of 3 or more consecutive removed-element
// diff lines (`- [12] ...`, `- [13] ...`, `- [14] ...`) with consecutive integer
// IDs into a single compact line `- [12..14] (3 removed)`.
func compactRemovedDiffLines(text string) string {
	if !strings.Contains(text, "- [") {
		return text
	}
	lines := strings.Split(text, "\n")
	out := make([]string, 0, len(lines))
	var run []string
	var runIndent string
	var runStart, runEnd int
	flush := func() {
		if len(run) >= 3 {
			out = append(out, fmt.Sprintf("%s- [%d..%d] (%d removed)", runIndent, runStart, runEnd, len(run)))
		} else {
			out = append(out, run...)
		}
		run = run[:0]
	}
	for _, line := range lines {
		id, indent, ok := removedDiffLineID(line)
		if !ok {
			if len(run) > 0 {
				flush()
			}
			out = append(out, line)
			continue
		}
		if len(run) == 0 {
			run = append(run, line)
			runIndent, runStart, runEnd = indent, id, id
			continue
		}
		if id == runEnd+1 && indent == runIndent {
			run = append(run, line)
			runEnd = id
			continue
		}
		flush()
		run = append(run, line)
		runIndent, runStart, runEnd = indent, id, id
	}
	if len(run) > 0 {
		flush()
	}
	return strings.Join(out, "\n")
}

// compactDiffContent compacts consecutive removed-element diff lines in text
// parts of a delta get_window_state content slice.
func compactDiffContent(parts []json.RawMessage) []json.RawMessage {
	changed := false
	out := make([]json.RawMessage, len(parts))
	copy(out, parts)
	for i, raw := range parts {
		var part map[string]any
		if json.Unmarshal(raw, &part) != nil || part["type"] != "text" {
			continue
		}
		text, ok := part["text"].(string)
		if !ok {
			continue
		}
		compacted := compactRemovedDiffLines(text)
		if compacted == text {
			continue
		}
		part["text"] = compacted
		if encoded, err := json.Marshal(part); err == nil {
			out[i] = encoded
			changed = true
		}
	}
	if !changed {
		return parts
	}
	return out
}

// compactDiffResult applies compactRemovedDiffLines to text parts of a delta
// get_window_state MCP reply (never to full window trees).
func compactDiffResult(result json.RawMessage) json.RawMessage {
	var header struct {
		IsError    bool `json:"isError"`
		Structured struct {
			SinceStatus string `json:"since_status"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &header) != nil || header.IsError {
		return result
	}
	isDiff := header.Structured.SinceStatus == "diff"
	if !isDiff && !strings.Contains(string(result), "since_status=diff") {
		return result
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil || len(reply["content"]) == 0 {
		return result
	}
	var parts []json.RawMessage
	if json.Unmarshal(reply["content"], &parts) != nil {
		return result
	}
	compacted := compactDiffContent(parts)
	encodedParts, err := json.Marshal(compacted)
	if err != nil {
		return result
	}
	reply["content"] = encodedParts
	if encoded, err := json.Marshal(reply); err == nil {
		return encoded
	}
	return result
}

var nsImageSizePattern = regexp.MustCompile(`Size=\{[^}]+\}`)

// cleanAXTreeText strips verbose Objective-C NSImage description dumps (which
// span 10+ lines with volatile memory addresses per icon in wxWidgets/AppKit
// trees) down to concise `AXImage (Size={W, H})` or `AXImage`.
func cleanAXTreeText(text string) string {
	const marker = `AXImage = "<NSImage `
	if !strings.Contains(text, marker) {
		return text
	}
	var b strings.Builder
	b.Grow(len(text))
	i := 0
	for {
		rel := strings.Index(text[i:], marker)
		if rel < 0 {
			b.WriteString(text[i:])
			break
		}
		start := i + rel
		b.WriteString(text[i:start])
		// Scan from the opening quote of "<NSImage ..." to its closing quote.
		// AppKit descriptions can embed inner quotes around NSCGImageSnapshotRep
		// lines, so stop at the end of the AXImage quoted field (`>"` at end of
		// line or followed by whitespace/newline) or a closing quote before a
		// new AX bullet line.
		valStart := start + len(`AXImage = "`)
		end := scanNSImageDumpEnd(text, valStart)
		dump := text[valStart:end]
		if size := nsImageSizePattern.FindString(dump); size != "" {
			b.WriteString("AXImage (")
			b.WriteString(size)
			b.WriteByte(')')
		} else {
			b.WriteString("AXImage")
		}
		if end < len(text) && text[end] == '"' {
			end++
		}
		i = end
	}
	return b.String()
}

// scanNSImageDumpEnd returns the index of the closing quote ending an NSImage
// description dump starting at valStart (right after `AXImage = "`).
func scanNSImageDumpEnd(text string, valStart int) int {
	depth := 0
	for j := valStart; j < len(text); j++ {
		switch text[j] {
		case '\\':
			if j+1 < len(text) {
				j++
			}
		case '<':
			depth++
		case '>':
			if depth > 0 {
				depth--
			}
			if depth == 0 {
				// Look ahead for the closing quote right after the outer `>`.
				if j+1 < len(text) && text[j+1] == '"' {
					return j + 1
				}
			}
		case '\n':
			// Safety guard: if an unclosed dump ever runs into a new AX tree
			// node line (`- [N] ` or `  - AX...`), stop at the newline so we
			// never swallow subsequent controls.
			next := strings.TrimLeft(text[j+1:], " ")
			if strings.HasPrefix(next, "- [") || strings.HasPrefix(next, "- AX") {
				return j
			}
		}
	}
	return len(text)
}

type windowChromeButton struct {
	index int
	x     float64
	y     float64
}

type cuaElementRecord struct {
	ElementIndex int    `json:"element_index"`
	ParentIndex  *int   `json:"parent_index"`
	Role         string `json:"role"`
	Label        string `json:"label"`
	Frame        *struct {
		X float64 `json:"x"`
		Y float64 `json:"y"`
		W float64 `json:"w"`
		H float64 `json:"h"`
	} `json:"frame"`
}

type cuaWindowBounds struct {
	X      float64 `json:"x"`
	Y      float64 `json:"y"`
	Width  float64 `json:"width"`
	Height float64 `json:"height"`
}

// detectMacChromeButtons identifies untitled top-left macOS NSWindow traffic-light
// buttons (Close, Minimize, Zoom) from structured element geometry so agents do
// not mistake an untitled window close button for an unlabeled dialog action.
func detectMacChromeButtons(bounds *cuaWindowBounds, elements []cuaElementRecord) map[int]string {
	if bounds == nil || bounds.Width <= 0 || bounds.Height <= 0 || len(elements) == 0 {
		return nil
	}
	var candidates []windowChromeButton
	for _, el := range elements {
		if el.Role != "AXButton" || strings.TrimSpace(el.Label) != "" || el.Frame == nil {
			continue
		}
		if el.ParentIndex == nil || *el.ParentIndex != 0 {
			continue
		}
		w, h := el.Frame.W, el.Frame.H
		if w < 10 || w > 22 || h < 10 || h > 22 || math.Abs(w-h) > 3 {
			continue
		}
		dx := el.Frame.X - bounds.X
		dy := el.Frame.Y - bounds.Y
		if dx < 0 || dx > 110 || dy < -4 || dy > 36 {
			continue
		}
		candidates = append(candidates, windowChromeButton{index: el.ElementIndex, x: el.Frame.X, y: el.Frame.Y})
	}
	if len(candidates) == 0 {
		return nil
	}
	slices.SortFunc(candidates, func(a, b windowChromeButton) int {
		if a.x < b.x {
			return -1
		}
		if a.x > b.x {
			return 1
		}
		return a.index - b.index
	})
	// macOS NSWindow traffic lights start at the left titlebar edge (dx <= 30)
	// and sit on one horizontal row with ~20px spacing (14..26px).
	anchor := candidates[0]
	if anchor.x-bounds.X > 30 {
		return nil
	}
	cluster := []windowChromeButton{anchor}
	for _, cand := range candidates[1:] {
		if len(cluster) >= 3 {
			break
		}
		prev := cluster[len(cluster)-1]
		gap := cand.x - prev.x
		if math.Abs(cand.y-anchor.y) <= 3 && gap >= 14 && gap <= 26 {
			cluster = append(cluster, cand)
		}
	}
	labels := make(map[int]string, len(cluster))
	switch len(cluster) {
	case 1:
		labels[cluster[0].index] = "window close button (AXCloseButton)"
	case 2:
		labels[cluster[0].index] = "window close button (AXCloseButton)"
		labels[cluster[1].index] = "window minimize button (AXMinimizeButton)"
	case 3:
		labels[cluster[0].index] = "window close button (AXCloseButton)"
		labels[cluster[1].index] = "window minimize button (AXMinimizeButton)"
		labels[cluster[2].index] = "window zoom button (AXZoomButton)"
	}
	return labels
}

// annotateChromeButtonLines annotates untitled `[N] AXButton [actions=...]` lines
// using chrome button labels detected from structured element geometry.
func annotateChromeButtonLines(text string, labels map[int]string) string {
	if len(labels) == 0 {
		return text
	}
	lines := strings.Split(text, "\n")
	changed := false
	for i, line := range lines {
		trimmed := strings.TrimLeft(line, " ")
		prefix := line[:len(line)-len(trimmed)]
		marker := ""
		for _, m := range []string{"- ", "+ ", "~ "} {
			if strings.HasPrefix(trimmed, m) {
				marker = m
				trimmed = strings.TrimPrefix(trimmed, m)
				break
			}
		}
		if !strings.HasPrefix(trimmed, "[") {
			continue
		}
		idStr, rest, ok := strings.Cut(trimmed[1:], "] ")
		if !ok {
			continue
		}
		idx, err := strconv.Atoi(idStr)
		if err != nil {
			continue
		}
		chromeLabel, found := labels[idx]
		if !found {
			continue
		}
		// Only annotate untitled AXButton rows (`AXButton [actions=...]` or bare `AXButton`).
		if rest != "AXButton" && !strings.HasPrefix(rest, "AXButton [") {
			continue
		}
		if strings.Contains(rest, "window close button") || strings.Contains(rest, "window minimize button") || strings.Contains(rest, "window zoom button") {
			continue
		}
		rest = strings.Replace(rest, "AXButton", "AXButton ["+chromeLabel+"]", 1)
		lines[i] = prefix + marker + "[" + idStr + "] " + rest
		changed = true
	}
	if !changed {
		return text
	}
	return strings.Join(lines, "\n")
}

// cleanWindowStateContent cleans NSImage dumps and applies optional macOS window
// chrome annotations across text content parts.
func cleanWindowStateContent(parts []json.RawMessage, chromeLabels map[int]string) []json.RawMessage {
	changed := false
	out := make([]json.RawMessage, len(parts))
	copy(out, parts)
	for i, raw := range parts {
		var part map[string]any
		if json.Unmarshal(raw, &part) != nil || part["type"] != "text" {
			continue
		}
		text, ok := part["text"].(string)
		if !ok {
			continue
		}
		cleaned := cleanAXTreeText(text)
		if len(chromeLabels) > 0 {
			cleaned = annotateChromeButtonLines(cleaned, chromeLabels)
		}
		if cleaned == text {
			continue
		}
		part["text"] = cleaned
		if encoded, err := json.Marshal(part); err == nil {
			out[i] = encoded
			changed = true
		}
	}
	if !changed {
		return parts
	}
	return out
}

// cleanWindowStateResult strips verbose NSImage dumps and annotates macOS
// window chrome buttons on a get_window_state MCP result.
func cleanWindowStateResult(result json.RawMessage, annotateChrome bool) json.RawMessage {
	var parsed struct {
		IsError    bool `json:"isError"`
		Structured struct {
			WindowBounds *cuaWindowBounds   `json:"window_bounds"`
			Elements     []cuaElementRecord `json:"elements"`
		} `json:"structuredContent"`
	}
	if json.Unmarshal(result, &parsed) != nil || parsed.IsError {
		return result
	}
	var chromeLabels map[int]string
	if annotateChrome {
		chromeLabels = detectMacChromeButtons(parsed.Structured.WindowBounds, parsed.Structured.Elements)
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil || len(reply["content"]) == 0 {
		return result
	}
	var parts []json.RawMessage
	if json.Unmarshal(reply["content"], &parts) != nil {
		return result
	}
	cleanedParts := cleanWindowStateContent(parts, chromeLabels)
	contentChanged := false
	for i := range parts {
		if string(cleanedParts[i]) != string(parts[i]) {
			contentChanged = true
			break
		}
	}
	if !contentChanged {
		return result
	}
	if encodedParts, err := json.Marshal(cleanedParts); err == nil {
		reply["content"] = encodedParts
	}
	if encoded, err := json.Marshal(reply); err == nil {
		return encoded
	}
	return result
}
