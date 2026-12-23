package localmodels

import (
	"bytes"
	"fmt"
	"io"
	"math"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const (
	staticMetricsLogTailBytes = 512 * 1024
	staticMetricsWindow       = 50
)

var (
	ansiEscapeRE = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)

	strataBootRE = regexp.MustCompile(`(?i)strata-poly:\s+(?:ready for requests|loaded in)`)
	llamaBootRE  = regexp.MustCompile(`(?i)srv\s+load_model:\s+initializing|server is listening`)

	// PolyStrata ENGINE_REQUEST lines, including optional `session N: `,
	// optional ` of M` on cancelled prompt reads, and float ms.
	strataEngineServeRE = regexp.MustCompile(
		`strata serve:\s+(?:session\s+\d+:\s+)?prompt\s+(\d+)\s+tokens\s*=\s*(\d+)\s+reused\s*\+\s*(\d+)(?:\s+of\s+\d+)?\s+read\s+in\s+([\d.]+)\s+ms\s*\(([\d.]+)\s+tok/s\),\s*(\d+)\s+generated\s+in\s+([\d.]+)\s+ms\s*\(([\d.]+)\s+tok/s\)`,
	)

	// PolyStrata frontend server.log lines (including --batch BDONE completions).
	strataServerBootRE    = regexp.MustCompile(`(?i)(?:strata-poly:\s+(?:ready for requests|loaded in)|uvicorn running on|starting strata|\[strata\]\s+starting the engine:|^\s*ready:\s+https?://)`)
	strataServerReadingRE = regexp.MustCompile(`\[strata\]\s+reading the prompt:\s+(?:[\d,]+\s+of\s+)?([\d,]+)\s+tokens`)
	strataServerDoneRE    = regexp.MustCompile(`\[strata\]\s+done:\s+([\d,]+)\s+tokens?\s+in\s+([\d.]+)\s*s\s*\(([^)]*)\)\s*\(([^)]*)\)`)
	strataServerTokSRE    = regexp.MustCompile(`^([\d.]+)\s+tok/s$`)

	llamaTaskPromptEvalRE = regexp.MustCompile(
		`task\s+(\d+)\s*\|\s*prompt eval time\s*=\s*([\d.]+)\s*ms\s*/\s*(\d+)\s*tokens\s*\([^,]+,\s*([\d.]+)\s*tokens per second\)`,
	)
	llamaTaskEvalRE = regexp.MustCompile(
		`task\s+(\d+)\s*\|\s*eval time\s*=\s*([\d.]+)\s*ms\s*/\s*(\d+)\s*tokens\s*\([^,]+,\s*([\d.]+)\s*tokens per second\)`,
	)
	llamaPromptEvalFallbackRE = regexp.MustCompile(
		`prompt eval time\s*=\s*([\d.]+)\s*ms\s*/\s*(\d+)\s*tokens\s*\([^,]+,\s*([\d.]+)\s*tokens per second\)`,
	)
	llamaEvalFallbackRE = regexp.MustCompile(
		`(?:^|[\s|])eval time\s*=\s*([\d.]+)\s*ms\s*/\s*(\d+)\s*tokens\s*\([^,]+,\s*([\d.]+)\s*tokens per second\)`,
	)
)

// StaticLogStats holds the filtered recent log rows returned by one model's
// log parser. Averages are computed once in Node Services from RecentRows.
type StaticLogStats struct {
	Source                     string
	FilteredStartupProbesCount uint64
	RecentRows                 []wire.LocalModelStaticMetricsLogRow
}

type parsedLogRow struct {
	hasPromptTokens bool
	promptTokens    uint64
	hasReusedTokens bool
	reusedTokens    uint64
	hasReadTokens   bool
	readTokens      uint64
	hasTtftMs       bool
	ttftMs          uint64
	hasPrefillTokS  bool
	prefillTokS     float64
	genTokens       uint64
	genTokS         float64
	// batchAdmission marks a PolyStrata --batch engine.log row where BGEN
	// rewrote GEN to 1; real decode finishes asynchronously in server.log.
	batchAdmission bool
}

type cachedRawLogEntry struct {
	mtimeUnixNano int64
	size          int64
	sessions      [][]parsedLogRow
}

var (
	staticLogCacheMu sync.Mutex
	staticLogCache   = map[string]cachedRawLogEntry{}
)

func readFileTailBounded(filePath string, maxBytes int64) (string, int64, int64, bool) {
	info, err := os.Lstat(filePath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return "", 0, 0, false
	}
	file, err := os.Open(filePath)
	if err != nil {
		return "", 0, 0, false
	}
	defer file.Close()

	size := info.Size()
	start := max(int64(0), size-maxBytes)
	if start > 0 {
		if _, err := file.Seek(start, io.SeekStart); err != nil {
			return "", 0, 0, false
		}
	}
	buf, err := io.ReadAll(io.LimitReader(file, maxBytes))
	if err != nil {
		return "", 0, 0, false
	}
	// Discard truncated leading fragment when seeking mid-file so a cut
	// `prompt eval time` line can never misparse as `eval time`.
	if start > 0 {
		nlIdx := bytes.IndexByte(buf, '\n')
		if nlIdx < 0 {
			return "", info.ModTime().UnixNano(), size, false
		}
		buf = buf[nlIdx+1:]
	}
	return string(buf), info.ModTime().UnixNano(), size, true
}

func readCachedRawSessions(
	parserKind string,
	filePath string,
	parseFn func(string) [][]parsedLogRow,
) [][]parsedLogRow {
	info, err := os.Lstat(filePath)
	if err != nil || !info.Mode().IsRegular() || info.Size() <= 0 {
		return nil
	}
	cacheKey := parserKind + "::" + filePath
	mtime := info.ModTime().UnixNano()
	size := info.Size()

	staticLogCacheMu.Lock()
	cached, ok := staticLogCache[cacheKey]
	staticLogCacheMu.Unlock()
	if ok && cached.mtimeUnixNano == mtime && cached.size == size {
		return cached.sessions
	}

	text, readMtime, readSize, readOK := readFileTailBounded(filePath, staticMetricsLogTailBytes)
	if !readOK {
		return nil
	}
	sessions := parseFn(text)

	staticLogCacheMu.Lock()
	if len(staticLogCache) > 128 {
		staticLogCache = map[string]cachedRawLogEntry{}
	}
	staticLogCache[cacheKey] = cachedRawLogEntry{
		mtimeUnixNano: readMtime,
		size:          readSize,
		sessions:      sessions,
	}
	staticLogCacheMu.Unlock()
	return sessions
}

func sanitizeLogLine(line string) string {
	cleaned := strings.TrimRight(line, "\r")
	if strings.ContainsRune(cleaned, '\x1b') {
		cleaned = ansiEscapeRE.ReplaceAllString(cleaned, "")
	}
	return cleaned
}

func parseCommaUint64(raw string) (uint64, error) {
	return strconv.ParseUint(strings.ReplaceAll(raw, ",", ""), 10, 64)
}

func round1(v float64) float64 {
	return math.Round(v*10) / 10
}

func isTinyStartupVerifyCandidate(r parsedLogRow) bool {
	return r.hasPromptTokens && r.promptTokens > 0 && r.promptTokens <= 160 && r.genTokens > 0 && r.genTokens <= 72
}

// isPostBootVerifyCandidate matches act_verify (thinking models up to 512
// generated tokens, vision 224x224 prompts up to 512 prompt tokens) immediately
// after an engine boot marker and strictly before the warm-cache pair finishes.
func isPostBootVerifyCandidate(r parsedLogRow) bool {
	return r.hasPromptTokens && r.promptTokens > 0 && r.promptTokens <= 512 && r.genTokens > 0 && r.genTokens <= 512
}

func isPrefillStartupProbe(r parsedLogRow) bool {
	return r.hasPromptTokens && r.promptTokens >= 256 && r.genTokens <= 1
}

// isConcurrencyProbeCandidate detects the 3 synthetic ~1000-token MaxTokens=32
// uncached prompts sent by concurrency_probe.go right after load/verify.
func isConcurrencyProbeCandidate(r parsedLogRow) bool {
	if !r.hasPromptTokens || r.promptTokens < 450 || r.promptTokens > 2200 || r.genTokens == 0 || r.genTokens > 32 {
		return false
	}
	return !r.hasReusedTokens || r.reusedTokens <= 64
}

func rowMatchesConfirmed(r parsedLogRow, confirmedKeys map[string]struct{}, keyFn func(parsedLogRow) string) bool {
	if len(confirmedKeys) == 0 || keyFn == nil {
		return false
	}
	if _, ok := confirmedKeys[keyFn(r)]; ok {
		return true
	}
	if r.hasPromptTokens {
		if _, ok := confirmedKeys[fmt.Sprintf("%d:%d", r.promptTokens, r.genTokens)]; ok {
			return true
		}
	}
	return false
}

func rowMatchesRecordedProbe(r parsedLogRow, probeKeys map[string]struct{}) bool {
	if len(probeKeys) == 0 || !r.hasPromptTokens {
		return false
	}
	_, ok := probeKeys[fmt.Sprintf("%d:%d", r.promptTokens, r.genTokens)]
	return ok
}

// filterStartupVerifySessions removes startup readiness, act_verify (including
// thinking/vision), warm-up, prefill, and concurrency_probe synthetic requests
// while strictly preserving any row whitelisted in confirmedKeys.
func filterStartupVerifySessions(
	sessions [][]parsedLogRow,
	confirmedKeys map[string]struct{},
	probeKeys map[string]struct{},
	keyFn func(parsedLogRow) string,
) ([]parsedLogRow, uint64) {
	realRows := make([]parsedLogRow, 0)
	var filteredCount uint64

	for sIdx, s := range sessions {
		if len(s) == 0 {
			continue
		}
		idx := 0
		for idx < len(s) && s[idx].genTokens == 0 {
			idx++
		}

		probeEnd := idx
		tinyCount := 0
		verifyCount := 0
		gen64Count := 0
		sawPrefillProbe := false
		sawWarmCachePair := false
		isAfterBootMarker := sIdx > 0

		for probeEnd < len(s) && probeEnd-idx < 8 {
			r := s[probeEnd]
			if rowMatchesConfirmed(r, confirmedKeys, keyFn) {
				break
			}
			if isPrefillStartupProbe(r) {
				sawPrefillProbe = true
				probeEnd++
				break
			}
			if isTinyStartupVerifyCandidate(r) {
				if probeEnd > idx &&
					r.genTokens == 64 &&
					s[probeEnd-1].genTokens == 64 &&
					(r.promptTokens == s[probeEnd-1].promptTokens || (r.hasReadTokens && r.readTokens <= 10)) {
					sawWarmCachePair = true
				}
				tinyCount++
				verifyCount++
				if r.genTokens == 64 {
					gen64Count++
				}
				probeEnd++
				continue
			}
			if isAfterBootMarker && !sawWarmCachePair && isPostBootVerifyCandidate(r) && verifyCount < 3 {
				verifyCount++
				probeEnd++
				continue
			}
			break
		}

		var isStartupVerifyBlock bool
		if isAfterBootMarker {
			isStartupVerifyBlock = (verifyCount >= 2 && (gen64Count >= 1 || sawPrefillProbe || sawWarmCachePair)) ||
				(verifyCount >= 1 && sawPrefillProbe)
		} else {
			isStartupVerifyBlock = (tinyCount >= 2 && sawWarmCachePair) || (tinyCount >= 2 && gen64Count >= 1 && sawPrefillProbe)
		}

		startRealIdx := 0
		if isStartupVerifyBlock {
			startRealIdx = probeEnd
		}

		if isAfterBootMarker || isStartupVerifyBlock {
			cpStart := startRealIdx
			cpEnd := cpStart
			for cpEnd < len(s) && cpEnd-cpStart < 3 {
				r := s[cpEnd]
				if rowMatchesConfirmed(r, confirmedKeys, keyFn) {
					break
				}
				if isConcurrencyProbeCandidate(r) || rowMatchesRecordedProbe(r, probeKeys) {
					cpEnd++
				} else {
					break
				}
			}
			if cpEnd-cpStart >= 2 || (cpEnd-cpStart == 1 && rowMatchesRecordedProbe(s[cpStart], probeKeys)) {
				startRealIdx = cpEnd
			}
		}

		for i, r := range s {
			if r.genTokens <= 1 || r.genTokS <= 0 || math.IsNaN(r.genTokS) || math.IsInf(r.genTokS, 0) {
				continue
			}
			if i < startRealIdx {
				filteredCount++
				continue
			}
			if !rowMatchesConfirmed(r, confirmedKeys, keyFn) && rowMatchesRecordedProbe(r, probeKeys) {
				filteredCount++
				continue
			}
			realRows = append(realRows, r)
		}
	}
	return realRows, filteredCount
}

func parseStrataEngineRawSessions(text string) [][]parsedLogRow {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	sessions := [][]parsedLogRow{{}}
	for _, rawLine := range strings.Split(text, "\n") {
		line := sanitizeLogLine(rawLine)
		if strataBootRE.MatchString(line) {
			if len(sessions[len(sessions)-1]) > 0 || len(sessions) == 1 {
				sessions = append(sessions, []parsedLogRow{})
			}
			continue
		}
		m := strataEngineServeRE.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		promptTok, pErr := strconv.ParseUint(m[1], 10, 64)
		reusedTok, rErr := strconv.ParseUint(m[2], 10, 64)
		readTok, rdErr := strconv.ParseUint(m[3], 10, 64)
		readMsFloat, rmErr := strconv.ParseFloat(m[4], 64)
		prefillTokS, pfErr := strconv.ParseFloat(m[5], 64)
		genTok, gErr := strconv.ParseUint(m[6], 10, 64)
		genTokS, gtErr := strconv.ParseFloat(m[8], 64)

		row := parsedLogRow{
			hasPromptTokens: pErr == nil,
			promptTokens:    promptTok,
			hasReusedTokens: rErr == nil,
			reusedTokens:    reusedTok,
			hasReadTokens:   rdErr == nil,
			readTokens:      readTok,
			hasTtftMs:       rmErr == nil && readMsFloat > 0 && !math.IsNaN(readMsFloat) && !math.IsInf(readMsFloat, 0),
			hasPrefillTokS:  pfErr == nil && prefillTokS > 0 && !math.IsNaN(prefillTokS) && !math.IsInf(prefillTokS, 0),
			prefillTokS:     prefillTokS,
		}
		if row.hasTtftMs {
			row.ttftMs = uint64(math.Round(readMsFloat))
		}
		if gErr == nil {
			row.genTokens = genTok
		}
		if gtErr == nil && !math.IsNaN(genTokS) && !math.IsInf(genTokS, 0) {
			row.genTokS = genTokS
		}
		if row.genTokens == 1 && row.hasPromptTokens && row.promptTokens > 0 {
			row.batchAdmission = true
		}
		sessions[len(sessions)-1] = append(sessions[len(sessions)-1], row)
	}
	return sessions
}

func parseStrataServerRawSessions(text string) [][]parsedLogRow {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	sessions := [][]parsedLogRow{{}}
	var lastPromptTokens uint64
	hasPrompt := false
	promptAmbiguous := false

	resetPrompt := func() {
		lastPromptTokens = 0
		hasPrompt = false
		promptAmbiguous = false
	}

	for _, rawLine := range strings.Split(text, "\n") {
		line := sanitizeLogLine(rawLine)
		if strataServerBootRE.MatchString(line) {
			if len(sessions[len(sessions)-1]) > 0 || len(sessions) == 1 {
				sessions = append(sessions, []parsedLogRow{})
			}
			resetPrompt()
			continue
		}
		if rm := strataServerReadingRE.FindStringSubmatch(line); rm != nil {
			if pt, err := parseCommaUint64(rm[1]); err == nil && pt > 0 {
				if promptAmbiguous {
					continue
				}
				if hasPrompt && pt != lastPromptTokens {
					// Interleaved prompt-reading lines from concurrent requests:
					// mark prompt count ambiguous rather than misattributing B to A.
					promptAmbiguous = true
					hasPrompt = false
					lastPromptTokens = 0
				} else {
					lastPromptTokens = pt
					hasPrompt = true
				}
			}
			continue
		}
		dm := strataServerDoneRE.FindStringSubmatch(line)
		if dm == nil {
			continue
		}
		if strings.Contains(strings.ToLower(dm[4]), "cancel=true") {
			resetPrompt()
			continue
		}
		genTok, gErr := parseCommaUint64(dm[1])
		if gErr != nil || genTok == 0 {
			resetPrompt()
			continue
		}
		var tokS float64
		if sm := strataServerTokSRE.FindStringSubmatch(strings.TrimSpace(dm[3])); sm != nil {
			if parsed, tErr := strconv.ParseFloat(sm[1], 64); tErr == nil && parsed > 0 && !math.IsNaN(parsed) && !math.IsInf(parsed, 0) {
				tokS = round1(parsed)
			}
		}
		// Keep genTok == 1 completions (even if Strata prints `(no speed)`) so
		// non-startup `max_tokens: 1` requests pair and consume their engine.log
		// `1 generated` admission instead of stranding an orphan admission and
		// disabling Stage 3 promptless pairing for the rest of the bracket.
		// filterStartupVerifySessions still drops all genTokens <= 1 rows.
		if genTok >= 2 && tokS <= 0 {
			resetPrompt()
			continue
		}
		row := parsedLogRow{
			hasPromptTokens: hasPrompt && !promptAmbiguous,
			promptTokens:    lastPromptTokens,
			genTokens:       genTok,
			genTokS:         tokS,
		}
		sessions[len(sessions)-1] = append(sessions[len(sessions)-1], row)
		resetPrompt()
	}
	return sessions
}

// mergeStrataBatchedSessions reconciles PolyStrata engine.log sessions with
// server.log `[strata] done:` completions so --batch (BGEN -> GEN 1 + async
// BDONE) requests retain engine.log prompt/prefill timings and real decode
// throughput without double-counting non-batched rows or appending stale
// server.log history when engine.log has rotated.
func mergeStrataBatchedSessions(engineSessions, serverDoneSessions [][]parsedLogRow) ([][]parsedLogRow, string) {
	hasEngine := false
	for _, s := range engineSessions {
		if len(s) > 0 {
			hasEngine = true
			break
		}
	}
	hasServer := false
	for _, s := range serverDoneSessions {
		if len(s) > 0 {
			hasServer = true
			break
		}
	}
	if !hasEngine {
		if !hasServer {
			return nil, "none"
		}
		return serverDoneSessions, "server.log"
	}
	if !hasServer {
		return engineSessions, "engine.log"
	}

	merged := make([][]parsedLogRow, len(engineSessions))
	for sIdx, sess := range engineSessions {
		outSess := make([]parsedLogRow, len(sess))
		copy(outSess, sess)
		merged[sIdx] = outSess
	}

	// Reconcile each non-empty engine session against its matching server
	// session (aligned from the tail so a rotated engine.log pairs with the
	// most recent server.log boot sessions). Never append unmatched server.log
	// rows onto engine.log.
	nonEmptyEngine := make([]int, 0, len(merged))
	for i, s := range merged {
		if len(s) > 0 {
			nonEmptyEngine = append(nonEmptyEngine, i)
		}
	}
	nonEmptyServer := make([]int, 0, len(serverDoneSessions))
	for i, s := range serverDoneSessions {
		if len(s) > 0 {
			nonEmptyServer = append(nonEmptyServer, i)
		}
	}

	pairCount := min(len(nonEmptyEngine), len(nonEmptyServer))
	for offset := 1; offset <= pairCount; offset++ {
		eIdx := nonEmptyEngine[len(nonEmptyEngine)-offset]
		sIdx := nonEmptyServer[len(nonEmptyServer)-offset]
		reconcileStrataSession(merged[eIdx], serverDoneSessions[sIdx], eIdx > 0)
	}
	return merged, "engine.log"
}

// startupPrefillProbeIndices marks any uncached startup prefill probe row
// (256 <= prompt <= 4096, reused == 0, gen <= 1) sitting inside a boot
// session's leading startup verify prefix so Pass 2 never binds a promptless
// user completion onto it. Stage 1 (exact promptTokens match) still overrides
// this if server.log explicitly logged the prompt and completion.
func startupPrefillProbeIndices(s []parsedLogRow, isAfterBootMarker bool) map[int]bool {
	idx := 0
	for idx < len(s) && s[idx].genTokens == 0 {
		idx++
	}
	probes := map[int]bool{}
	verifyCount := 0
	sawWarmCachePair := false
	for probeEnd := idx; probeEnd < len(s) && probeEnd-idx < 8; probeEnd++ {
		r := s[probeEnd]
		if isPrefillStartupProbe(r) {
			if verifyCount >= 1 && r.promptTokens <= 4096 && (!r.hasReusedTokens || r.reusedTokens == 0) {
				probes[probeEnd] = true
			}
			break
		}
		if isTinyStartupVerifyCandidate(r) {
			if probeEnd > idx &&
				r.genTokens == 64 &&
				s[probeEnd-1].genTokens == 64 &&
				(r.promptTokens == s[probeEnd-1].promptTokens || (r.hasReadTokens && r.readTokens <= 10)) {
				sawWarmCachePair = true
			}
			verifyCount++
			continue
		}
		if isAfterBootMarker && !sawWarmCachePair && isPostBootVerifyCandidate(r) && verifyCount < 3 {
			verifyCount++
			continue
		}
		break
	}
	return probes
}

func reconcileStrataSession(engineRows []parsedLogRow, serverDone []parsedLogRow, isAfterBootMarker bool) {
	if len(engineRows) == 0 || len(serverDone) == 0 {
		return
	}
	startupProbes := startupPrefillProbeIndices(engineRows, isAfterBootMarker)
	consumedDone := make([]bool, len(serverDone))
	admissionMatched := make([]bool, len(engineRows))
	matchedDoneIdx := make([]int, len(engineRows))
	for i := range matchedDoneIdx {
		matchedDoneIdx[i] = -1
	}

	// Stage 1: Exact promptTokens anchors (newest-to-oldest) across both
	// non-batched engine rows (genTokens >= 2, requiring promptTokens + genTokens)
	// and batchAdmission rows (requiring promptTokens). Rejecting prompt
	// mismatches here ensures an early startup verify (e.g. prompt=37, gen=64)
	// can never consume a later batched user turn (prompt=20199, gen=64).
	for rIdx := len(engineRows) - 1; rIdx >= 0; rIdx-- {
		r := engineRows[rIdx]
		if !r.hasPromptTokens || r.promptTokens == 0 {
			continue
		}
		if r.genTokens >= 2 {
			for dIdx := len(serverDone) - 1; dIdx >= 0; dIdx-- {
				d := serverDone[dIdx]
				if consumedDone[dIdx] || !d.hasPromptTokens || d.promptTokens != r.promptTokens || d.genTokens != r.genTokens {
					continue
				}
				consumedDone[dIdx] = true
				matchedDoneIdx[rIdx] = dIdx
				break
			}
			continue
		}
		if !r.batchAdmission {
			continue
		}
		for dIdx := len(serverDone) - 1; dIdx >= 0; dIdx-- {
			d := serverDone[dIdx]
			if consumedDone[dIdx] || !d.hasPromptTokens || d.promptTokens != r.promptTokens {
				continue
			}
			consumedDone[dIdx] = true
			admissionMatched[rIdx] = true
			matchedDoneIdx[rIdx] = dIdx
			combined := r
			combined.batchAdmission = false
			combined.genTokens = d.genTokens
			combined.genTokS = d.genTokS
			engineRows[rIdx] = combined
			break
		}
	}

	// Stage 2: Monotonic forward deduplication for remaining unmatched
	// non-batched engine rows (genTokens >= 2) against prompt-compatible
	// serverDone entries, bounded by surrounding exact anchors so an earlier
	// non-batched row can never jump over a later matched batchAdmission.
	doneCursor := 0
	for rIdx := 0; rIdx < len(engineRows); rIdx++ {
		r := engineRows[rIdx]
		if r.genTokens < 2 || matchedDoneIdx[rIdx] >= 0 {
			continue
		}
		prevAnchor := -1
		for j := rIdx - 1; j >= 0; j-- {
			if matchedDoneIdx[j] >= 0 {
				prevAnchor = matchedDoneIdx[j]
				break
			}
		}
		nextAnchor := len(serverDone)
		for j := rIdx + 1; j < len(engineRows); j++ {
			if matchedDoneIdx[j] >= 0 {
				nextAnchor = matchedDoneIdx[j]
				break
			}
		}
		startIdx := max(doneCursor, prevAnchor+1)
		for dIdx := startIdx; dIdx < nextAnchor; dIdx++ {
			d := serverDone[dIdx]
			if consumedDone[dIdx] || d.genTokens != r.genTokens {
				continue
			}
			if d.hasPromptTokens && r.hasPromptTokens && d.promptTokens != r.promptTokens {
				continue
			}
			consumedDone[dIdx] = true
			matchedDoneIdx[rIdx] = dIdx
			doneCursor = dIdx + 1
			break
		}
	}

	// Stage 3: Promptless completion fallback pairing within each bracket
	// separated by matched anchors. Leading startup prefill probes pair and
	// consume a matching prefix `done: 1 token` completion (if present) so
	// that entry cannot mask a later unmatched admission (such as a cold-room
	// `prefill_only` warm-up). Inside each bracket, only execute when
	// unmatchedAdmissions <= unmatchedPromptlessDone so an extra genTokens == 1
	// row without a `done:` can never be falsely bound onto an earlier cached
	// user turn's completion.
	type anchorPair struct {
		rIdx int
		dIdx int
	}
	anchors := []anchorPair{{rIdx: -1, dIdx: -1}}
	for rIdx, dIdx := range matchedDoneIdx {
		if dIdx >= 0 && dIdx > anchors[len(anchors)-1].dIdx {
			anchors = append(anchors, anchorPair{rIdx: rIdx, dIdx: dIdx})
		}
	}
	anchors = append(anchors, anchorPair{rIdx: len(engineRows), dIdx: len(serverDone)})

	for b := 0; b+1 < len(anchors); b++ {
		rStart, rEnd := anchors[b].rIdx+1, anchors[b+1].rIdx
		dStart, dEnd := anchors[b].dIdx+1, anchors[b+1].dIdx
		if rStart >= rEnd || dStart >= dEnd {
			continue
		}
		unmatchedPromptlessDone := make([]int, 0, dEnd-dStart)
		for dIdx := dStart; dIdx < dEnd; dIdx++ {
			if !consumedDone[dIdx] && !serverDone[dIdx].hasPromptTokens {
				unmatchedPromptlessDone = append(unmatchedPromptlessDone, dIdx)
			}
		}
		if len(unmatchedPromptlessDone) == 0 {
			continue
		}
		unmatchedAdmissions := make([]int, 0, rEnd-rStart)
		seenNonStartupAdmission := false
		for rIdx := rStart; rIdx < rEnd; rIdx++ {
			r := engineRows[rIdx]
			if !r.batchAdmission || admissionMatched[rIdx] {
				continue
			}
			if startupProbes[rIdx] {
				if !seenNonStartupAdmission &&
					len(unmatchedPromptlessDone) > 0 &&
					serverDone[unmatchedPromptlessDone[0]].genTokens == 1 {
					dIdx := unmatchedPromptlessDone[0]
					unmatchedPromptlessDone = unmatchedPromptlessDone[1:]
					consumedDone[dIdx] = true
					admissionMatched[rIdx] = true
				}
				continue
			}
			seenNonStartupAdmission = true
			unmatchedAdmissions = append(unmatchedAdmissions, rIdx)
		}
		if len(unmatchedAdmissions) == 0 || len(unmatchedPromptlessDone) == 0 || len(unmatchedAdmissions) > len(unmatchedPromptlessDone) {
			continue
		}
		baseOffset := len(unmatchedPromptlessDone) - len(unmatchedAdmissions)
		for k, rIdx := range unmatchedAdmissions {
			d := serverDone[unmatchedPromptlessDone[baseOffset+k]]
			combined := engineRows[rIdx]
			combined.batchAdmission = false
			combined.genTokens = d.genTokens
			combined.genTokS = d.genTokS
			engineRows[rIdx] = combined
		}
	}
}

func buildStrataStatsFromSessions(
	engineSessions [][]parsedLogRow,
	serverDoneSessions [][]parsedLogRow,
	windowSize int,
	confirmedKeys map[string]struct{},
	probeKeys map[string]struct{},
) *StaticLogStats {
	if windowSize <= 0 {
		windowSize = staticMetricsWindow
	}
	sessions, source := mergeStrataBatchedSessions(engineSessions, serverDoneSessions)
	if len(sessions) == 0 {
		return nil
	}
	rows, filteredCount := filterStartupVerifySessions(sessions, confirmedKeys, probeKeys, func(r parsedLogRow) string {
		return fmt.Sprintf("%d:%d:%d", r.promptTokens, r.readTokens, r.genTokens)
	})
	if len(rows) == 0 {
		return nil
	}
	return buildStaticLogStats(source, rows, windowSize, filteredCount)
}

// ParseStrataEngineLog parses PolyStrata engine.log serve timing lines,
// filtering startup verification probes.
func ParseStrataEngineLog(text string, windowSize int, confirmedKeys map[string]struct{}) *StaticLogStats {
	return ParseStrataLogs(text, "", windowSize, confirmedKeys, nil)
}

// ParseStrataLogs parses PolyStrata engine.log and optional server.log
// (`[strata] done:` batched completions), filtering startup/concurrency probes.
func ParseStrataLogs(
	engineText string,
	serverText string,
	windowSize int,
	confirmedKeys map[string]struct{},
	probeKeys map[string]struct{},
) *StaticLogStats {
	engineSessions := parseStrataEngineRawSessions(engineText)
	serverSessions := parseStrataServerRawSessions(serverText)
	if len(engineSessions) == 0 && len(serverSessions) == 0 {
		return nil
	}
	return buildStrataStatsFromSessions(engineSessions, serverSessions, windowSize, confirmedKeys, probeKeys)
}

func parseLlamaServerRawSessions(text string) [][]parsedLogRow {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	type promptEntry struct {
		ms     float64
		tokens uint64
		tokS   float64
	}
	promptByTask := map[string]promptEntry{}
	var lastPrompt *promptEntry
	sessions := [][]parsedLogRow{{}}

	for _, rawLine := range strings.Split(text, "\n") {
		line := sanitizeLogLine(rawLine)
		if llamaBootRE.MatchString(line) {
			if len(sessions[len(sessions)-1]) > 0 || len(sessions) == 1 {
				sessions = append(sessions, []parsedLogRow{})
			}
			clear(promptByTask)
			lastPrompt = nil
			continue
		}
		if pmTask := llamaTaskPromptEvalRE.FindStringSubmatch(line); pmTask != nil {
			ms, msErr := strconv.ParseFloat(pmTask[2], 64)
			toks, tErr := strconv.ParseUint(pmTask[3], 10, 64)
			tokS, sErr := strconv.ParseFloat(pmTask[4], 64)
			if msErr == nil && tErr == nil && sErr == nil {
				promptByTask[pmTask[1]] = promptEntry{ms: ms, tokens: toks, tokS: tokS}
			}
			continue
		}
		if pm := llamaPromptEvalFallbackRE.FindStringSubmatch(line); pm != nil {
			ms, msErr := strconv.ParseFloat(pm[1], 64)
			toks, tErr := strconv.ParseUint(pm[2], 10, 64)
			tokS, sErr := strconv.ParseFloat(pm[3], 64)
			if msErr == nil && tErr == nil && sErr == nil {
				lastPrompt = &promptEntry{ms: ms, tokens: toks, tokS: tokS}
			}
			continue
		}

		emTask := llamaTaskEvalRE.FindStringSubmatch(line)
		var em []string
		if emTask == nil && !strings.Contains(strings.ToLower(line), "prompt eval time") {
			em = llamaEvalFallbackRE.FindStringSubmatch(line)
		}
		if emTask == nil && em == nil {
			continue
		}
		var taskID, evalTokStr, evalTokSStr string
		if emTask != nil {
			taskID, evalTokStr, evalTokSStr = emTask[1], emTask[3], emTask[4]
		} else {
			evalTokStr, evalTokSStr = em[2], em[3]
		}
		evalTok, tErr := strconv.ParseUint(evalTokStr, 10, 64)
		evalTokS, sErr := strconv.ParseFloat(evalTokSStr, 64)

		// When taskID is present, never fall back to lastPrompt (avoid cross-slot
		// corruption under concurrent requests), and delete matched prompt once used.
		var p *promptEntry
		if taskID != "" {
			if found, ok := promptByTask[taskID]; ok {
				copied := found
				p = &copied
				delete(promptByTask, taskID)
			}
		} else if lastPrompt != nil {
			copied := *lastPrompt
			p = &copied
			lastPrompt = nil
		}

		row := parsedLogRow{}
		if p != nil {
			row.hasPromptTokens = true
			row.promptTokens = p.tokens
			row.hasReadTokens = true
			row.readTokens = p.tokens
			if p.ms > 0 && !math.IsNaN(p.ms) && !math.IsInf(p.ms, 0) {
				row.hasTtftMs = true
				row.ttftMs = uint64(math.Round(p.ms))
			}
			if p.tokS > 0 && !math.IsNaN(p.tokS) && !math.IsInf(p.tokS, 0) && p.tokens >= 2 {
				row.hasPrefillTokS = true
				row.prefillTokS = round1(p.tokS)
			}
		}
		if tErr == nil {
			row.genTokens = evalTok
		}
		if sErr == nil && evalTokS > 0 && !math.IsNaN(evalTokS) && !math.IsInf(evalTokS, 0) {
			row.genTokS = round1(evalTokS)
		}
		sessions[len(sessions)-1] = append(sessions[len(sessions)-1], row)
	}
	return sessions
}

func buildLlamaStatsFromSessions(
	sessions [][]parsedLogRow,
	windowSize int,
	confirmedKeys map[string]struct{},
	probeKeys map[string]struct{},
) *StaticLogStats {
	if windowSize <= 0 {
		windowSize = staticMetricsWindow
	}
	rows, filteredCount := filterStartupVerifySessions(sessions, confirmedKeys, probeKeys, func(r parsedLogRow) string {
		return fmt.Sprintf("%d:%d", r.promptTokens, r.genTokens)
	})
	if len(rows) == 0 {
		return nil
	}
	return buildStaticLogStats("server.log", rows, windowSize, filteredCount)
}

// ParseLlamaServerLog parses llama.cpp server.log prompt/eval timing lines,
// filtering startup verification probes.
func ParseLlamaServerLog(text string, windowSize int, confirmedKeys map[string]struct{}) *StaticLogStats {
	sessions := parseLlamaServerRawSessions(text)
	if len(sessions) == 0 {
		return nil
	}
	return buildLlamaStatsFromSessions(sessions, windowSize, confirmedKeys, nil)
}

func buildStaticLogStats(
	source string,
	rows []parsedLogRow,
	windowSize int,
	filteredCount uint64,
) *StaticLogStats {
	if windowSize <= 0 || windowSize > staticMetricsWindow {
		windowSize = staticMetricsWindow
	}
	recent := rows
	if len(recent) > windowSize {
		recent = recent[len(recent)-windowSize:]
	}
	wireRows := make([]wire.LocalModelStaticMetricsLogRow, 0, len(recent))
	for _, r := range recent {
		wr := wire.LocalModelStaticMetricsLogRow{
			ReadTokens:   r.readTokens,
			GenTokens:    r.genTokens,
			GenTokPerSec: round1(r.genTokS),
		}
		if r.hasPromptTokens {
			pt := r.promptTokens
			wr.PromptTokens = &pt
		}
		if r.hasTtftMs && r.ttftMs > 0 {
			tm := r.ttftMs
			wr.TtftMs = &tm
		}
		if r.hasPrefillTokS {
			pf := round1(r.prefillTokS)
			wr.PrefillTokPerSec = &pf
		}
		wireRows = append(wireRows, wr)
	}
	return &StaticLogStats{
		Source:                     source,
		FilteredStartupProbesCount: filteredCount,
		RecentRows:                 wireRows,
	}
}
