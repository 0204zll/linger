package localmodels

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"testing"
	"time"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func writeDiskJobFiles(
	t *testing.T,
	stateDir string,
	namespace string,
	modelID string,
	jobDoc map[string]any,
	pid int,
	ident *diskProcessIdentity,
) {
	t.Helper()
	jobsDir := filepath.Join(stateDir, namespace, "jobs")
	if err := os.MkdirAll(jobsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	safe := sanitizeModelFilename(modelID)
	rawJob, err := json.Marshal(jobDoc)
	if err != nil {
		t.Fatal(err)
	}
	if err := writeFileAtomic(jobsDir, safe+".json", rawJob); err != nil {
		t.Fatal(err)
	}
	if pid > 0 {
		if err := writeFileAtomic(jobsDir, safe+".pid", []byte(strconv.Itoa(pid)+"\n")); err != nil {
			t.Fatal(err)
		}
	}
	if ident != nil {
		rawIdent, err := json.Marshal(ident)
		if err != nil {
			t.Fatal(err)
		}
		if err := writeFileAtomic(jobsDir, safe+".pid.identity.json", rawIdent); err != nil {
			t.Fatal(err)
		}
	}
}

func currentTestProcessIdentity(t *testing.T) *diskProcessIdentity {
	t.Helper()
	ident, ok := inspectOSProcessIdentity(os.Getpid())
	if !ok || ident == nil {
		t.Fatalf("inspectOSProcessIdentity(os.Getpid()) failed on %s", runtime.GOOS)
	}
	return ident
}

func exitedChildPID(t *testing.T) int {
	t.Helper()
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		cmd = exec.Command("cmd", "/c", "exit", "0")
	} else {
		cmd = exec.Command("/bin/sh", "-c", "exit 0")
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start short-lived child: %v", err)
	}
	pid := cmd.Process.Pid
	if err := cmd.Wait(); err != nil {
		t.Fatalf("wait short-lived child: %v", err)
	}
	return pid
}

func TestReadDiskLibraryJobStates(t *testing.T) {
	stateDir := t.TempDir()
	selfPID := os.Getpid()
	selfIdent := currentTestProcessIdentity(t)

	// 1. Live job with matching PID + identity receipt.
	writeDiskJobFiles(t, stateDir, "library", testModel, map[string]any{
		"schema":           libraryJobSchema,
		"kind":             "download",
		"model":            testModel,
		"phase":            "download",
		"done":             400,
		"total":            1000,
		"bytes_per_second": 50,
		"source":           "modelscope",
		"updated_at":       "2026-12-04T00:00:00Z",
		"error":            nil,
		"pid":              selfPID,
	}, selfPID, selfIdent)

	job, st := readDiskLibraryJob(stateDir, testModel)
	if st != diskJobActive || job.Kind != "download" || job.Phase != "download" || job.Done != 400 || job.Total != 1000 || job.BytesPerSecond != 50 || job.Source != "modelscope" {
		t.Fatalf("expected active disk library job with source, got state=%v job=%+v", st, job)
	}

	// 2. Bare .pid without identity receipt is still active for current user PID.
	safe := sanitizeModelFilename(testModel)
	identPath := filepath.Join(stateDir, "library", "jobs", safe+".pid.identity.json")
	if err := os.Remove(identPath); err != nil {
		t.Fatal(err)
	}
	if _, st := readDiskLibraryJob(stateDir, testModel); st != diskJobActive {
		t.Fatalf("expected active state with bare live PID, got %v", st)
	}

	// 3. Mismatched start token (PID reuse) classifies as inactive.
	reusedIdent := *selfIdent
	reusedIdent.Started += "-reused"
	writeDiskJobFiles(t, stateDir, "library", testModel, map[string]any{
		"schema": libraryJobSchema,
		"kind":   "download",
		"model":  testModel,
		"phase":  "download",
		"done":   400,
		"total":  1000,
		"pid":    selfPID,
	}, selfPID, &reusedIdent)
	if _, st := readDiskLibraryJob(stateDir, testModel); st != diskJobInactive {
		t.Fatalf("expected inactive state on PID reuse mismatch, got %v", st)
	}

	// 4. Exited child PID classifies as inactive.
	deadPID := exitedChildPID(t)
	writeDiskJobFiles(t, stateDir, "library", testModel, map[string]any{
		"schema": libraryJobSchema,
		"kind":   "download",
		"model":  testModel,
		"phase":  "download",
		"done":   400,
		"total":  1000,
		"pid":    deadPID,
	}, deadPID, nil)
	if err := os.Remove(identPath); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	if _, st := readDiskLibraryJob(stateDir, testModel); st != diskJobInactive {
		t.Fatalf("expected inactive state for exited PID %d, got %v", deadPID, st)
	}

	// 5. Recorded error field classifies as inactive (triggering authoritative Refresh).
	writeDiskJobFiles(t, stateDir, "library", testModel, map[string]any{
		"schema": libraryJobSchema,
		"kind":   "download",
		"model":  testModel,
		"phase":  "download",
		"error":  map[string]any{"code": "DOWNLOAD_FAILED", "message": "disk full"},
		"pid":    selfPID,
	}, selfPID, selfIdent)
	if _, st := readDiskLibraryJob(stateDir, testModel); st != diskJobInactive {
		t.Fatalf("expected inactive state when error is set, got %v", st)
	}

	// 6. Missing job file classifies as inactive.
	if err := os.Remove(filepath.Join(stateDir, "library", "jobs", safe+".json")); err != nil {
		t.Fatal(err)
	}
	if _, st := readDiskLibraryJob(stateDir, testModel); st != diskJobInactive {
		t.Fatalf("expected inactive state when job JSON is missing, got %v", st)
	}

	// 7. Malformed JSON classifies as unavailable.
	if err := os.WriteFile(filepath.Join(stateDir, "library", "jobs", safe+".json"), []byte("{truncated"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, st := readDiskLibraryJob(stateDir, testModel); st != diskJobUnavailable {
		t.Fatalf("expected unavailable state on malformed JSON, got %v", st)
	}

	// 8. Traversal / invalid model ID fails closed as unavailable.
	if _, st := readDiskLibraryJob(stateDir, "../escape"); st != diskJobUnavailable {
		t.Fatalf("expected unavailable state on invalid model ID, got %v", st)
	}

	// 9. Symlinked job file, PID file, and jobs directory fail closed as unavailable.
	if runtime.GOOS != "windows" {
		symState := t.TempDir()
		jobsDir := filepath.Join(symState, "library", "jobs")
		if err := os.MkdirAll(jobsDir, 0o700); err != nil {
			t.Fatal(err)
		}
		targetFile := filepath.Join(symState, "target.json")
		if err := os.WriteFile(targetFile, []byte(`{"schema":"localmodels.library-job/v1","kind":"download","model":"`+testModel+`"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(targetFile, filepath.Join(jobsDir, safe+".json")); err != nil {
			t.Fatal(err)
		}
		if _, st := readDiskLibraryJob(symState, testModel); st != diskJobUnavailable {
			t.Fatalf("expected symlinked job file to be rejected, got %v", st)
		}

		symDirState := t.TempDir()
		if err := os.MkdirAll(filepath.Join(symDirState, "library"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(jobsDir, filepath.Join(symDirState, "library", "jobs")); err != nil {
			t.Fatal(err)
		}
		if _, st := readDiskLibraryJob(symDirState, testModel); st != diskJobUnavailable {
			t.Fatalf("expected symlinked jobs dir to be rejected, got %v", st)
		}
	}
}

func TestHasAnyLiveSidecarDiskJobSkipsIdentityFiles(t *testing.T) {
	stateDir := t.TempDir()
	jobsDir := filepath.Join(stateDir, sidecarKindSpeech, "jobs")
	if err := os.MkdirAll(jobsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Only an identity receipt exists (ends in .json) -> must be skipped.
	if err := os.WriteFile(filepath.Join(jobsDir, "orphan-model.pid.identity.json"), []byte(`{"pid":1}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if hasAnyLiveSidecarDiskJob(stateDir, sidecarKindSpeech) {
		t.Fatalf("expected identity receipt file alone not to report a live disk job")
	}

	// Dead PID job -> not live.
	deadPID := exitedChildPID(t)
	writeDiskJobFiles(t, stateDir, sidecarKindSpeech, "sensevoice-small", map[string]any{
		"schema": speechJobSchema,
		"kind":   "download",
		"model":  "sensevoice-small",
		"step":   "download",
		"pid":    deadPID,
	}, deadPID, nil)
	if hasAnyLiveSidecarDiskJob(stateDir, sidecarKindSpeech) {
		t.Fatalf("expected dead-PID job not to report live")
	}

	// Live PID job -> live.
	selfPID := os.Getpid()
	selfIdent := currentTestProcessIdentity(t)
	writeDiskJobFiles(t, stateDir, sidecarKindSpeech, "sensevoice-small", map[string]any{
		"schema": speechJobSchema,
		"kind":   "download",
		"model":  "sensevoice-small",
		"step":   "download",
		"pid":    selfPID,
	}, selfPID, selfIdent)
	if !hasAnyLiveSidecarDiskJob(stateDir, sidecarKindSpeech) {
		t.Fatalf("expected live-PID job to report live")
	}
}

func TestLibraryPollAdoptedWatchesDiskJobWithZeroPythonForks(t *testing.T) {
	fake := newFakeTool(t)
	selfPID := os.Getpid()
	selfIdent := currentTestProcessIdentity(t)

	downloading := model(testModel, "downloading")
	downloading["download"] = map[string]any{"step": "download", "done_bytes": 100, "total_bytes": 1000, "bytes_per_second": 10}
	fake.write("status.json", status(downloading))

	writeDiskJobFiles(t, fake.state, "library", testModel, map[string]any{
		"schema":           libraryJobSchema,
		"kind":             "download",
		"model":            testModel,
		"phase":            "download",
		"done":             250,
		"total":            1000,
		"bytes_per_second": 50,
		"source":           "huggingface",
		"updated_at":       "2026-12-04T00:00:01Z",
		"pid":              selfPID,
	}, selfPID, selfIdent)

	var pubMu sync.Mutex
	var published []wire.LocalModelsSnapshot
	lib := New(Options{
		Tool:             &fake.tool,
		Environment:      fakeSpeechEnv(),
		JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
		ProgressInterval: 20 * time.Millisecond,
		Publish: func(s wire.LocalModelsSnapshot) {
			pubMu.Lock()
			published = append(published, s)
			pubMu.Unlock()
		},
	})
	defer lib.Close()

	// Initial Refresh adopts the downloading job and starts pollAdopted.
	initial := lib.Refresh(context.Background())
	if !initial.Available || len(initial.Models) != 1 || initial.Models[0].State != "downloading" {
		t.Fatalf("expected initial downloading state, got %+v", initial)
	}
	beforeCalls := len(nonEmptyCalls(fake.calls()))

	// Tick 1: progress advances from 100 -> 250 with source forwarded and 0 Python calls.
	waitFor(t, "library disk progress 250 with huggingface source", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		for _, snap := range published {
			if len(snap.Models) == 1 && snap.Models[0].Download != nil &&
				snap.Models[0].Download.DoneBytes == 250 && snap.Models[0].Download.Source == "huggingface" {
				return true
			}
		}
		return false
	})

	// Tick 1b: source switches on disk from huggingface -> modelscope at same counters.
	writeDiskJobFiles(t, fake.state, "library", testModel, map[string]any{
		"schema":           libraryJobSchema,
		"kind":             "download",
		"model":            testModel,
		"phase":            "download",
		"done":             250,
		"total":            1000,
		"bytes_per_second": 50,
		"source":           "modelscope",
		"updated_at":       "2026-12-04T00:00:01Z",
		"pid":              selfPID,
	}, selfPID, selfIdent)

	waitFor(t, "library disk source switch to modelscope", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		for _, snap := range published {
			if len(snap.Models) == 1 && snap.Models[0].Download != nil &&
				snap.Models[0].Download.DoneBytes == 250 && snap.Models[0].Download.Source == "modelscope" {
				return true
			}
		}
		return false
	})

	// Tick 2: advance on disk to 700 and transition download -> verify.
	writeDiskJobFiles(t, fake.state, "library", testModel, map[string]any{
		"schema":           libraryJobSchema,
		"kind":             "download",
		"model":            testModel,
		"phase":            "verify",
		"done":             700,
		"total":            1000,
		"bytes_per_second": 0,
		"updated_at":       "2026-12-04T00:00:02Z",
		"pid":              selfPID,
	}, selfPID, selfIdent)

	waitFor(t, "library disk verify progress 700", func() bool {
		pubMu.Lock()
		defer pubMu.Unlock()
		for _, snap := range published {
			if len(snap.Models) == 1 && snap.Models[0].Download != nil &&
				snap.Models[0].Download.Step == "verify" && snap.Models[0].Download.DoneBytes == 700 {
				return true
			}
		}
		return false
	})

	if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
		t.Fatalf("expected 0 Python status polls while disk job was active, got calls=%v", fake.calls()[beforeCalls:])
	}

	// Job finishes on disk: update status.json to idle and remove the job file.
	fake.write("status.json", status(model(testModel, "idle")))
	safe := sanitizeModelFilename(testModel)
	if err := os.Remove(filepath.Join(fake.state, "library", "jobs", safe+".json")); err != nil {
		t.Fatal(err)
	}

	waitFor(t, "library final reconciliation to idle", func() bool {
		snap := lib.Snapshot()
		return snap != nil && snap.Available && len(snap.Models) == 1 && snap.Models[0].State == "idle"
	})

	// Exactly 1 authoritative final Refresh after completion.
	extraCalls := nonEmptyCalls(fake.calls())[beforeCalls:]
	if len(extraCalls) != 1 {
		t.Fatalf("expected exactly 1 final authoritative Refresh call after disk job finished, got %d: %v", len(extraCalls), extraCalls)
	}
}

func TestSpeechAndTtsPollAdoptedWatchDiskDownloadWithZeroPythonForks(t *testing.T) {
	t.Run("speech", func(t *testing.T) {
		fake := newFakeTool(t)
		selfPID := os.Getpid()
		selfIdent := currentTestProcessIdentity(t)

		doc := speechCatalogStatusDoc("", "", "stopped", nil)
		models := doc["models"].([]any)
		first := models[0].(map[string]any)
		first["state"] = "downloading"
		first["download"] = map[string]any{"step": "download", "done_bytes": 100, "total_bytes": 1000, "bytes_per_second": 10}
		fake.write("speech-status.json", doc)

		writeDiskJobFiles(t, fake.state, sidecarKindSpeech, "sensevoice-small", map[string]any{
			"schema":           speechJobSchema,
			"kind":             "download",
			"model":            "sensevoice-small",
			"step":             "download",
			"done_bytes":       400,
			"total_bytes":      1000,
			"bytes_per_second": 80,
			"source":           "huggingface",
			"connections":      4,
			"updated_at":       "2026-12-04T00:00:01Z",
			"pid":              selfPID,
		}, selfPID, selfIdent)

		var pubMu sync.Mutex
		var published []wire.LocalSpeechSnapshot
		lib := NewSpeech(SpeechOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 20 * time.Millisecond,
			Publish: func(s wire.LocalSpeechSnapshot) {
				pubMu.Lock()
				published = append(published, s)
				pubMu.Unlock()
			},
		})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if !initial.Available || initial.Models[0].State != "downloading" {
			t.Fatalf("expected initial speech downloading state, got %+v", initial)
		}
		beforeCalls := len(nonEmptyCalls(fake.calls()))

		waitFor(t, "speech disk download progress 400", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, snap := range published {
				if len(snap.Models) > 0 && snap.Models[0].Download != nil && snap.Models[0].Download.DoneBytes == 400 {
					return true
				}
			}
			return false
		})

		writeDiskJobFiles(t, fake.state, sidecarKindSpeech, "sensevoice-small", map[string]any{
			"schema":           speechJobSchema,
			"kind":             "download",
			"model":            "sensevoice-small",
			"step":             "verify",
			"done_bytes":       1000,
			"total_bytes":      1000,
			"bytes_per_second": 0,
			"updated_at":       "2026-12-04T00:00:02Z",
			"pid":              selfPID,
		}, selfPID, selfIdent)

		waitFor(t, "speech disk verify step", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, snap := range published {
				if len(snap.Models) > 0 && snap.Models[0].Download != nil && snap.Models[0].Download.Step == "verify" {
					return true
				}
			}
			return false
		})

		if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
			t.Fatalf("expected 0 Python status polls during active speech disk download, got %v", fake.calls()[beforeCalls:])
		}

		// Simulate PID exit -> triggers single final authoritative Refresh.
		fake.write("speech-status.json", speechCatalogStatusDoc("", "", "stopped", nil))
		deadPID := exitedChildPID(t)
		writeDiskJobFiles(t, fake.state, sidecarKindSpeech, "sensevoice-small", map[string]any{
			"schema":     speechJobSchema,
			"kind":       "download",
			"model":      "sensevoice-small",
			"step":       "verify",
			"done_bytes": 1000,
			"pid":        deadPID,
		}, deadPID, nil)
		safe := sanitizeModelFilename("sensevoice-small")
		_ = os.Remove(filepath.Join(fake.state, sidecarKindSpeech, "jobs", safe+".pid.identity.json"))

		waitFor(t, "speech final reconciliation to idle", func() bool {
			snap := speechSnapshot(lib)
			return snap.Available && len(snap.Models) > 0 && snap.Models[0].State == "idle"
		})

		extraCalls := nonEmptyCalls(fake.calls())[beforeCalls:]
		if len(extraCalls) != 1 {
			t.Fatalf("expected exactly 1 final authoritative Refresh for speech, got %d: %v", len(extraCalls), extraCalls)
		}
	})

	t.Run("tts", func(t *testing.T) {
		fake := newFakeTool(t)
		selfPID := os.Getpid()
		selfIdent := currentTestProcessIdentity(t)

		doc := ttsCatalogStatusDoc("", "", "stopped", nil)
		models := doc["models"].([]any)
		first := models[0].(map[string]any)
		first["state"] = "downloading"
		first["download"] = map[string]any{"step": "download", "done_bytes": 100, "total_bytes": 1000, "bytes_per_second": 10}
		fake.write("tts-status.json", doc)

		writeDiskJobFiles(t, fake.state, sidecarKindTts, "kokoro-v1.1-zh", map[string]any{
			"schema":           ttsJobSchema,
			"kind":             "download",
			"model":            "kokoro-v1.1-zh",
			"step":             "download",
			"done_bytes":       500,
			"total_bytes":      1000,
			"bytes_per_second": 100,
			"source":           "modelscope",
			"connections":      4,
			"updated_at":       "2026-12-04T00:00:01Z",
			"pid":              selfPID,
		}, selfPID, selfIdent)

		var pubMu sync.Mutex
		var published []wire.LocalTtsSnapshot
		lib := NewTts(TtsOptions{
			Tool:             &fake.tool,
			Environment:      fakeSpeechEnv(),
			JobDirectory:     filepath.Join(t.TempDir(), "jobs"),
			ProgressInterval: 20 * time.Millisecond,
			Publish: func(s wire.LocalTtsSnapshot) {
				pubMu.Lock()
				published = append(published, s)
				pubMu.Unlock()
			},
		})
		defer lib.Close()

		initial := lib.Refresh(context.Background())
		if !initial.Available || initial.Models[0].State != "downloading" {
			t.Fatalf("expected initial TTS downloading state, got %+v", initial)
		}
		beforeCalls := len(nonEmptyCalls(fake.calls()))

		waitFor(t, "TTS disk download progress 500", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, snap := range published {
				if len(snap.Models) > 0 && snap.Models[0].Download != nil && snap.Models[0].Download.DoneBytes == 500 {
					return true
				}
			}
			return false
		})

		writeDiskJobFiles(t, fake.state, sidecarKindTts, "kokoro-v1.1-zh", map[string]any{
			"schema":           ttsJobSchema,
			"kind":             "download",
			"model":            "kokoro-v1.1-zh",
			"step":             "verify",
			"done_bytes":       1000,
			"total_bytes":      1000,
			"bytes_per_second": 0,
			"updated_at":       "2026-12-04T00:00:02Z",
			"pid":              selfPID,
		}, selfPID, selfIdent)

		waitFor(t, "TTS disk verify step", func() bool {
			pubMu.Lock()
			defer pubMu.Unlock()
			for _, snap := range published {
				if len(snap.Models) > 0 && snap.Models[0].Download != nil && snap.Models[0].Download.Step == "verify" {
					return true
				}
			}
			return false
		})

		if after := len(nonEmptyCalls(fake.calls())); after != beforeCalls {
			t.Fatalf("expected 0 Python status polls during active TTS disk download, got %v", fake.calls()[beforeCalls:])
		}

		// Delete job file -> triggers single final authoritative Refresh.
		fake.write("tts-status.json", ttsCatalogStatusDoc("", "", "stopped", nil))
		safe := sanitizeModelFilename("kokoro-v1.1-zh")
		if err := os.Remove(filepath.Join(fake.state, sidecarKindTts, "jobs", safe+".json")); err != nil {
			t.Fatal(err)
		}

		waitFor(t, "TTS final reconciliation to idle", func() bool {
			snap := ttsSnapshot(lib)
			return snap.Available && len(snap.Models) > 0 && snap.Models[0].State == "idle"
		})

		extraCalls := nonEmptyCalls(fake.calls())[beforeCalls:]
		if len(extraCalls) != 1 {
			t.Fatalf("expected exactly 1 final authoritative Refresh for TTS, got %d: %v", len(extraCalls), extraCalls)
		}
	})
}

func TestApplyDiskAdoptedJobsIgnoresTerminalAndSupervisedModels(t *testing.T) {
	now := time.Now()

	// Library: loaded model with Endpoint must never be reverted to downloading/loading.
	libSnap := &wire.LocalModelsSnapshot{
		Available: true,
		Models: []wire.LocalModel{
			{
				ID:       testModel,
				State:    "loaded",
				Endpoint: &wire.LocalModelEndpoint{BaseURL: "http://127.0.0.1:18080/v1"},
			},
		},
	}
	changed, _ := applyDiskLibraryJob(libSnap, diskLibraryJob{
		Model: testModel, Kind: "download", Phase: "download", Done: 500, Total: 1000,
	})
	if changed || libSnap.Models[0].State != "loaded" || libSnap.Models[0].Endpoint == nil {
		t.Fatalf("applyDiskLibraryJob mutated terminal loaded model: changed=%v model=%+v", changed, libSnap.Models[0])
	}

	// A disk record can arrive after a generation probe finishes but before
	// its refresh replaces the probing overlay.
	probing := true
	libSnap.Models[0] = wire.LocalModel{ID: testModel, State: "loading", ConcurrencyProbing: &probing}
	changed, _ = applyDiskLibraryJob(libSnap, diskLibraryJob{Model: testModel, Kind: "load"})
	if changed || libSnap.Models[0].ConcurrencyProbing == nil {
		t.Fatalf("applyDiskLibraryJob replaced the probe overlay: changed=%v model=%+v", changed, libSnap.Models[0])
	}

	// Speech: idle model and supervised downloading model must both be skipped.
	speechSnap := &wire.LocalSpeechSnapshot{
		Available: true,
		Models: []wire.LocalSpeechModel{
			{ID: "sensevoice-small", State: "idle"},
			{ID: "whisper-large-v3-turbo", State: "downloading", Download: &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 100, TotalBytes: 1000}},
		},
	}
	changed, _ = applyDiskSpeechJobs(speechSnap, []diskSidecarJob{
		{Model: "sensevoice-small", Kind: "download", Step: "download", DoneBytes: 500, TotalBytes: 1000},
		{Model: "whisper-large-v3-turbo", Kind: "download", Step: "download", DoneBytes: 900, TotalBytes: 1000},
	}, map[string]int{"whisper-large-v3-turbo": 1}, now)
	if changed || speechSnap.Models[0].State != "idle" || speechSnap.Models[1].Download.DoneBytes != 100 {
		t.Fatalf("applyDiskSpeechJobs mutated terminal/supervised model: changed=%v models=%+v", changed, speechSnap.Models)
	}

	// TTS: idle model and supervised downloading model must both be skipped.
	ttsSnap := &wire.LocalTtsSnapshot{
		Available: true,
		Models: []wire.LocalTtsModel{
			{ID: "kokoro-v1.1-zh", State: "idle"},
			{ID: "kokoro-v1.0-en", State: "downloading", Download: &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 100, TotalBytes: 1000}},
		},
	}
	changed, _ = applyDiskTtsJobs(ttsSnap, []diskSidecarJob{
		{Model: "kokoro-v1.1-zh", Kind: "download", Step: "download", DoneBytes: 500, TotalBytes: 1000},
		{Model: "kokoro-v1.0-en", Kind: "download", Step: "download", DoneBytes: 900, TotalBytes: 1000},
	}, map[string]int{"kokoro-v1.0-en": 1}, now)
	if changed || ttsSnap.Models[0].State != "idle" || ttsSnap.Models[1].Download.DoneBytes != 100 {
		t.Fatalf("applyDiskTtsJobs mutated terminal/supervised model: changed=%v models=%+v", changed, ttsSnap.Models)
	}
}
