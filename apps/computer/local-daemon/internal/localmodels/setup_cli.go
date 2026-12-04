package localmodels

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// urlQueryCredential matches a URL whose query may carry a signed download
// credential. The query is replaced; the path stays so a failure is still diagnosable.
var urlQueryCredential = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://[^\s?#"']+)\?[^\s"']*`)

const (
	setupInspectSchema = "linger.localmodels-setup-inspect/v1"
	setupCheckSchema   = "linger.localmodels-setup-check/v1"
	prepareEventSchema = "linger.localmodels-prepare/v1"
	setupReportSchema  = "localmodels.setup-report/v1"
)

// SetupInspectSchemaName is the JSON schema of setup-inspect.
func SetupInspectSchemaName() string { return setupInspectSchema }

// SetupCheckSchemaName is the JSON schema of setup-check.
func SetupCheckSchemaName() string { return setupCheckSchema }

// PrepareEventSchemaName is the JSON schema of prepare JSONL events.
func PrepareEventSchemaName() string { return prepareEventSchema }

const (
	maxSetupBytes   = 8 << 20
	preparePollGap  = 500 * time.Millisecond
	prepareLoadWait = 10 * time.Minute
)

// SetupInspectOptions configures one stateless setup inspection.
type SetupInspectOptions struct {
	ShareGPU bool
}

// SetupInspectDocument is the JSON contract inspectSetup and listSetupModels
// consume. Report is the upstream setup-report. Library and Hardware are the
// catalog and estimate documents, from one --include-models fork when the kit
// provides them and from the older three-command sequence otherwise.
type SetupInspectDocument struct {
	Schema        string          `json:"schema"`
	OK            bool            `json:"ok"`
	Forks         int             `json:"forks"`
	IncludeModels bool            `json:"include_models"`
	Report        json.RawMessage `json:"report,omitempty"`
	Library       json.RawMessage `json:"library,omitempty"`
	Hardware      json.RawMessage `json:"hardware,omitempty"`
	Error         *SetupCLIError  `json:"error,omitempty"`
}

// SetupCLIError is a normalized setup failure. Message is safe to display.
type SetupCLIError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// SetupCheckDocument is the JSON contract checkSetupModel consumes.
type SetupCheckDocument struct {
	Schema            string         `json:"schema"`
	OK                bool           `json:"ok"`
	Library           string         `json:"library"`
	Fits              bool           `json:"fits"`
	Code              string         `json:"code,omitempty"`
	MemoryBytes       *int64         `json:"memoryBytes,omitempty"`
	RamAvailableBytes *int64         `json:"ramAvailableBytes,omitempty"`
	DownloadBytes     *int64         `json:"downloadBytes,omitempty"`
	DiskBytes         *int64         `json:"diskBytes,omitempty"`
	DiskFreeBytes     *int64         `json:"diskFreeBytes,omitempty"`
	Error             *SetupCLIError `json:"error,omitempty"`
}

// PrepareOptions configures one stateless model download and load.
type PrepareOptions struct {
	Force        bool
	DownloadOnly bool
	// Fenced is true when a live Daemon already owns the state directory.
	// Prepare then refuses without mutating state or creating operation.sqlite.
	Fenced bool
}

// PrepareEvent is one JSONL line from prepare.
type PrepareEvent struct {
	Schema     string            `json:"schema"`
	Event      string            `json:"event"`
	OK         bool              `json:"ok"`
	Phase      string            `json:"phase,omitempty"`
	Model      string            `json:"model,omitempty"`
	Done       *int64            `json:"done,omitempty"`
	Total      *int64            `json:"total,omitempty"`
	BytesPerS  *int64            `json:"bytes_per_second,omitempty"`
	Code       string            `json:"code,omitempty"`
	Detail     string            `json:"detail,omitempty"`
	Pool       string            `json:"pool,omitempty"`
	FreeBytes  *int64            `json:"free_bytes,omitempty"`
	NeedBytes  *int64            `json:"need_bytes,omitempty"`
	Downloaded bool              `json:"downloaded,omitempty"`
	PiModel    string            `json:"pi_model,omitempty"`
	State      string            `json:"state,omitempty"`
	Step       string            `json:"step,omitempty"`
	GPUMemory  *PrepareGPUMemory `json:"gpuMemory,omitempty"`
}

// PrepareGPUMemory is the free and required GPU memory of a room refusal.
type PrepareGPUMemory struct {
	FreeBytes     int64 `json:"freeBytes"`
	RequiredBytes int64 `json:"requiredBytes"`
}

type toolRun struct {
	stdout   []byte
	stderr   []byte
	exitCode int
	err      error
}

// InspectSetup runs localmodels setup inspect, preferring one
// --include-models fork and falling back to setup inspect + library status +
// stack hardware when that flag fails or omits library.
func InspectSetup(ctx context.Context, tool Tool, environment map[string]string, opts SetupInspectOptions) (SetupInspectDocument, error) {
	doc := SetupInspectDocument{Schema: setupInspectSchema}
	if !tool.installed() {
		doc.Error = &SetupCLIError{Code: CodeToolNotInstalled, Message: "The localmodels tool is not installed."}
		return doc, errors.New(doc.Error.Message)
	}
	args := setupInspectArgs(tool.BaseDirectory, opts.ShareGPU, true)
	run, err := runTool(ctx, tool, environment, args)
	doc.Forks++
	if err != nil {
		if ctx.Err() != nil {
			doc.Error = &SetupCLIError{Code: "CANCELLED", Message: "Setup inspection was cancelled."}
			return doc, ctx.Err()
		}
		doc.Error = &SetupCLIError{Code: CodeToolFailed, Message: "Could not start localmodels setup inspect."}
		return doc, err
	}
	if run.exitCode == 0 && jsonHasLibrary(run.stdout) {
		report, library := splitInspectPayload(run.stdout)
		doc.OK = true
		doc.IncludeModels = true
		doc.Report = report
		doc.Library = library
		return doc, nil
	}
	if err := ctx.Err(); err != nil {
		doc.Error = &SetupCLIError{Code: "CANCELLED", Message: "Setup inspection was cancelled."}
		return doc, err
	}
	reportRaw := run.stdout
	if run.exitCode != 0 || !jsonObject(reportRaw) {
		fallback, ferr := runTool(ctx, tool, environment, setupInspectArgs(tool.BaseDirectory, opts.ShareGPU, false))
		doc.Forks++
		if ctx.Err() != nil {
			doc.Error = &SetupCLIError{Code: "CANCELLED", Message: "Setup inspection was cancelled."}
			return doc, ctx.Err()
		}
		if ferr != nil || fallback.exitCode != 0 || !jsonObject(fallback.stdout) {
			doc.Error = setupFailure(fallback.stderr, "The localmodels setup check failed.")
			return doc, errors.New(doc.Error.Message)
		}
		reportRaw = fallback.stdout
	}
	libraryRun, lerr := runTool(ctx, tool, environment, []string{"-P", "-s", "-m", "localmodels", "library", "status", "--base-dir", tool.BaseDirectory, "--json"})
	doc.Forks++
	if ctx.Err() != nil {
		doc.Error = &SetupCLIError{Code: "CANCELLED", Message: "Setup inspection was cancelled."}
		return doc, ctx.Err()
	}
	hardwareRun, herr := runTool(ctx, tool, environment, []string{"-P", "-s", "-m", "localmodels", "stack", "hardware", "--json"})
	doc.Forks++
	if ctx.Err() != nil {
		doc.Error = &SetupCLIError{Code: "CANCELLED", Message: "Setup inspection was cancelled."}
		return doc, ctx.Err()
	}
	doc.OK = true
	doc.IncludeModels = false
	doc.Report = append(json.RawMessage(nil), reportRaw...)
	if lerr == nil && libraryRun.exitCode == 0 && jsonObject(libraryRun.stdout) {
		doc.Library = append(json.RawMessage(nil), libraryRun.stdout...)
	}
	if herr == nil && hardwareRun.exitCode == 0 && jsonObject(hardwareRun.stdout) {
		doc.Hardware = append(json.RawMessage(nil), hardwareRun.stdout...)
	}
	return doc, nil
}

// CheckSetupModel validates modelID and prices whether it fits, using an
// offline stack plan. An invalid id returns MODEL_UNKNOWN without forking.
func CheckSetupModel(ctx context.Context, tool Tool, environment map[string]string, modelID string, shareGPU bool) (SetupCheckDocument, error) {
	modelID = strings.TrimSpace(modelID)
	doc := SetupCheckDocument{Schema: setupCheckSchema, Library: modelID}
	if !ValidModelID(modelID) {
		doc.Code = "MODEL_UNKNOWN"
		doc.Error = &SetupCLIError{Code: "MODEL_UNKNOWN", Message: "Invalid local model id."}
		return doc, errors.New(doc.Error.Message)
	}
	if !tool.installed() {
		doc.Code = CodeToolNotInstalled
		doc.Error = &SetupCLIError{Code: CodeToolNotInstalled, Message: "The localmodels tool is not installed."}
		return doc, errors.New(doc.Error.Message)
	}
	id, quant := splitModelID(modelID)
	dir, err := os.MkdirTemp("", "linger-model-check-")
	if err != nil {
		doc.Code = CodeToolFailed
		doc.Error = &SetupCLIError{Code: CodeToolFailed, Message: "Could not price the local model."}
		return doc, err
	}
	defer func() { _ = os.RemoveAll(dir) }()
	out := filepath.Join(dir, "plan.json")
	first, ferr := runStackPlan(ctx, tool, environment, id, "", tool.BaseDirectory, shareGPU, out)
	if ferr != nil {
		doc.Code = CodeToolFailed
		doc.Error = &SetupCLIError{Code: CodeToolFailed, Message: "Could not price the local model."}
		return doc, ferr
	}
	if first.exitCode == 0 {
		raw, readErr := os.ReadFile(out)
		state := inspectPlan(raw, id, quant)
		if readErr != nil || state == "id_mismatch" {
			doc.Fits = false
			doc.Code = "MODEL_SUBSTITUTED"
			doc.OK = true
			return doc, nil
		}
		if state == "quant_mismatch" {
			return finishPinnedPlan(ctx, tool, environment, id, quant, tool.BaseDirectory, shareGPU, out, modelID, nil)
		}
		return checkFromPlan(modelID, raw), nil
	}
	firstCode := planErrorCode(first.stdout)
	if quant != "" && (firstCode == "MEMORY_INSUFFICIENT" || firstCode == "DISK_INSUFFICIENT") {
		return finishPinnedPlan(ctx, tool, environment, id, quant, tool.BaseDirectory, shareGPU, out, modelID, &first)
	}
	doc.OK = true
	doc.Fits = false
	if firstCode == "" {
		firstCode = "PLAN_FAILED"
	}
	doc.Code = firstCode
	return doc, nil
}

// Prepare downloads the model when needed and loads it, streaming JSONL
// progress to w. It acquires the offline lifecycle lock, waits on a
// pre-existing operation.sqlite, and never creates that file. A fenced call
// refuses because a live Daemon owns the state directory.
func Prepare(ctx context.Context, tool Tool, environment map[string]string, modelID string, opts PrepareOptions, w io.Writer) error {
	modelID = strings.TrimSpace(modelID)
	if !ValidModelID(modelID) {
		return writePrepareError(w, "MODEL_UNKNOWN", "Invalid local model id.", nil)
	}
	if opts.Fenced {
		return writePrepareError(w, "DAEMON_OWNS_STATE", "A running Computer Daemon owns this local model library.", nil)
	}
	if !tool.installed() {
		return writePrepareError(w, CodeToolNotInstalled, "The localmodels tool is not installed.", nil)
	}
	if err := privatefs.EnsureDir(tool.StateDirectory); err != nil {
		return writePrepareError(w, CodeToolFailed, "Could not prepare the local model state directory.", nil)
	}
	unlock, err := AcquireOfflineLifecycleLock(ctx, tool.StateDirectory)
	if err != nil {
		return writePrepareError(w, CodeToolFailed, "Could not acquire the local model lock.", nil)
	}
	defer unlock()
	if err := WaitForExistingInstallerLock(ctx, tool.StateDirectory); err != nil {
		return writePrepareError(w, CodeToolFailed, "The local model library is still in use by an older installer.", nil)
	}
	status, err := readLibraryStatus(ctx, tool, environment)
	if err != nil {
		return writePrepareError(w, "LOCAL_MODELS_UNAVAILABLE", "Could not inspect the local model library.", nil)
	}
	row := libraryRow(status, modelID)
	if row == nil {
		return writePrepareError(w, "LOCAL_MODELS_UNAVAILABLE", "The chosen local model is not available in the local model library.", nil)
	}
	state, _ := row["state"].(string)
	switch state {
	case "loaded":
		return finishPrepared(ctx, tool, environment, modelID, row, false, w)
	case "loading":
		loaded, waitErr := waitUntilSettled(ctx, tool, environment, modelID)
		if waitErr != nil {
			return writePrepareError(w, "LOCAL_MODELS_RECOVERY_REQUIRED", waitErr.Error(), nil)
		}
		if loaded == nil {
			return writePrepareError(w, "LOCAL_MODELS_RECOVERY_REQUIRED", "Local model "+modelID+" did not finish loading.", nil)
		}
		if st, _ := loaded["state"].(string); st == "loaded" {
			return finishPrepared(ctx, tool, environment, modelID, loaded, false, w)
		}
		return writeLibraryRowError(w, loaded)
	case "idle":
		return loadAndFinish(ctx, tool, environment, modelID, opts, w)
	case "failed":
		code := rowErrorCode(row)
		if code == "INVALID_STATE" {
			detail := rowErrorDetail(row)
			if detail == "" {
				detail = "Local model " + modelID + " is no longer available in this runtime and cannot be loaded."
			}
			return writePrepareError(w, "INVALID_STATE", detail, gpuFromRow(row))
		}
		if !isStoppedDownloadCode(code) {
			if err := unloadModel(ctx, tool, environment, modelID); err != nil {
				return writePrepareError(w, CodeToolFailed, err.Error(), nil)
			}
			return loadAndFinish(ctx, tool, environment, modelID, opts, w)
		}
		return downloadAndFinish(ctx, tool, environment, modelID, opts, w)
	default:
		return downloadAndFinish(ctx, tool, environment, modelID, opts, w)
	}
}

func setupInspectArgs(baseDir string, shareGPU, includeModels bool) []string {
	args := []string{
		"-P", "-s", "-m", "localmodels", "setup", "inspect",
		"--model-base-dir", baseDir,
		"--decision", "none",
		"--offline",
		"--defer-services",
	}
	if shareGPU {
		args = append(args, "--share-gpu")
	}
	args = append(args, "--lang", "en")
	if includeModels {
		args = append(args, "--include-models")
	}
	return append(args, "--json")
}

func runTool(ctx context.Context, tool Tool, environment map[string]string, args []string) (toolRun, error) {
	stdout, stderr, code, err := tool.runBuffered(ctx, environment, os.TempDir(), "linger-setup", maxSetupBytes, args, nil)
	return toolRun{stdout: stdout, stderr: stderr, exitCode: code, err: err}, err
}

func jsonObject(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && trimmed[0] == '{' && json.Valid(trimmed)
}

func jsonHasLibrary(raw []byte) bool {
	var doc map[string]json.RawMessage
	if json.Unmarshal(bytes.TrimSpace(raw), &doc) != nil {
		return false
	}
	lib := bytes.TrimSpace(doc["library"])
	if len(lib) == 0 || string(lib) == "null" {
		return false
	}
	var obj map[string]any
	if json.Unmarshal(lib, &obj) != nil {
		return false
	}
	if schema, _ := obj["schema"].(string); schema == statusSchema {
		return true
	}
	_, ok := obj["models"]
	return ok
}

func splitInspectPayload(raw []byte) (report, library json.RawMessage) {
	var doc map[string]json.RawMessage
	if json.Unmarshal(bytes.TrimSpace(raw), &doc) != nil {
		return append(json.RawMessage(nil), raw...), nil
	}
	library = doc["library"]
	delete(doc, "library")
	encoded, err := json.Marshal(doc)
	if err != nil {
		return append(json.RawMessage(nil), raw...), library
	}
	return encoded, library
}

func setupFailure(stderr []byte, fallback string) *SetupCLIError {
	message := redactSetupText(strings.TrimSpace(string(stderr)))
	message = strings.Join(strings.Fields(message), " ")
	if message == "" {
		message = fallback
	}
	if clipped := clip(message, 299); clipped != message {
		message = clipped + "…"
	}
	return &SetupCLIError{Code: "LOCALMODELS_SETUP_UNAVAILABLE", Message: message}
}

func redactSetupText(text string) string {
	text = urlQueryCredential.ReplaceAllString(text, "$1?[REDACTED]")
	text = strings.Map(func(r rune) rune {
		if r == 0x7f || (r < 0x20 && r != '\t' && r != '\n' && r != '\r') {
			return -1
		}
		return r
	}, text)
	return redact.Text(text)
}

func splitModelID(modelID string) (id, quant string) {
	at := strings.IndexByte(modelID, ':')
	if at < 0 {
		return modelID, ""
	}
	return modelID[:at], modelID[at+1:]
}

func runStackPlan(ctx context.Context, tool Tool, environment map[string]string, id, quant, baseDir string, shareGPU bool, out string) (toolRun, error) {
	_ = os.Remove(out)
	args := []string{"-P", "-s", "-m", "localmodels", "stack", "plan", "--llm", id}
	if quant != "" {
		args = append(args, "--quant", quant)
	}
	args = append(args, "--decision", "none", "--defer-services")
	if shareGPU {
		args = append(args, "--share-gpu")
	}
	args = append(args, "--offline", "--base-dir", baseDir, "--out", out, "--json")
	return runTool(ctx, tool, environment, args)
}

func inspectPlan(raw []byte, id, quant string) string {
	var doc map[string]any
	if json.Unmarshal(raw, &doc) != nil {
		return "id_mismatch"
	}
	llm, _ := doc["llm"].(map[string]any)
	model, _ := llm["model"].(map[string]any)
	gotID, _ := model["id"].(string)
	if gotID != id {
		return "id_mismatch"
	}
	gotQuant, _ := model["quant"].(string)
	if quant != "" && gotQuant != quant {
		return "quant_mismatch"
	}
	return "match"
}

func planErrorCode(stdout []byte) string {
	var doc map[string]any
	if json.Unmarshal(bytes.TrimSpace(stdout), &doc) != nil {
		return ""
	}
	code, _ := doc["code"].(string)
	code = strings.TrimSpace(code)
	if !validSetupErrorCode(code) {
		return ""
	}
	return code
}

func validSetupErrorCode(code string) bool {
	if code == "" || len(code) > 60 {
		return false
	}
	for _, r := range code {
		if r != '_' && (r < 'A' || r > 'Z') && (r < '0' || r > '9') {
			return false
		}
	}
	return true
}

func finishPinnedPlan(ctx context.Context, tool Tool, environment map[string]string, id, quant, baseDir string, shareGPU bool, out, modelID string, fallback *toolRun) (SetupCheckDocument, error) {
	doc := SetupCheckDocument{Schema: setupCheckSchema, Library: modelID, OK: true}
	if quant == "" {
		if fallback != nil {
			doc.Fits = false
			doc.Code = planErrorCode(fallback.stdout)
			if doc.Code == "" {
				doc.Code = "PLAN_FAILED"
			}
			return doc, nil
		}
		doc.Fits = false
		doc.Code = "MODEL_SUBSTITUTED"
		return doc, nil
	}
	pinned, err := runStackPlan(ctx, tool, environment, id, quant, baseDir, shareGPU, out)
	if err != nil {
		doc.Fits = false
		doc.Code = CodeToolFailed
		return doc, nil
	}
	if pinned.exitCode != 0 {
		code := planErrorCode(pinned.stdout)
		if fallback != nil && (code == "" || code == "STACK_PLAN_FAILED") {
			doc.Fits = false
			doc.Code = planErrorCode(fallback.stdout)
			if doc.Code == "" {
				doc.Code = "PLAN_FAILED"
			}
			return doc, nil
		}
		doc.Fits = false
		if code == "" {
			code = "PLAN_FAILED"
		}
		doc.Code = code
		return doc, nil
	}
	raw, readErr := os.ReadFile(out)
	if readErr != nil || inspectPlan(raw, id, quant) != "match" {
		doc.Fits = false
		doc.Code = "MODEL_SUBSTITUTED"
		return doc, nil
	}
	return checkFromPlan(modelID, raw), nil
}

func checkFromPlan(modelID string, raw []byte) SetupCheckDocument {
	doc := SetupCheckDocument{Schema: setupCheckSchema, Library: modelID, OK: true, Fits: true}
	var plan map[string]any
	if json.Unmarshal(raw, &plan) != nil {
		doc.Fits = false
		doc.Code = "PLAN_FAILED"
		return doc
	}
	budget, _ := plan["budget"].(map[string]any)
	doc.MemoryBytes = nonNegInt(budget["ram_needed_bytes"])
	doc.RamAvailableBytes = nonNegInt(budget["ram_available_bytes"])
	doc.DownloadBytes = nonNegInt(budget["download_bytes"])
	doc.DiskBytes = nonNegInt(budget["disk_needed_bytes"])
	doc.DiskFreeBytes = nonNegInt(budget["disk_free_bytes"])
	if doc.DiskBytes != nil && doc.DiskFreeBytes != nil && *doc.DiskBytes > *doc.DiskFreeBytes {
		doc.Fits = false
		doc.Code = "DISK_INSUFFICIENT"
	}
	return doc
}

func nonNegInt(value any) *int64 {
	number, ok := value.(float64)
	if !ok || number < 0 {
		return nil
	}
	n := int64(number)
	return &n
}

func readLibraryStatus(ctx context.Context, tool Tool, environment map[string]string) (map[string]any, error) {
	run, err := runTool(ctx, tool, environment, []string{"-P", "-s", "-m", "localmodels", "library", "status", "--base-dir", tool.BaseDirectory, "--json"})
	if err != nil || run.exitCode != 0 {
		return nil, errors.New("library status failed")
	}
	var doc map[string]any
	if json.Unmarshal(bytes.TrimSpace(run.stdout), &doc) != nil {
		return nil, errors.New("library status was not JSON")
	}
	return doc, nil
}

func libraryRow(status map[string]any, modelID string) map[string]any {
	rows, _ := status["models"].([]any)
	for _, raw := range rows {
		row, _ := raw.(map[string]any)
		if row == nil {
			continue
		}
		id, _ := row["id"].(string)
		if id == modelID {
			return row
		}
	}
	return nil
}

func rowErrorCode(row map[string]any) string {
	errObj, _ := row["error"].(map[string]any)
	code, _ := errObj["code"].(string)
	return strings.TrimSpace(code)
}

func rowErrorDetail(row map[string]any) string {
	errObj, _ := row["error"].(map[string]any)
	detail, _ := errObj["detail"].(string)
	return strings.TrimSpace(detail)
}

func isStoppedDownloadCode(code string) bool {
	return slices.Contains(stoppedDownloadCodes, strings.TrimSpace(code))
}

func waitUntilSettled(ctx context.Context, tool Tool, environment map[string]string, modelID string) (map[string]any, error) {
	deadline := time.Now().Add(prepareLoadWait)
	if until, ok := ctx.Deadline(); ok && until.Before(deadline) {
		deadline = until
	}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if time.Now().After(deadline) {
			return nil, fmt.Errorf("timed out waiting for local model %s to finish loading", modelID)
		}
		timer := time.NewTimer(preparePollGap)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
		status, err := readLibraryStatus(ctx, tool, environment)
		if err != nil {
			continue
		}
		row := libraryRow(status, modelID)
		if row == nil {
			return nil, fmt.Errorf("local model %s disappeared while loading", modelID)
		}
		state, _ := row["state"].(string)
		if state != "loading" {
			return row, nil
		}
	}
}

func unloadModel(ctx context.Context, tool Tool, environment map[string]string, modelID string) error {
	run, err := runTool(ctx, tool, environment, tool.arguments(Action{Name: ActionUnload, Model: modelID}))
	if err != nil || run.exitCode != 0 {
		return errors.New("could not unload the failed local model")
	}
	return nil
}

func loadAndFinish(ctx context.Context, tool Tool, environment map[string]string, modelID string, opts PrepareOptions, w io.Writer) error {
	if opts.DownloadOnly {
		return finishPrepared(ctx, tool, environment, modelID, map[string]any{"state": "idle"}, false, w)
	}
	result, err := streamLibraryAction(ctx, tool, environment, Action{Name: ActionLoad, Model: modelID, Force: opts.Force}, w)
	if err != nil {
		return err
	}
	if result != nil && result.Event == "error" {
		return failPrepare(w, *result)
	}
	if result == nil || result.Event != "result" || result.State != "loaded" {
		return writePrepareError(w, CodeToolFailed, "The local model did not finish loading.", nil)
	}
	return finishPrepared(ctx, tool, environment, modelID, map[string]any{"state": "loaded", "pi_model": result.PiModel}, false, w)
}

func downloadAndFinish(ctx context.Context, tool Tool, environment map[string]string, modelID string, opts PrepareOptions, w io.Writer) error {
	result, err := streamLibraryAction(ctx, tool, environment, Action{Name: ActionDownload, Model: modelID}, w)
	if err != nil {
		return err
	}
	if result != nil && result.Event == "error" {
		return failPrepare(w, *result)
	}
	state := ""
	note := ""
	piModel := ""
	if result != nil {
		state = result.State
		piModel = result.PiModel
		note = result.Code
	}
	if opts.DownloadOnly || state == "loaded" {
		row := map[string]any{"state": state, "pi_model": piModel}
		if state == "" {
			row["state"] = "idle"
		}
		return finishPrepared(ctx, tool, environment, modelID, row, true, w)
	}
	if state == "idle" && note == "NO_ROOM_TO_LOAD" && !opts.DownloadOnly {
		loadResult, loadErr := streamLibraryAction(ctx, tool, environment, Action{Name: ActionLoad, Model: modelID, Force: opts.Force}, w)
		if loadErr != nil {
			return loadErr
		}
		if loadResult != nil && loadResult.Event == "error" {
			loadResult.Code = "NO_ROOM_TO_LOAD"
			loadResult.Downloaded = true
			return failPrepare(w, *loadResult)
		}
		if loadResult == nil || loadResult.Event != "result" || loadResult.State != "loaded" {
			return writePrepareError(w, "NO_ROOM_TO_LOAD", "The local model finished downloading, but there was not enough free memory to load it right now.", nil)
		}
		if loadResult.PiModel != "" {
			piModel = loadResult.PiModel
		}
		return finishPrepared(ctx, tool, environment, modelID, map[string]any{"state": "loaded", "pi_model": piModel}, true, w)
	}
	if state == "idle" {
		code := note
		if code == "" {
			code = "NO_ROOM_TO_LOAD"
		}
		ev := PrepareEvent{
			Schema: prepareEventSchema, Event: "error", Code: code,
			Detail:     "The local model finished downloading, but there was not enough free memory to load it right now.",
			Downloaded: true,
		}
		return failPrepare(w, ev)
	}
	return finishPrepared(ctx, tool, environment, modelID, map[string]any{"state": "loaded", "pi_model": piModel}, true, w)
}

func finishPrepared(_ context.Context, _ Tool, _ map[string]string, modelID string, row map[string]any, downloaded bool, w io.Writer) error {
	state, _ := row["state"].(string)
	piModel, _ := row["pi_model"].(string)
	ev := PrepareEvent{
		Schema: prepareEventSchema, Event: "result", OK: true, Model: modelID,
		State: state, PiModel: piModel, Downloaded: downloaded,
	}
	return writePrepareEvent(w, ev)
}

func streamLibraryAction(ctx context.Context, tool Tool, environment map[string]string, action Action, w io.Writer) (*PrepareEvent, error) {
	if ctx.Err() != nil {
		ev := PrepareEvent{Schema: prepareEventSchema, Event: "error", Code: "CANCELLED", Detail: "The local model action was cancelled."}
		_ = writePrepareEvent(w, ev)
		return &ev, ctx.Err()
	}
	output, err := os.CreateTemp("", "linger-prepare-*.jsonl")
	if err != nil {
		return nil, writePrepareError(w, CodeToolFailed, "Could not start the local model action.", nil)
	}
	defer func() { _ = os.Remove(output.Name()) }()
	cmd := tool.command(environment, action)
	cmd.Stdout = output
	cmd.Stderr = output
	if err := process.StartDirectChild(cmd); err != nil {
		_ = output.Close()
		return nil, writePrepareError(w, CodeToolFailed, "Could not start localmodels.", nil)
	}
	defer process.Release(cmd)
	_ = output.Close()
	exited := make(chan int, 1)
	go func() {
		waitErr := cmd.Wait()
		code := -1
		if cmd.ProcessState != nil {
			code = cmd.ProcessState.ExitCode()
		}
		if waitErr != nil && code == 0 {
			code = 1
		}
		exited <- code
	}()
	stopChild := func() {
		_ = process.Signal(cmd, syscall.SIGKILL)
	}
	file, err := os.Open(output.Name())
	if err != nil {
		stopChild()
		<-exited
		return nil, writePrepareError(w, CodeToolFailed, "Could not read local model progress.", nil)
	}
	defer file.Close()
	reader := bufio.NewReader(file)
	var pending []byte
	var last *PrepareEvent
	var failureText strings.Builder
	noteFailure := func(line []byte) {
		if len(line) == 0 || line[0] == '{' || failureText.Len() > 2000 {
			return
		}
		if failureText.Len() > 0 {
			failureText.WriteByte(' ')
		}
		failureText.Write(line)
	}
	take := func(line []byte) {
		noteFailure(line)
		if ev, ok := forwardPrepareLine(w, line); ok {
			copyEv := ev
			last = &copyEv
		}
	}
	drain := func() {
		for {
			if ctx.Err() != nil {
				return
			}
			chunk, readErr := reader.ReadBytes('\n')
			pending = append(pending, chunk...)
			if readErr != nil {
				return
			}
			take(bytes.TrimSpace(pending))
			pending = nil
		}
	}
	cancelled := func() (*PrepareEvent, error) {
		ev := PrepareEvent{Schema: prepareEventSchema, Event: "error", Code: "CANCELLED", Detail: "The local model action was cancelled."}
		_ = writePrepareEvent(w, ev)
		return &ev, ctx.Err()
	}
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		drain()
		select {
		case code := <-exited:
			drain()
			take(bytes.TrimSpace(pending))
			if ctx.Err() != nil {
				return cancelled()
			}
			if last != nil && last.Event == "error" {
				return last, nil
			}
			if code != 0 || last == nil || last.Event != "result" {
				detail := redactSetupText(strings.Join(strings.Fields(failureText.String()), " "))
				if detail == "" {
					detail = "The local model action failed."
				}
				if clipped := clip(detail, 299); clipped != detail {
					detail = clipped + "…"
				}
				ev := PrepareEvent{Schema: prepareEventSchema, Event: "error", Code: CodeToolFailed, Detail: detail}
				if writeErr := writePrepareEvent(w, ev); writeErr != nil {
					return &ev, writeErr
				}
				return &ev, errors.New(ev.Code)
			}
			return last, nil
		case <-ctx.Done():
			stopChild()
			<-exited
			return cancelled()
		case <-ticker.C:
		}
	}
}

func forwardPrepareLine(w io.Writer, line []byte) (PrepareEvent, bool) {
	if len(line) == 0 || line[0] != '{' {
		return PrepareEvent{}, false
	}
	var doc map[string]any
	if json.Unmarshal(line, &doc) != nil {
		return PrepareEvent{}, false
	}
	redactPrepareDoc(doc)
	event, _ := doc["event"].(string)
	if event == "progress" {
		ev := PrepareEvent{Schema: prepareEventSchema, Event: "progress", Phase: stringField(doc, "phase"), Step: stringField(doc, "step")}
		ev.Done = nonNegInt(doc["done"])
		ev.Total = nonNegInt(doc["total"])
		ev.BytesPerS = nonNegInt(doc["bytes_per_second"])
		_ = writePrepareEvent(w, ev)
		return ev, true
	}
	if event == "error" || doc["ok"] == false {
		return prepareErrorFromDoc(doc), true
	}
	if event == "result" {
		model, _ := doc["model"].(map[string]any)
		ev := PrepareEvent{Schema: prepareEventSchema, Event: "result", OK: true}
		if model != nil {
			ev.Model = stringField(model, "id")
			ev.State = stringField(model, "state")
			ev.PiModel = stringField(model, "pi_model")
			ev.Code = noteCode(model["note"])
		}
		return ev, true
	}
	return PrepareEvent{}, false
}

func noteCode(value any) string {
	switch note := value.(type) {
	case string:
		return strings.TrimSpace(note)
	case map[string]any:
		code, _ := note["code"].(string)
		return strings.TrimSpace(code)
	default:
		return ""
	}
}

func prepareErrorFromDoc(doc map[string]any) PrepareEvent {
	ev := PrepareEvent{
		Schema: prepareEventSchema,
		Event:  "error",
		Code:   stringField(doc, "code"),
		Detail: redactSetupText(stringField(doc, "detail")),
		Pool:   stringField(doc, "pool"),
	}
	if ev.Detail == "" {
		ev.Detail = redactSetupText(stringField(doc, "message"))
	}
	if ev.Code == "" {
		ev.Code = CodeToolFailed
	}
	ev.FreeBytes = nonNegInt(doc["free_bytes"])
	ev.NeedBytes = nonNegInt(doc["need_bytes"])
	ev.GPUMemory = gpuMemory(ev.Code, ev.Pool, ev.FreeBytes, ev.NeedBytes)
	return ev
}

func gpuMemory(code, pool string, free, need *int64) *PrepareGPUMemory {
	if code != "LOAD_NO_ROOM" && code != "MEMORY_INSUFFICIENT" {
		return nil
	}
	if !strings.HasPrefix(pool, "gpu:") || free == nil || need == nil {
		return nil
	}
	return &PrepareGPUMemory{FreeBytes: *free, RequiredBytes: *need}
}

func gpuFromRow(row map[string]any) *PrepareGPUMemory {
	errObj, _ := row["error"].(map[string]any)
	if errObj == nil {
		return nil
	}
	code, _ := errObj["code"].(string)
	pool, _ := errObj["pool"].(string)
	return gpuMemory(code, pool, nonNegInt(errObj["free_bytes"]), nonNegInt(errObj["need_bytes"]))
}

func writeLibraryRowError(w io.Writer, row map[string]any) error {
	code := rowErrorCode(row)
	if code == "" {
		code = "LOCAL_MODELS_RECOVERY_REQUIRED"
	}
	detail := rowErrorDetail(row)
	if detail == "" {
		detail = "The local model did not finish loading."
	}
	return writePrepareError(w, code, detail, gpuFromRow(row))
}

func failPrepare(w io.Writer, ev PrepareEvent) error {
	if err := writePrepareEvent(w, ev); err != nil {
		return err
	}
	if ev.Code == "" {
		return errors.New(CodeToolFailed)
	}
	return errors.New(ev.Code)
}

func writePrepareError(w io.Writer, code, detail string, gpu *PrepareGPUMemory) error {
	ev := PrepareEvent{
		Schema: prepareEventSchema, Event: "error", Code: code,
		Detail: redactSetupText(detail), GPUMemory: gpu,
	}
	if err := writePrepareEvent(w, ev); err != nil {
		return err
	}
	return errors.New(code)
}

func writePrepareEvent(w io.Writer, ev PrepareEvent) error {
	if ev.Schema == "" {
		ev.Schema = prepareEventSchema
	}
	ev.Detail = redactSetupText(ev.Detail)
	encoded, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	_, err = w.Write(append(encoded, '\n'))
	return err
}

func redactPrepareDoc(doc map[string]any) {
	for _, key := range []string{"detail", "message", "error"} {
		if text, ok := doc[key].(string); ok {
			doc[key] = redactSetupText(text)
		}
	}
}

func stringField(doc map[string]any, key string) string {
	text, _ := doc[key].(string)
	return strings.TrimSpace(text)
}
