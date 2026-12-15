package localmodels

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

const polyStrataEffortProbeTimeout = 2 * time.Second

var defaultPolyStrataEffortProbeClient = &http.Client{
	Transport:     &http.Transport{Proxy: nil, DisableKeepAlives: true},
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
}

// PolyStrataReasoningEffortMeta describes the reasoning_effort placement and
// capabilities reported by a loaded PolyStrata server on GET /v1/status or
// GET /props.
type PolyStrataReasoningEffortMeta struct {
	EffortPosition   string
	DefaultEffort    string
	SupportedEfforts []string
}

func loopbackProbeClient(client *http.Client) *http.Client {
	if client == nil {
		return defaultPolyStrataEffortProbeClient
	}
	cloned := *client
	cloned.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	if cloned.Transport == nil {
		cloned.Transport = defaultPolyStrataEffortProbeClient.Transport
	} else if tr, ok := cloned.Transport.(*http.Transport); ok {
		trCopy := tr.Clone()
		trCopy.Proxy = nil
		cloned.Transport = trCopy
	}
	return &cloned
}

// ProbePolyStrataReasoningEffort queries a loopback PolyStrata server's
// GET /v1/status endpoint and falls back to GET /props when /v1/status omits
// reasoning_effort metadata. Older servers without the metadata or unreachable
// endpoints return an empty struct so callers fall back conservatively to a
// single default-effort warm-up.
func ProbePolyStrataReasoningEffort(ctx context.Context, client *http.Client, baseURL, apiKey string) PolyStrataReasoningEffortMeta {
	loopbackBase, ok := parseLoopbackBaseURL(baseURL)
	if !ok {
		return PolyStrataReasoningEffortMeta{}
	}
	root := strings.TrimSuffix(strings.TrimRight(loopbackBase, "/"), "/v1")
	safeClient := loopbackProbeClient(client)
	probeCtx, cancel := context.WithTimeout(ctx, polyStrataEffortProbeTimeout)
	defer cancel()

	statusDoc, err := readLoopbackJSON(probeCtx, safeClient, root+"/v1/status", apiKey)
	if meta := parsePolyStrataReasoningEffortMeta(statusDoc); meta.EffortPosition != "" {
		return meta
	}
	var opErr *net.OpError
	if probeCtx.Err() != nil || isConnectionRefused(err) || (errors.As(err, &opErr) && opErr.Op == "dial") {
		return PolyStrataReasoningEffortMeta{}
	}
	propsDoc, _ := readLoopbackJSON(probeCtx, safeClient, root+"/props", apiKey)
	return parsePolyStrataReasoningEffortMeta(propsDoc)
}

func readLoopbackJSON(ctx context.Context, client *http.Client, targetURL, apiKey string) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	if apiKey != "" {
		req.Header.Set("Authorization", "Bearer "+apiKey)
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, nil
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxProbeResponseBytes+1))
	if err != nil || len(raw) > maxProbeResponseBytes {
		return nil, err
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	return doc, nil
}

func parsePolyStrataReasoningEffortMeta(doc map[string]any) PolyStrataReasoningEffortMeta {
	if len(doc) == 0 {
		return PolyStrataReasoningEffortMeta{}
	}
	var meta PolyStrataReasoningEffortMeta
	if block, ok := doc["reasoning_effort"].(map[string]any); ok {
		if pos, ok := block["effort_position"].(string); ok {
			meta.EffortPosition = normalizeEffortPosition(pos)
		}
		if def, ok := block["default_effort"].(string); ok {
			meta.DefaultEffort = CanonicalReasoningEffort(def)
		}
		if rawList, ok := block["supported_efforts"].([]any); ok {
			efforts := make([]string, 0, len(rawList))
			for _, item := range rawList {
				if value, ok := item.(string); ok {
					efforts = append(efforts, value)
				}
			}
			meta.SupportedEfforts = normalizedLocalEfforts(efforts)
		}
	}
	if meta.EffortPosition == "" {
		if pos, ok := doc["effort_position"].(string); ok {
			meta.EffortPosition = normalizeEffortPosition(pos)
		}
	}
	return meta
}

func normalizeEffortPosition(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "start":
		return "start"
	case "end":
		return "end"
	default:
		return ""
	}
}

// CanonicalReasoningEffort normalizes a reasoning effort name to lowercase and
// maps the legacy "off" alias to "none".
func CanonicalReasoningEffort(raw string) string {
	normalized := strings.ToLower(strings.TrimSpace(raw))
	if normalized == "off" {
		return "none"
	}
	return normalized
}

// PrefixWarmupTarget identifies a loaded local model eligible for post-load
// static system-prompt prefix warm-up and KV pinning.
type PrefixWarmupTarget struct {
	ModelID         string
	PiModel         string
	Engine          string
	EngineLabel     string
	Pool            string
	ContextTokens   uint64
	EndpointBaseURL string
	EndpointAPIKey  string
	Efforts         []string
	DefaultEffort   string
	WaitIdle        func(ctx context.Context) error
	// BeginIdleStep waits (until waitCtx expires) until the model has no active
	// user leases and atomically registers a preemption handle derived from
	// stepParentCtx that is cancelled immediately if AcquireUse takes a lease
	// while the low-priority step is running.
	BeginIdleStep func(stepParentCtx, waitCtx context.Context) (stepCtx context.Context, preempted func() bool, release func(), err error)
}

type idleWarmupHandle struct {
	preempted atomic.Bool
	cancel    context.CancelFunc
}

type prefixWarmupAuthSource struct {
	toolStateDir   string
	specBaseURL    string
	specAPIKeyFile string
}

type prefixWarmupFingerprint struct {
	ModelID         string
	PiModel         string
	Engine          string
	EngineLabel     string
	Pool            string
	ContextTokens   uint64
	EndpointBaseURL string
	EffortsKey      string
	DefaultEffort   string
	ToolVersion     string
}

type activePrefixWarmup struct {
	fp     prefixWarmupFingerprint
	cancel context.CancelFunc
}

func isPolyStrataEngine(engine string) bool {
	return engine == "polystrata" || engine == "strata"
}

func prefixWarmupFingerprintFor(toolVersion string, target PrefixWarmupTarget) prefixWarmupFingerprint {
	return prefixWarmupFingerprint{
		ModelID:         target.ModelID,
		PiModel:         target.PiModel,
		Engine:          target.Engine,
		EngineLabel:     target.EngineLabel,
		Pool:            target.Pool,
		ContextTokens:   target.ContextTokens,
		EndpointBaseURL: target.EndpointBaseURL,
		EffortsKey:      strings.Join(normalizedLocalEfforts(target.Efforts), ","),
		DefaultEffort:   CanonicalReasoningEffort(target.DefaultEffort),
		ToolVersion:     toolVersion,
	}
}

func sameEndpointRoot(a, b string) bool {
	ra := strings.TrimSuffix(normalizeEndpointURL(a), "/v1")
	rb := strings.TrimSuffix(normalizeEndpointURL(b), "/v1")
	return ra != "" && ra == rb
}

func (l *Library) broadcastLeaseIdleLocked() {
	if l.leaseChanged != nil {
		close(l.leaseChanged)
	}
	l.leaseChanged = make(chan struct{})
}

func (l *Library) takeIdlePreemptLocked(modelID string) []context.CancelFunc {
	handles := l.idlePreempt[modelID]
	if len(handles) == 0 {
		return nil
	}
	delete(l.idlePreempt, modelID)
	cancels := make([]context.CancelFunc, 0, len(handles))
	for _, h := range handles {
		h.preempted.Store(true)
		cancels = append(cancels, h.cancel)
	}
	return cancels
}

func (l *Library) waitForModelIdle(ctx context.Context, modelID string) error {
	for {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return context.Canceled
		}
		act := l.activity[modelID]
		if act == nil || act.activeLeases == 0 {
			l.mu.Unlock()
			return ctx.Err()
		}
		ch := l.leaseChanged
		if ch == nil {
			ch = make(chan struct{})
			l.leaseChanged = ch
		}
		l.mu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ch:
		}
	}
}

func (l *Library) beginIdleWarmupStep(stepParentCtx, waitCtx context.Context, modelID string) (context.Context, func() bool, func(), error) {
	for {
		l.mu.Lock()
		if l.closed {
			l.mu.Unlock()
			return nil, nil, nil, context.Canceled
		}
		if err := stepParentCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		if err := waitCtx.Err(); err != nil {
			l.mu.Unlock()
			return nil, nil, nil, err
		}
		act := l.activity[modelID]
		if act == nil || act.activeLeases == 0 {
			stepCtx, stepCancel := context.WithCancel(stepParentCtx)
			handle := &idleWarmupHandle{cancel: stepCancel}
			if l.idlePreempt == nil {
				l.idlePreempt = make(map[string][]*idleWarmupHandle)
			}
			l.idlePreempt[modelID] = append(l.idlePreempt[modelID], handle)
			l.mu.Unlock()

			var once sync.Once
			release := func() {
				once.Do(func() {
					l.mu.Lock()
					list := l.idlePreempt[modelID]
					for i, item := range list {
						if item == handle {
							list = append(list[:i], list[i+1:]...)
							break
						}
					}
					if len(list) == 0 {
						delete(l.idlePreempt, modelID)
					} else {
						l.idlePreempt[modelID] = list
					}
					l.mu.Unlock()
					stepCancel()
				})
			}
			return stepCtx, handle.preempted.Load, release, nil
		}
		ch := l.leaseChanged
		if ch == nil {
			ch = make(chan struct{})
			l.leaseChanged = ch
		}
		l.mu.Unlock()
		select {
		case <-stepParentCtx.Done():
			return nil, nil, nil, stepParentCtx.Err()
		case <-waitCtx.Done():
			return nil, nil, nil, waitCtx.Err()
		case <-ch:
		}
	}
}

func lookupWarmupDeployAPIKey(toolStateDir, modelID, baseURL string) string {
	if toolStateDir == "" || strings.TrimSpace(baseURL) == "" {
		return ""
	}
	modelsDir := filepath.Join(toolStateDir, "library", "models")
	entries, err := os.ReadDir(modelsDir)
	if err != nil {
		return ""
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".json") {
			names = append(names, entry.Name())
		}
	}
	sort.Strings(names)

	sanitizedTarget := sanitizeModelFilename(modelID)
	var bestRecord *deployRecord
	bestRank := 0
	for _, name := range names {
		path := filepath.Join(modelsDir, name)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		raw, err := readBounded(path, maxDeployRecordBytes)
		if err != nil {
			continue
		}
		var rec deployRecord
		if err := json.Unmarshal(raw, &rec); err != nil {
			continue
		}
		if rec.Plan == nil || rec.Plan.Endpoint == nil || !sameEndpointRoot(rec.Plan.Endpoint.BaseURL, baseURL) {
			continue
		}
		rank := 1
		fileBase := strings.TrimSuffix(name, ".json")
		switch {
		case rec.ID != "" && rec.ID == modelID:
			rank = 3
		case fileBase == sanitizedTarget || (rec.ID != "" && sanitizeModelFilename(rec.ID) == sanitizedTarget):
			rank = 2
		}
		if rank > bestRank {
			bestRank = rank
			copied := rec
			bestRecord = &copied
			if bestRank == 3 {
				break
			}
		}
	}
	if bestRecord == nil || bestRecord.Plan == nil || bestRecord.Plan.Service == nil {
		return ""
	}
	deployDir := strings.TrimSpace(bestRecord.Plan.Service.DeployDir)
	if deployDir == "" {
		return ""
	}
	keyPath := filepath.Join(deployDir, "api-key")
	info, err := os.Lstat(keyPath)
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	raw, err := readBounded(keyPath, maxDeployAPIKeyBytes)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

func resolveWarmupEndpointAPIKey(toolStateDir, modelID, baseURL, specBaseURL, specAPIKeyFile string) string {
	if strings.TrimSpace(baseURL) == "" {
		return ""
	}
	if strings.TrimSpace(specAPIKeyFile) != "" && sameEndpointRoot(specBaseURL, baseURL) {
		if key := readTelemetryAPIKey(specAPIKeyFile); key != "" {
			return key
		}
	}
	if toolStateDir == "" {
		return ""
	}
	if index, ok := readRuntimeIndex(toolStateDir); ok {
		if record, found := matchDiskModelByID(index.models, modelID); found &&
			sameEndpointRoot(record.BaseURL, baseURL) {
			if key := readTelemetryAPIKey(record.APIKeyFile); key != "" {
				return key
			}
		}
	}
	return lookupWarmupDeployAPIKey(toolStateDir, modelID, baseURL)
}

// reconcilePrefixWarmups schedules one-shot background prefix warm-ups for
// loaded PolyStrata models without delaying availability or changing model.State.
func (l *Library) reconcilePrefixWarmups(snapshot *wire.LocalModelsSnapshot, expectedStopGen uint64) {
	if l.warmupPrefix == nil || !snapshot.Available {
		return
	}
	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	specs := slices.Clone(l.specs)
	l.mu.Unlock()
	toolStateDir := ""
	if tool := l.currentTool(); tool != nil {
		toolStateDir = tool.StateDirectory
	}

	type pendingWarmup struct {
		target PrefixWarmupTarget
		auth   prefixWarmupAuthSource
		fp     prefixWarmupFingerprint
	}
	desired := make(map[string]pendingWarmup)
	for i := range snapshot.Models {
		model := &snapshot.Models[i]
		if model.State != "loaded" || !isPolyStrataEngine(model.Engine) || model.PiModel == "" {
			continue
		}
		endpointURL := ""
		if model.Endpoint != nil {
			endpointURL = model.Endpoint.BaseURL
		}
		var matchedSpec *DirectPiModelSpec
		for j := range specs {
			if sameLocalPiModel(specs[j].PiModel, model.PiModel) {
				matchedSpec = &specs[j]
				break
			}
		}
		var efforts []string
		defaultEffort := ""
		auth := prefixWarmupAuthSource{toolStateDir: toolStateDir}
		if matchedSpec != nil {
			efforts = normalizedLocalEfforts(matchedSpec.Efforts)
			defaultEffort = ResolveLocalDefaultEffort(matchedSpec.Efforts, matchedSpec.DefaultEffort)
			auth.specBaseURL = matchedSpec.BaseURL
			auth.specAPIKeyFile = matchedSpec.APIKeyFile
		}
		modelID := model.ID
		target := PrefixWarmupTarget{
			ModelID:         modelID,
			PiModel:         model.PiModel,
			Engine:          model.Engine,
			EngineLabel:     model.EngineLabel,
			Pool:            model.Pool,
			ContextTokens:   effectiveContextTokens(*model),
			EndpointBaseURL: endpointURL,
			Efforts:         efforts,
			DefaultEffort:   defaultEffort,
			WaitIdle: func(waitCtx context.Context) error {
				return l.waitForModelIdle(waitCtx, modelID)
			},
			BeginIdleStep: func(stepParentCtx, waitCtx context.Context) (context.Context, func() bool, func(), error) {
				return l.beginIdleWarmupStep(stepParentCtx, waitCtx, modelID)
			},
		}
		desired[modelID] = pendingWarmup{
			target: target,
			auth:   auth,
			fp:     prefixWarmupFingerprintFor(snapshot.ToolVersion, target),
		}
	}

	l.mu.Lock()
	if l.closed || l.ctx.Err() != nil || l.stoppingCount > 0 || l.stopGen != expectedStopGen {
		l.mu.Unlock()
		return
	}
	for id, fp := range l.prefixWarmed {
		if want, ok := desired[id]; !ok || want.fp != fp {
			delete(l.prefixWarmed, id)
		}
	}
	for id, active := range l.prefixWarmups {
		if want, ok := desired[id]; !ok || active.fp != want.fp {
			active.cancel()
			delete(l.prefixWarmups, id)
		}
	}
	for _, pending := range desired {
		id := pending.target.ModelID
		if warmedFP, ok := l.prefixWarmed[id]; ok && warmedFP == pending.fp {
			continue
		}
		if _, running := l.prefixWarmups[id]; running {
			continue
		}
		l.wg.Add(1)
		warmupCtx, warmupCancel := context.WithCancel(l.ctx)
		active := &activePrefixWarmup{fp: pending.fp, cancel: warmupCancel}
		l.prefixWarmups[id] = active
		go l.runPrefixWarmup(warmupCtx, active, pending.target, pending.auth, pending.fp, expectedStopGen)
	}
	l.mu.Unlock()
}

func (l *Library) runPrefixWarmup(
	ctx context.Context,
	active *activePrefixWarmup,
	target PrefixWarmupTarget,
	auth prefixWarmupAuthSource,
	fp prefixWarmupFingerprint,
	expectedStopGen uint64,
) {
	defer l.wg.Done()
	defer active.cancel()

	if target.EndpointAPIKey == "" {
		target.EndpointAPIKey = resolveWarmupEndpointAPIKey(
			auth.toolStateDir,
			target.ModelID,
			target.EndpointBaseURL,
			auth.specBaseURL,
			auth.specAPIKeyFile,
		)
	}
	if ctx.Err() != nil {
		return
	}
	done, err := l.warmupPrefix(ctx, target)

	l.mu.Lock()
	current := l.prefixWarmups[target.ModelID]
	if current == active {
		delete(l.prefixWarmups, target.ModelID)
		if ctx.Err() == nil && !l.closed && l.stoppingCount == 0 && l.stopGen == expectedStopGen && (done || err != nil) {
			l.prefixWarmed[target.ModelID] = fp
		}
	}
	l.mu.Unlock()

	if ctx.Err() != nil {
		return
	}
	if err != nil {
		slog.Warn("local_models.prefix_warmup_failed", "model", target.ModelID, "pi_model", target.PiModel, "error", err)
		return
	}
	if done {
		slog.Info("local_models.prefix_warmed", "model", target.ModelID, "pi_model", target.PiModel)
	}
}

func (l *Library) cancelPrefixWarmup(modelID string) {
	if modelID == "" {
		return
	}
	l.mu.Lock()
	l.cancelPrefixWarmupLocked(modelID)
	l.mu.Unlock()
}

func (l *Library) cancelPrefixWarmupLocked(modelID string) {
	if modelID == "" {
		return
	}
	delete(l.prefixWarmed, modelID)
	if active, ok := l.prefixWarmups[modelID]; ok {
		active.cancel()
		delete(l.prefixWarmups, modelID)
	}
	for _, cancel := range l.takeIdlePreemptLocked(modelID) {
		cancel()
	}
}

func (l *Library) cancelAllPrefixWarmups() {
	l.mu.Lock()
	l.cancelAllPrefixWarmupsLocked()
	l.mu.Unlock()
}

func (l *Library) cancelAllPrefixWarmupsLocked() {
	for id, active := range l.prefixWarmups {
		active.cancel()
		delete(l.prefixWarmups, id)
	}
	for id := range l.idlePreempt {
		for _, cancel := range l.takeIdlePreemptLocked(id) {
			cancel()
		}
	}
	clear(l.prefixWarmed)
}
