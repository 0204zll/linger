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

type elementCenter struct {
	relX float64
	relY float64
}

type snapshotRead struct {
	window     string
	rows       map[string]string
	centers    map[string]elementCenter
	winX       float64
	winY       float64
	winW       float64
	winH       float64
	scaleX     float64
	scaleY     float64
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
	Snapshot             string             `json:"snapshot_id"`
	PID                  float64            `json:"pid"`
	Window               float64            `json:"window_id"`
	Tree                 string             `json:"tree_markdown"`
	Diff                 string             `json:"tree_diff"`
	Since                string             `json:"since"`
	Status               string             `json:"since_status"`
	WindowBounds         *cuaWindowBounds   `json:"window_bounds"`
	Elements             []cuaElementRecord `json:"elements"`
	ScreenshotScale      float64            `json:"screenshot_scale"`
	ScreenshotWidth      int                `json:"screenshot_width"`
	ScreenshotHeight     int                `json:"screenshot_height"`
	ScreenshotFrameValid *bool              `json:"screenshot_frame_valid"`
}

func computePixelScale(bounds *cuaWindowBounds, shotW, shotH int, fallbackScale float64) (float64, float64, bool) {
	if bounds != nil && bounds.Width > 0 && bounds.Height > 0 && shotW > 0 && shotH > 0 {
		sx := float64(shotW) / bounds.Width
		sy := float64(shotH) / bounds.Height
		if sx > 0 && sy > 0 && !math.IsNaN(sx) && !math.IsNaN(sy) && !math.IsInf(sx, 0) && !math.IsInf(sy, 0) {
			return sx, sy, true
		}
	}
	if fallbackScale > 0 && !math.IsNaN(fallbackScale) && !math.IsInf(fallbackScale, 0) {
		return fallbackScale, fallbackScale, true
	}
	return 0, 0, false
}

// record keeps the rows of read as its window's current snapshot.
func (s *snapshotRows) record(read windowRead) {
	if read.Snapshot == "" {
		return
	}
	window := fmt.Sprintf("%g:%g", read.PID, read.Window)
	rows := map[string]string{}
	var centers map[string]elementCenter
	var winX, winY, winW, winH float64
	effBounds := effectiveWindowBounds(read.WindowBounds, read.Elements)
	hasReadBounds := effBounds != nil && effBounds.Width > 0 && effBounds.Height > 0
	if hasReadBounds {
		winX = effBounds.X
		winY = effBounds.Y
		winW = effBounds.Width
		winH = effBounds.Height
	}
	var scaleX, scaleY float64
	var hasScale bool
	if read.ScreenshotFrameValid == nil || *read.ScreenshotFrameValid {
		scaleX, scaleY, hasScale = computePixelScale(effBounds, read.ScreenshotWidth, read.ScreenshotHeight, read.ScreenshotScale)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	text := read.Tree
	copyBaseGeometry := func(base snapshotRead) {
		resized := hasReadBounds && base.winW > 0 && base.winH > 0 &&
			(math.Abs(winW-base.winW) > 2 || math.Abs(winH-base.winH) > 2)
		if !resized && len(base.centers) > 0 {
			centers = maps.Clone(base.centers)
			if !hasReadBounds {
				winX = base.winX
				winY = base.winY
				winW = base.winW
				winH = base.winH
			}
		}
		if !hasScale && !resized && base.scaleX > 0 && base.scaleY > 0 {
			scaleX = base.scaleX
			scaleY = base.scaleY
			hasScale = true
		}
	}
	if read.Status == "no_change" && text == "" {
		baseID := read.Since
		if baseID == "" {
			baseID = s.current[window].id
		}
		if base, ok := s.reads[baseID]; ok && base.window == window {
			maps.Copy(rows, base.rows)
			copyBaseGeometry(base)
		}
	} else if read.Status == "diff" || read.Status == "reindexed" {
		text = read.Diff
		// Rows a diff does not list keep their index, unless Cua's
		// "reindexed:" line or since_status=reindexed says the indices shifted.
		if read.Status == "diff" && !strings.Contains(read.Diff, "reindexed:") {
			if base, ok := s.reads[read.Since]; ok && base.window == window {
				maps.Copy(rows, base.rows)
				copyBaseGeometry(base)
			}
		}
	}
	if hasReadBounds && len(read.Elements) > 0 {
		centers = make(map[string]elementCenter, len(read.Elements))
		winW = effBounds.Width
		winH = effBounds.Height
		for _, el := range read.Elements {
			if el.Frame == nil || el.Frame.W <= 0 || el.Frame.H <= 0 {
				continue
			}
			cx := (el.Frame.X - effBounds.X) + el.Frame.W/2
			cy := (el.Frame.Y - effBounds.Y) + el.Frame.H/2
			if cx > 0 && cx < winW && cy > 0 && cy < winH {
				centers[strconv.Itoa(el.ElementIndex)] = elementCenter{relX: cx, relY: cy}
			}
		}
	}
	isDiffRead := read.Status == "diff" || read.Status == "reindexed"
	for _, line := range strings.Split(text, "\n") {
		trimmed := strings.TrimLeft(line, " ")
		removed := strings.HasPrefix(trimmed, "- [") && isDiffRead
		changed := (strings.HasPrefix(trimmed, "~ [") || strings.HasPrefix(trimmed, "+ [")) && isDiffRead
		index, row, ok := snapshotRow(trimmed)
		if !ok {
			continue
		}
		if removed {
			delete(rows, index)
			delete(centers, index)
			continue
		}
		if changed {
			// A changed/added diff row has no updated geometry; drop any stale
			// cached center so coordinate fallbacks never target moved bounds.
			delete(centers, index)
		}
		rows[index] = row
	}
	if _, known := s.reads[read.Snapshot]; !known {
		s.order = append(s.order, read.Snapshot)
	}
	generation := s.generation.Load()
	s.reads[read.Snapshot] = snapshotRead{
		window:     window,
		rows:       rows,
		centers:    centers,
		winX:       winX,
		winY:       winY,
		winW:       winW,
		winH:       winH,
		scaleX:     scaleX,
		scaleY:     scaleY,
		generation: generation,
	}
	prevCurrent := s.current[window].id
	s.current[window] = windowSnapshot{id: read.Snapshot, generation: generation}
	for len(s.order) > snapshotRowsKept {
		// Evict the oldest non-current snapshot first, sparing prevCurrent when
		// another stale snapshot is available so a post-poll read of this window
		// can still remap tokens from its immediately prior snapshot.
		evictIdx := -1
		for i, id := range s.order {
			if id != prevCurrent && !s.isCurrentSnapshotLocked(id) {
				evictIdx = i
				break
			}
		}
		if evictIdx < 0 {
			evictIdx = 0
			for i, id := range s.order {
				if !s.isCurrentSnapshotLocked(id) {
					evictIdx = i
					break
				}
			}
		}
		delete(s.reads, s.order[evictIdx])
		s.order = slices.Delete(s.order, evictIdx, evictIdx+1)
	}
}

func (s *snapshotRows) isCurrentSnapshotLocked(id string) bool {
	for _, cur := range s.current {
		if cur.id == id {
			return true
		}
	}
	return false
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
	if cuaReadTools[name] || name == "clipboard_write" || name == "bring_to_front" {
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

// rowPressMeta returns the remembered row body and logical screen center (if known)
// for a valid token belonging to the specified window.
func (s *snapshotRows) rowPressMeta(pid, windowID any, token string) (body string, screenX, screenY float64, hasPoint bool, ok bool) {
	if s == nil {
		return "", 0, 0, false, false
	}
	snapshot, index, cut := strings.Cut(token, ":")
	if !cut {
		return "", 0, 0, false, false
	}
	wantWindow := fmt.Sprintf("%v:%v", pid, windowID)
	s.mu.Lock()
	defer s.mu.Unlock()
	read, found := s.reads[snapshot]
	if !found || read.window != wantWindow {
		return "", 0, 0, false, false
	}
	row, found := read.rows[index]
	if !found {
		return "", 0, 0, false, false
	}
	_, body, cut = strings.Cut(row, "] ")
	if !cut {
		return "", 0, 0, false, false
	}
	if center, okCenter := read.centers[index]; okCenter && read.winW > 0 && read.winH > 0 {
		screenX = read.winX + center.relX
		screenY = read.winY + center.relY
		hasPoint = true
	}
	return body, screenX, screenY, hasPoint, true
}

// elementCenter returns the validated window-relative center (in logical points),
// recorded window dimensions, and screenshot pixel scale for token, if available.
func (s *snapshotRows) elementCenter(token string) (relX, relY, winW, winH, scaleX, scaleY float64, ok bool) {
	if s == nil {
		return 0, 0, 0, 0, 0, 0, false
	}
	snapshot, index, cut := strings.Cut(token, ":")
	if !cut {
		return 0, 0, 0, 0, 0, 0, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	read, found := s.reads[snapshot]
	if !found {
		return 0, 0, 0, 0, 0, 0, false
	}
	center, hasCenter := read.centers[index]
	if !hasCenter {
		return 0, 0, 0, 0, 0, 0, false
	}
	return center.relX, center.relY, read.winW, read.winH, read.scaleX, read.scaleY, true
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

// invalidateAll clears all remembered snapshots and advances the shared
// desktop generation so pre-pause tokens are rejected and the next observation
// performs a fresh full read.
func (s *snapshotRows) invalidateAll() {
	if s == nil {
		return
	}
	if s.generation != nil {
		s.generation.Add(1)
	}
	s.mu.Lock()
	clear(s.current)
	clear(s.reads)
	s.order = nil
	s.mu.Unlock()
}

// windowBounds returns the latest recorded screen bounds for (pid, window).
func (s *snapshotRows) windowBounds(pid, window any) (winX, winY, winW, winH float64, ok bool) {
	if s == nil {
		return 0, 0, 0, 0, false
	}
	key := windowSnapshotKey(pid, window)
	if key == "" {
		return 0, 0, 0, 0, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cur, hasCur := s.current[key]
	if !hasCur || cur.id == "" {
		return 0, 0, 0, 0, false
	}
	read, hasRead := s.reads[cur.id]
	if !hasRead || read.winW <= 0 || read.winH <= 0 {
		return 0, 0, 0, 0, false
	}
	return read.winX, read.winY, read.winW, read.winH, true
}

// elementScreenCenter resolves a token to normalized window coordinates (0..1)
// and top-left screen coordinates for floating PiP ripple and auto-dodge.
func (s *snapshotRows) elementScreenCenter(token string) (nx, ny, sx, sy float64, ok bool) {
	if s == nil {
		return 0, 0, 0, 0, false
	}
	id, idx, found := strings.Cut(token, ":")
	if !found || id == "" || idx == "" {
		return 0, 0, 0, 0, false
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	read, known := s.reads[id]
	if !known || read.winW <= 0 || read.winH <= 0 {
		return 0, 0, 0, 0, false
	}
	center, hasCenter := read.centers[idx]
	if !hasCenter {
		return 0, 0, 0, 0, false
	}
	nx = math.Max(0, math.Min(1, center.relX/read.winW))
	ny = math.Max(0, math.Min(1, center.relY/read.winH))
	return nx, ny, read.winX + center.relX, read.winY + center.relY, true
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
	isDiff := header.Structured.SinceStatus == "diff" || header.Structured.SinceStatus == "reindexed"
	if !isDiff && !strings.Contains(string(result), "since_status=diff") && !strings.Contains(string(result), "since_status=reindexed") {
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
	ElementIndex int      `json:"element_index"`
	Depth        *int     `json:"depth"`
	ParentIndex  *int     `json:"parent_index"`
	Role         string   `json:"role"`
	Subrole      string   `json:"subrole"`
	Label        string   `json:"label"`
	Value        any      `json:"value"`
	Selected     *bool    `json:"selected"`
	Min          *float64 `json:"min"`
	Max          *float64 `json:"max"`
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

// effectiveWindowBounds returns bounds when valid, falling back to the root
// AXWindow element's frame on text-only reads where cua-driver omits
// structuredContent.window_bounds.
func effectiveWindowBounds(bounds *cuaWindowBounds, elements []cuaElementRecord) *cuaWindowBounds {
	if bounds != nil && bounds.Width > 0 && bounds.Height > 0 {
		return bounds
	}
	for _, el := range elements {
		if el.ElementIndex != 0 {
			continue
		}
		if !strings.HasPrefix(el.Role, "AXWindow") || el.Frame == nil || el.Frame.W <= 0 || el.Frame.H <= 0 {
			return nil
		}
		return &cuaWindowBounds{
			X:      el.Frame.X,
			Y:      el.Frame.Y,
			Width:  el.Frame.W,
			Height: el.Frame.H,
		}
	}
	return nil
}

// detectMacChromeButtons identifies untitled top-left macOS NSWindow traffic-light
// buttons (Close, Minimize, Zoom) from structured element geometry so agents do
// not mistake an untitled window close button for an unlabeled dialog action.
func detectMacChromeButtons(bounds *cuaWindowBounds, elements []cuaElementRecord) map[int]string {
	bounds = effectiveWindowBounds(bounds, elements)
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

type sliderMeta struct {
	value string
	min   *float64
	max   *float64
}

func formatElementScalarValue(raw any) string {
	switch v := raw.(type) {
	case string:
		return strings.TrimSpace(v)
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return ""
		}
		return strconv.FormatFloat(v, 'f', -1, 64)
	case int:
		return strconv.Itoa(v)
	case int64:
		return strconv.FormatInt(v, 10)
	case json.Number:
		return strings.TrimSpace(v.String())
	default:
		return ""
	}
}

func collectSliderAnnotations(elements []cuaElementRecord) map[int]sliderMeta {
	if len(elements) == 0 {
		return nil
	}
	var out map[int]sliderMeta
	for _, el := range elements {
		if el.Role != "AXSlider" {
			continue
		}
		val := formatElementScalarValue(el.Value)
		hasRange := el.Min != nil && el.Max != nil && !math.IsNaN(*el.Min) && !math.IsNaN(*el.Max) && !math.IsInf(*el.Min, 0) && !math.IsInf(*el.Max, 0)
		if val == "" && !hasRange {
			continue
		}
		if out == nil {
			out = map[int]sliderMeta{}
		}
		meta := sliderMeta{value: val}
		if hasRange {
			meta.min = el.Min
			meta.max = el.Max
		}
		out[el.ElementIndex] = meta
	}
	return out
}

// annotateSliderLines surfaces AXSlider current value and min..max range from
// structured elements on markdown rows where cua-driver omits them.
func annotateSliderLines(text string, sliders map[int]sliderMeta) string {
	if len(sliders) == 0 {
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
		meta, found := sliders[idx]
		if !found {
			continue
		}
		if rest != "AXSlider" && !strings.HasPrefix(rest, "AXSlider ") {
			continue
		}
		updated := rest
		if meta.value != "" && !strings.Contains(updated, " = ") {
			if updated == "AXSlider" {
				updated = "AXSlider = " + strconv.Quote(meta.value)
			} else if strings.HasPrefix(updated, "AXSlider [") || strings.HasPrefix(updated, "AXSlider (") {
				updated = "AXSlider = " + strconv.Quote(meta.value) + updated[len("AXSlider"):]
			} else if strings.HasPrefix(updated, `AXSlider "`) {
				if end := quotedPrefixEnd(updated[len("AXSlider "):]); end > 0 {
					pos := len("AXSlider ") + end
					updated = updated[:pos] + " = " + strconv.Quote(meta.value) + updated[pos:]
				}
			}
		}
		if meta.min != nil && meta.max != nil && !strings.Contains(updated, "range=") {
			rangeAttr := "range=" + strconv.FormatFloat(*meta.min, 'f', -1, 64) + ".." + strconv.FormatFloat(*meta.max, 'f', -1, 64)
			if strings.HasSuffix(updated, "]") {
				updated = updated[:len(updated)-1] + " " + rangeAttr + "]"
			} else {
				updated += " [" + rangeAttr + "]"
			}
		}
		if updated != rest {
			lines[i] = prefix + marker + "[" + idStr + "] " + updated
			changed = true
		}
	}
	if !changed {
		return text
	}
	return strings.Join(lines, "\n")
}

func collectToggleAnnotations(elements []cuaElementRecord) map[int]string {
	if len(elements) == 0 {
		return nil
	}
	var out map[int]string
	for _, el := range elements {
		var flag string
		switch el.Role {
		case "AXRadioButton":
			flag = "selected"
		case "AXCheckBox":
			flag = "checked"
		default:
			continue
		}
		isActive := (el.Selected != nil && *el.Selected) || formatElementScalarValue(el.Value) == "1"
		if !isActive {
			continue
		}
		if out == nil {
			out = map[int]string{}
		}
		out[el.ElementIndex] = flag
	}
	return out
}

func annotateToggleLines(text string, toggles map[int]string) string {
	if len(toggles) == 0 {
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
		flag, found := toggles[idx]
		if !found {
			continue
		}
		if !strings.HasPrefix(rest, "AXRadioButton") && !strings.HasPrefix(rest, "AXCheckBox") {
			continue
		}
		if slices.Contains(extractAllTrailingBracketTokens(rest), flag) {
			continue
		}
		updated := rest + " [" + flag + "]"
		lines[i] = prefix + marker + "[" + idStr + "] " + updated
		changed = true
	}
	if !changed {
		return text
	}
	return strings.Join(lines, "\n")
}

// cleanWindowStateContent cleans NSImage dumps and applies optional macOS window
// chrome, slider, and toggle metadata annotations across text content parts.
func cleanWindowStateContent(parts []json.RawMessage, chromeLabels map[int]string, sliders map[int]sliderMeta, toggles map[int]string) []json.RawMessage {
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
		if len(sliders) > 0 {
			cleaned = annotateSliderLines(cleaned, sliders)
		}
		if len(toggles) > 0 {
			cleaned = annotateToggleLines(cleaned, toggles)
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
// window chrome buttons, slider ranges, and active radio/checkbox state on a
// get_window_state MCP result.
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
	var sliders map[int]sliderMeta
	var toggles map[int]string
	if annotateChrome {
		chromeLabels = detectMacChromeButtons(parsed.Structured.WindowBounds, parsed.Structured.Elements)
		sliders = collectSliderAnnotations(parsed.Structured.Elements)
		toggles = collectToggleAnnotations(parsed.Structured.Elements)
	}
	var reply map[string]json.RawMessage
	if json.Unmarshal(result, &reply) != nil || len(reply["content"]) == 0 {
		return result
	}
	var parts []json.RawMessage
	if json.Unmarshal(reply["content"], &parts) != nil {
		return result
	}
	cleanedParts := cleanWindowStateContent(parts, chromeLabels, sliders, toggles)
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
