package localmodels

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const (
	libraryJobSchema = "localmodels.library-job/v1"
	speechJobSchema  = "localmodels.speech-job/v1"
	ttsJobSchema     = "localmodels.tts-job/v1"

	maxDiskJobBytes      = 256 << 10
	maxDiskPIDBytes      = 128
	maxDiskIdentityBytes = 4096
	maxDiskJobScanFiles  = 128
)

var (
	errDiskJobNotRegular = errors.New("job state file is not a regular file")
	errDiskJobTooLarge   = errors.New("job state file exceeds size limit")
)

// diskJobState classifies one on-disk job inspection for adopted-job watching.
type diskJobState int

const (
	// diskJobActive means the job JSON parsed cleanly, carries no terminal error,
	// and its OS PID (and identity receipt when present) is verified alive.
	diskJobActive diskJobState = iota
	// diskJobInactive means the job finished, disappeared, recorded an error, or
	// its OS process exited / was replaced by a different process.
	diskJobInactive
	// diskJobUnavailable means on-disk job state is absent, unreadable, symlinked,
	// or malformed, so the caller should fall back to an authoritative Refresh.
	diskJobUnavailable
)

// diskProcessIdentity mirrors localmodels/process_identity.py's Identity receipt.
type diskProcessIdentity struct {
	PID     int    `json:"pid"`
	UID     int    `json:"uid"`
	PGID    int    `json:"pgid"`
	Started string `json:"started"`
}

// diskLibraryJob is one parsed $LOCALMODELS_STATE/library/jobs/<model>.json record.
type diskLibraryJob struct {
	Model          string
	Kind           string
	Phase          string
	Done           uint64
	Total          uint64
	BytesPerSecond uint64
	Source         string
	UpdatedAt      string
}

// diskSidecarJob is one parsed $LOCALMODELS_STATE/{speech,tts}/jobs/<model>.json record.
type diskSidecarJob struct {
	Model          string
	Kind           string
	Step           string
	DoneBytes      uint64
	TotalBytes     uint64
	BytesPerSecond uint64
	Source         string
	Connections    *uint64
	UpdatedAt      string
}

func isDiskIdentityFilename(name string) bool {
	return strings.HasSuffix(name, ".pid.identity.json") || strings.HasSuffix(name, ".identity.json")
}

func readRegularFileRetry(path string, maxBytes int64) ([]byte, error) {
	backoffs := []time.Duration{0, 15 * time.Millisecond, 30 * time.Millisecond}
	var lastErr error
	for attempt, wait := range backoffs {
		if wait > 0 {
			time.Sleep(wait)
		}
		info, statErr := os.Lstat(path)
		if statErr != nil {
			if errors.Is(statErr, fs.ErrNotExist) {
				return nil, statErr
			}
			lastErr = statErr
			if isTransientFileReadError(statErr) && attempt+1 < len(backoffs) {
				continue
			}
			return nil, statErr
		}
		if !info.Mode().IsRegular() {
			return nil, errDiskJobNotRegular
		}
		raw, readErr := readBounded(path, maxBytes+1)
		if readErr != nil {
			if errors.Is(readErr, fs.ErrNotExist) {
				return nil, readErr
			}
			lastErr = readErr
			if isTransientFileReadError(readErr) && attempt+1 < len(backoffs) {
				continue
			}
			return nil, readErr
		}
		if int64(len(raw)) > maxBytes {
			return nil, errDiskJobTooLarge
		}
		return raw, nil
	}
	return nil, lastErr
}

func decodeJSONFileRetry(path string, maxBytes int64, dst any) error {
	for attempt := range 2 {
		raw, err := readRegularFileRetry(path, maxBytes)
		if err != nil {
			return err
		}
		if unmarshalErr := json.Unmarshal(raw, dst); unmarshalErr != nil {
			if attempt == 0 {
				time.Sleep(20 * time.Millisecond)
				continue
			}
			return unmarshalErr
		}
		return nil
	}
	return errors.New("failed to decode job JSON file")
}

func hasNonNullJSON(raw json.RawMessage) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && !bytes.Equal(trimmed, []byte("null"))
}

func resolveDiskJobDirAndName(stateDir, namespace, modelID string) (jobsDir, safeName string, ok bool) {
	if strings.TrimSpace(stateDir) == "" || !ValidModelID(modelID) {
		return "", "", false
	}
	switch namespace {
	case "library", sidecarKindSpeech, sidecarKindTts:
	default:
		return "", "", false
	}
	safe := sanitizeModelFilename(modelID)
	if !isSafeJSONEntryName(safe+".json") || isDiskIdentityFilename(safe+".json") {
		return "", "", false
	}
	jobsDir = filepath.Join(filepath.Clean(stateDir), namespace, "jobs")
	return jobsDir, safe, true
}

func verifyDiskJobProcessAlive(jobsDir, safeName string, fallbackPID int) diskJobState {
	pidPath := filepath.Join(jobsDir, safeName+".pid")
	identPath := pidPath + ".identity.json"

	rawPID, pidErr := readRegularFileRetry(pidPath, maxDiskPIDBytes)
	if pidErr != nil {
		if !errors.Is(pidErr, fs.ErrNotExist) {
			return diskJobUnavailable
		}
		if fallbackPID > 1 {
			return checkBarePIDAlive(fallbackPID)
		}
		return diskJobInactive
	}
	pid, convErr := strconv.Atoi(strings.TrimSpace(string(rawPID)))
	if convErr != nil || pid <= 1 {
		return diskJobUnavailable
	}

	var ident diskProcessIdentity
	identErr := decodeJSONFileRetry(identPath, maxDiskIdentityBytes, &ident)
	if identErr != nil {
		if errors.Is(identErr, fs.ErrNotExist) {
			return checkBarePIDAlive(pid)
		}
		return diskJobUnavailable
	}
	if ident.PID != pid || ident.PGID <= 0 || strings.TrimSpace(ident.Started) == "" {
		return diskJobUnavailable
	}
	if ident.UID != currentProcessUID() {
		return diskJobInactive
	}
	current, inspected := inspectOSProcessIdentity(pid)
	if !inspected {
		return diskJobUnavailable
	}
	if current == nil {
		return diskJobInactive
	}
	if current.PID == ident.PID &&
		current.UID == ident.UID &&
		current.PGID == ident.PGID &&
		current.Started == ident.Started {
		return diskJobActive
	}
	return diskJobInactive
}

func checkBarePIDAlive(pid int) diskJobState {
	if pid <= 1 {
		return diskJobInactive
	}
	current, inspected := inspectOSProcessIdentity(pid)
	if !inspected {
		return diskJobUnavailable
	}
	if current == nil {
		return diskJobInactive
	}
	if current.UID != currentProcessUID() {
		return diskJobInactive
	}
	return diskJobActive
}

// readDiskLibraryJob reads one adopted LLM library job from
// $LOCALMODELS_STATE/library/jobs/<sanitized-model>.json and verifies its OS
// process identity without spawning Python.
func readDiskLibraryJob(stateDir, modelID string) (diskLibraryJob, diskJobState) {
	jobsDir, safeName, ok := resolveDiskJobDirAndName(stateDir, "library", modelID)
	if !ok {
		return diskLibraryJob{}, diskJobUnavailable
	}
	if dirInfo, err := os.Lstat(jobsDir); err != nil || !dirInfo.IsDir() {
		return diskLibraryJob{}, diskJobUnavailable
	}
	jobPath := filepath.Join(jobsDir, safeName+".json")
	var doc struct {
		Schema         string          `json:"schema"`
		Kind           string          `json:"kind"`
		Model          string          `json:"model"`
		Phase          string          `json:"phase"`
		Done           float64         `json:"done"`
		Total          float64         `json:"total"`
		BytesPerSecond float64         `json:"bytes_per_second"`
		Source         string          `json:"source"`
		UpdatedAt      string          `json:"updated_at"`
		Error          json.RawMessage `json:"error"`
		PID            int             `json:"pid"`
	}
	if err := decodeJSONFileRetry(jobPath, maxDiskJobBytes, &doc); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return diskLibraryJob{}, diskJobInactive
		}
		return diskLibraryJob{}, diskJobUnavailable
	}
	if doc.Schema != "" && doc.Schema != libraryJobSchema {
		return diskLibraryJob{}, diskJobUnavailable
	}
	if strings.TrimSpace(doc.Model) != modelID {
		return diskLibraryJob{}, diskJobUnavailable
	}
	if hasNonNullJSON(doc.Error) {
		return diskLibraryJob{}, diskJobInactive
	}
	kind := strings.TrimSpace(doc.Kind)
	if kind != "download" && kind != "load" {
		return diskLibraryJob{}, diskJobInactive
	}
	aliveState := verifyDiskJobProcessAlive(jobsDir, safeName, doc.PID)
	if aliveState != diskJobActive {
		return diskLibraryJob{}, aliveState
	}
	phase := strings.TrimSpace(doc.Phase)
	if kind == "download" && phase != "verify" {
		phase = "download"
	} else if kind == "load" && phase != "warm" {
		phase = "load"
	}
	return diskLibraryJob{
		Model:          modelID,
		Kind:           kind,
		Phase:          phase,
		Done:           bytesValue(doc.Done),
		Total:          bytesValue(doc.Total),
		BytesPerSecond: bytesValue(doc.BytesPerSecond),
		Source:         clip(strings.TrimSpace(doc.Source), 200),
		UpdatedAt:      strings.TrimSpace(doc.UpdatedAt),
	}, diskJobActive
}

// readDiskSidecarJob reads one adopted Speech or TTS job from
// $LOCALMODELS_STATE/{speech,tts}/jobs/<sanitized-model>.json and verifies its
// OS process identity without spawning Python.
func readDiskSidecarJob(stateDir, kind, modelID string) (diskSidecarJob, diskJobState) {
	if kind != sidecarKindSpeech && kind != sidecarKindTts {
		return diskSidecarJob{}, diskJobUnavailable
	}
	jobsDir, safeName, ok := resolveDiskJobDirAndName(stateDir, kind, modelID)
	if !ok {
		return diskSidecarJob{}, diskJobUnavailable
	}
	if dirInfo, err := os.Lstat(jobsDir); err != nil || !dirInfo.IsDir() {
		return diskSidecarJob{}, diskJobUnavailable
	}
	jobPath := filepath.Join(jobsDir, safeName+".json")
	var doc struct {
		Schema         string          `json:"schema"`
		Kind           string          `json:"kind"`
		Model          string          `json:"model"`
		Step           string          `json:"step"`
		DoneBytes      float64         `json:"done_bytes"`
		TotalBytes     float64         `json:"total_bytes"`
		BytesPerSecond float64         `json:"bytes_per_second"`
		Source         string          `json:"source"`
		Connections    *float64        `json:"connections"`
		UpdatedAt      string          `json:"updated_at"`
		Error          json.RawMessage `json:"error"`
		PID            int             `json:"pid"`
	}
	if err := decodeJSONFileRetry(jobPath, maxDiskJobBytes, &doc); err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return diskSidecarJob{}, diskJobInactive
		}
		return diskSidecarJob{}, diskJobUnavailable
	}
	expectedSchema := speechJobSchema
	if kind == sidecarKindTts {
		expectedSchema = ttsJobSchema
	}
	if doc.Schema != "" && doc.Schema != expectedSchema {
		return diskSidecarJob{}, diskJobUnavailable
	}
	if strings.TrimSpace(doc.Model) != modelID {
		return diskSidecarJob{}, diskJobUnavailable
	}
	if hasNonNullJSON(doc.Error) {
		return diskSidecarJob{}, diskJobInactive
	}
	jobKind := strings.TrimSpace(doc.Kind)
	if jobKind != "" && jobKind != "download" {
		return diskSidecarJob{}, diskJobInactive
	}
	aliveState := verifyDiskJobProcessAlive(jobsDir, safeName, doc.PID)
	if aliveState != diskJobActive {
		return diskSidecarJob{}, aliveState
	}
	step := strings.TrimSpace(doc.Step)
	if step != "verify" {
		step = "download"
	}
	return diskSidecarJob{
		Model:          modelID,
		Kind:           "download",
		Step:           step,
		DoneBytes:      bytesValue(doc.DoneBytes),
		TotalBytes:     bytesValue(doc.TotalBytes),
		BytesPerSecond: bytesValue(doc.BytesPerSecond),
		Source:         clip(strings.TrimSpace(doc.Source), 200),
		Connections:    counter(doc.Connections),
		UpdatedAt:      strings.TrimSpace(doc.UpdatedAt),
	}, diskJobActive
}

// hasAnyLiveSidecarDiskJob reports whether $LOCALMODELS_STATE/<kind>/jobs/
// contains any live (or unreadable) job file, signalling that live-HTTP-only
// refreshes should defer to a full catalog/disk Refresh.
func hasAnyLiveSidecarDiskJob(stateDir, kind string) bool {
	if strings.TrimSpace(stateDir) == "" || (kind != sidecarKindSpeech && kind != sidecarKindTts) {
		return false
	}
	jobsDir := filepath.Join(filepath.Clean(stateDir), kind, "jobs")
	dirInfo, statErr := os.Lstat(jobsDir)
	if statErr != nil {
		return !errors.Is(statErr, fs.ErrNotExist)
	}
	if !dirInfo.IsDir() {
		return true
	}
	entries, err := os.ReadDir(jobsDir)
	if err != nil {
		return !errors.Is(err, fs.ErrNotExist)
	}
	scanned := 0
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !isSafeJSONEntryName(name) || isDiskIdentityFilename(name) {
			continue
		}
		scanned++
		if scanned > maxDiskJobScanFiles {
			return true
		}
		path := filepath.Join(jobsDir, name)
		var doc struct {
			Model string          `json:"model"`
			Error json.RawMessage `json:"error"`
			PID   int             `json:"pid"`
		}
		if err := decodeJSONFileRetry(path, maxDiskJobBytes, &doc); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				continue
			}
			return true
		}
		if hasNonNullJSON(doc.Error) {
			continue
		}
		safeName := strings.TrimSuffix(name, ".json")
		if verifyDiskJobProcessAlive(jobsDir, safeName, doc.PID) != diskJobInactive {
			return true
		}
	}
	return false
}
