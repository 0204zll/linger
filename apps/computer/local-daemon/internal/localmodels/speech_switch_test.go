package localmodels

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestSpeechLibraryUnloadsBetweenDistinctModelSwitches(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("speech-status.json", map[string]any{
		"schema":       speechStatusSchema,
		"tool_version": "0.1.0.dev71",
		"observed_at":  "2026-12-01T08:00:00Z",
		"models":       []any{},
	})

	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	// Switching whisper -> sensevoice -> qwen3-asr must unload before each distinct model.
	for _, model := range []string{"whisper-large-v3-turbo", "sensevoice-small", "qwen3-asr-0.6b"} {
		refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: model}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("load %s failed: answered=%v refusal=%+v", model, answered, refusal)
		}
	}
	// Wait for the qwen3-asr load process to finish before testing an explicit reload.
	if err := lib.waitForActiveLoad(context.Background()); err != nil {
		t.Fatalf("waitForActiveLoad: %v", err)
	}
	// Reloading the same model after completion does not trigger an unnecessary unload.
	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "qwen3-asr-0.6b"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("reload qwen3-asr-0.6b failed: answered=%v refusal=%+v", answered, refusal)
	}

	raw, err := os.ReadFile(filepath.Join(fake.state, "calls.log"))
	if err != nil {
		t.Fatalf("read calls.log: %v", err)
	}
	var seq []string
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.HasPrefix(line, "speech load ") || strings.HasPrefix(line, "speech unload ") {
			fields := strings.Fields(line)
			if len(fields) >= 3 && fields[1] == "load" {
				seq = append(seq, "load:"+fields[2])
			} else if len(fields) >= 2 && fields[1] == "unload" {
				seq = append(seq, "unload")
			}
		}
	}
	want := []string{
		"load:whisper-large-v3-turbo",
		"unload",
		"load:sensevoice-small",
		"unload",
		"load:qwen3-asr-0.6b",
		"load:qwen3-asr-0.6b",
	}
	if strings.Join(seq, ",") != strings.Join(want, ",") {
		t.Fatalf("speech switch call sequence = %v, want %v", seq, want)
	}
}

func TestSpeechLibraryStopsSupersededInFlightLoadBeforeSwitching(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("speech-status.json", map[string]any{
		"schema":       speechStatusSchema,
		"tool_version": "0.1.0.dev71",
		"observed_at":  "2026-12-01T08:00:00Z",
		"models":       []any{},
	})
	if err := os.WriteFile(filepath.Join(fake.state, "speech-load-hold-model"), []byte("whisper-large-v3-turbo"), 0o600); err != nil {
		t.Fatalf("write hold file: %v", err)
	}

	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer lib.Close()

	// Start a slow load for whisper that stays alive after printing its first JSONL line.
	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "whisper-large-v3-turbo"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("load whisper failed: answered=%v refusal=%+v", answered, refusal)
	}

	lib.mu.Lock()
	firstLoad := lib.activeLoad
	lib.mu.Unlock()
	if firstLoad == nil {
		t.Fatalf("expected whisper load to remain tracked as activeLoad")
	}

	// Switching to qwen3-asr must terminate the superseded whisper load quickly instead of waiting 10s.
	start := time.Now()
	refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "qwen3-asr-0.6b"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("load qwen3-asr failed: answered=%v refusal=%+v", answered, refusal)
	}
	if elapsed := time.Since(start); elapsed > 4*time.Second {
		t.Fatalf("switching away from hung load took %v, expected immediate supersede", elapsed)
	}
	select {
	case <-firstLoad.done:
	default:
		t.Fatalf("expected superseded whisper load process to have exited")
	}
}

func speechCallSequence(t *testing.T, stateDir string) []string {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(stateDir, "calls.log"))
	if err != nil {
		t.Fatalf("read calls.log: %v", err)
	}
	var seq []string
	for _, line := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if strings.HasPrefix(line, "speech load ") || strings.HasPrefix(line, "speech unload ") {
			fields := strings.Fields(line)
			if len(fields) >= 3 && fields[1] == "load" {
				seq = append(seq, "load:"+fields[2])
			} else if len(fields) >= 2 && fields[1] == "unload" {
				seq = append(seq, "unload")
			}
		}
	}
	return seq
}

func TestSpeechLibraryCoalescesSameModelInFlightRetry(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("speech-status.json", map[string]any{
		"schema":       speechStatusSchema,
		"tool_version": "0.1.0.dev71",
		"observed_at":  "2026-12-01T08:00:00Z",
		"models":       []any{},
	})
	if err := os.WriteFile(filepath.Join(fake.state, "speech-load-hold-model"), []byte("whisper-large-v3-turbo"), 0o600); err != nil {
		t.Fatalf("write hold file: %v", err)
	}

	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer func() {
		lib.mu.Lock()
		active := lib.activeLoad
		lib.mu.Unlock()
		if active != nil && active.cmd != nil && active.cmd.Process != nil {
			_ = active.cmd.Process.Kill()
		}
		lib.Close()
	}()

	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "whisper-large-v3-turbo"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("first load whisper failed: answered=%v refusal=%+v", answered, refusal)
	}
	lib.mu.Lock()
	firstLoad := lib.activeLoad
	lib.mu.Unlock()
	if firstLoad == nil {
		t.Fatalf("expected whisper load to remain tracked")
	}

	// Retrying the same model while it is still loading must coalesce onto the in-flight load.
	refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "whisper-large-v3-turbo"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("retry load whisper failed: answered=%v refusal=%+v", answered, refusal)
	}
	select {
	case <-firstLoad.done:
		t.Fatalf("same-model retry must not kill the in-flight load")
	default:
	}
	lib.mu.Lock()
	currentLoad := lib.activeLoad
	lib.mu.Unlock()
	if currentLoad != firstLoad {
		t.Fatalf("expected activeLoad to remain the original in-flight process")
	}
	seq := speechCallSequence(t, fake.state)
	if len(seq) != 1 || seq[0] != "load:whisper-large-v3-turbo" {
		t.Fatalf("call sequence = %v, want single [load:whisper-large-v3-turbo]", seq)
	}
}

func TestSpeechLibraryUnloadFailureOrTimeoutAbortsSwitch(t *testing.T) {
	for _, tc := range []struct {
		name         string
		setup        func(state string)
		deadline     time.Duration
		wantAnswered bool
	}{
		{
			name: "unload timeout",
			setup: func(state string) {
				_ = os.WriteFile(filepath.Join(state, "speech-unload-start-delay-ms"), []byte("600"), 0o600)
			},
			deadline:     100 * time.Millisecond,
			wantAnswered: false,
		},
		{
			name: "unload error",
			setup: func(state string) {
				_ = os.WriteFile(filepath.Join(state, "speech-unload-exit"), []byte("1"), 0o600)
			},
			deadline:     5 * time.Second,
			wantAnswered: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fake := newFakeTool(t)
			fake.write("speech-status.json", map[string]any{
				"schema":       speechStatusSchema,
				"tool_version": "0.1.0.dev71",
				"observed_at":  "2026-12-01T08:00:00Z",
				"models":       []any{},
			})

			lib := NewSpeech(SpeechOptions{
				Tool:         &fake.tool,
				Environment:  fakeSpeechEnv(),
				JobDirectory: filepath.Join(t.TempDir(), "jobs"),
			})
			defer lib.Close()

			refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "whisper-large-v3-turbo"}, time.Now().Add(5*time.Second))
			if !answered || refusal != nil {
				t.Fatalf("initial load whisper failed: answered=%v refusal=%+v", answered, refusal)
			}
			// Wait for initial load process to finish before switching.
			if err := lib.waitForActiveLoad(context.Background()); err != nil {
				t.Fatalf("waitForActiveLoad: %v", err)
			}

			tc.setup(fake.state)
			refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "qwen3-asr-0.6b"}, time.Now().Add(tc.deadline))
			if answered != tc.wantAnswered {
				t.Fatalf("switch answered = %v, want %v (refusal=%+v)", answered, tc.wantAnswered, refusal)
			}
			if tc.wantAnswered && refusal == nil {
				t.Fatalf("expected refusal when unload failed")
			}
			seq := speechCallSequence(t, fake.state)
			for _, entry := range seq {
				if entry == "load:qwen3-asr-0.6b" {
					t.Fatalf("target model must not be loaded after unload failure/timeout: %v", seq)
				}
			}
			lib.mu.Lock()
			keptModel := lib.lastLoadedModel
			lib.mu.Unlock()
			if keptModel != "whisper-large-v3-turbo" {
				t.Fatalf("lastLoadedModel = %q, want whisper-large-v3-turbo preserved", keptModel)
			}
		})
	}
}

func TestSpeechLibraryEnsureSidecarDoesNotBlockSwitchAndExpiredSwitchDoesNotKill(t *testing.T) {
	fake := newFakeTool(t)
	fake.write("speech-status.json", map[string]any{
		"schema":       speechStatusSchema,
		"tool_version": "0.1.0.dev71",
		"observed_at":  "2026-12-01T08:00:00Z",
		"models":       []any{},
	})
	if err := os.WriteFile(filepath.Join(fake.state, "speech-load-hold-model"), []byte("whisper-large-v3-turbo"), 0o600); err != nil {
		t.Fatalf("write hold file: %v", err)
	}

	lib := NewSpeech(SpeechOptions{
		Tool:         &fake.tool,
		Environment:  fakeSpeechEnv(),
		JobDirectory: filepath.Join(t.TempDir(), "jobs"),
	})
	defer func() {
		lib.mu.Lock()
		active := lib.activeLoad
		lib.mu.Unlock()
		if active != nil && active.cmd != nil && active.cmd.Process != nil {
			_ = active.cmd.Process.Kill()
		}
		lib.Close()
	}()

	refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "whisper-large-v3-turbo"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("load whisper failed: answered=%v refusal=%+v", answered, refusal)
	}
	lib.mu.Lock()
	firstLoad := lib.activeLoad
	lib.mu.Unlock()
	if firstLoad == nil {
		t.Fatalf("expected whisper load in flight")
	}

	// Timing 1: transcription waiting in ensureSidecar cancels first; in-flight load A must stay alive.
	transcribeCtx, cancelTranscribe := context.WithCancel(context.Background())
	ensureDone := make(chan error, 1)
	go func() {
		_, _, err := lib.ensureSidecar(transcribeCtx, false)
		ensureDone <- err
	}()
	time.Sleep(30 * time.Millisecond)

	// Timing 2: an already-expired switch arrives while ensureSidecar waits on A; it must return promptly without killing A.
	expiredStart := time.Now()
	refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "qwen3-asr-0.6b"}, time.Now().Add(-10*time.Millisecond))
	if answered || refusal != nil {
		t.Fatalf("expired switch = (answered=%v, refusal=%+v), want (false, nil)", answered, refusal)
	}
	if elapsed := time.Since(expiredStart); elapsed > 200*time.Millisecond {
		t.Fatalf("expired switch blocked for %v behind ensureSidecar", elapsed)
	}
	select {
	case <-firstLoad.done:
		t.Fatalf("expired switch must not kill active load A")
	default:
	}

	cancelTranscribe()
	select {
	case err := <-ensureDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("canceled ensureSidecar err = %v, want context.Canceled", err)
		}
	case <-time.After(time.Second):
		t.Fatalf("ensureSidecar did not unwind on context cancel")
	}

	// Now start another ensureSidecar waiting on A, and issue a valid switch to B:
	// switch B must not be blocked by ensureSidecar holding startMu.
	transcribeCtx2, cancelTranscribe2 := context.WithCancel(context.Background())
	defer cancelTranscribe2()
	go func() {
		_, _, _ = lib.ensureSidecar(transcribeCtx2, false)
	}()
	time.Sleep(30 * time.Millisecond)

	switchStart := time.Now()
	refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "qwen3-asr-0.6b"}, time.Now().Add(5*time.Second))
	if !answered || refusal != nil {
		t.Fatalf("valid switch while ensureSidecar waits failed: answered=%v refusal=%+v", answered, refusal)
	}
	if elapsed := time.Since(switchStart); elapsed > 3*time.Second {
		t.Fatalf("switch B took %v while ensureSidecar waited on A", elapsed)
	}
	select {
	case <-firstLoad.done:
	default:
		t.Fatalf("expected valid switch B to terminate superseded load A")
	}
}

func TestSpeechLibraryUnloadsAfterSlowStartDeadlineMissAndOnUseGPUToggle(t *testing.T) {
	t.Run("slow-start deadline miss still unloads before next model", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("speech-status.json", map[string]any{
			"schema":       speechStatusSchema,
			"tool_version": "0.1.0.dev71",
			"observed_at":  "2026-12-01T08:00:00Z",
			"models":       []any{},
		})
		if err := os.WriteFile(filepath.Join(fake.state, "speech-load-start-delay-ms"), []byte("250"), 0o600); err != nil {
			t.Fatalf("write start delay: %v", err)
		}

		lib := NewSpeech(SpeechOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		})
		defer lib.Close()

		// First load spawns the process but misses the short first-line deadline.
		refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "whisper-large-v3-turbo"}, time.Now().Add(40*time.Millisecond))
		if answered || refusal != nil {
			t.Fatalf("slow-start load = (answered=%v, refusal=%+v), want (false, nil)", answered, refusal)
		}
		if err := lib.waitForActiveLoad(context.Background()); err != nil {
			t.Fatalf("waitForActiveLoad: %v", err)
		}
		_ = os.Remove(filepath.Join(fake.state, "speech-load-start-delay-ms"))

		// Switching to qwen3-asr must still unload whisper even though the first Act returned unanswered.
		refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "qwen3-asr-0.6b"}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("switch to qwen3-asr failed: answered=%v refusal=%+v", answered, refusal)
		}
		seq := speechCallSequence(t, fake.state)
		want := []string{"load:whisper-large-v3-turbo", "unload", "load:qwen3-asr-0.6b"}
		if strings.Join(seq, ",") != strings.Join(want, ",") {
			t.Fatalf("call sequence = %v, want %v", seq, want)
		}
	})

	t.Run("same-model useGPU toggle kills old load and unloads before reload", func(t *testing.T) {
		fake := newFakeTool(t)
		fake.write("speech-status.json", map[string]any{
			"schema":       speechStatusSchema,
			"tool_version": "0.1.0.dev71",
			"observed_at":  "2026-12-01T08:00:00Z",
			"models":       []any{},
		})
		if err := os.WriteFile(filepath.Join(fake.state, "speech-load-hold-model"), []byte("whisper-large-v3-turbo"), 0o600); err != nil {
			t.Fatalf("write hold file: %v", err)
		}

		lib := NewSpeech(SpeechOptions{
			Tool:         &fake.tool,
			Environment:  fakeSpeechEnv(),
			JobDirectory: filepath.Join(t.TempDir(), "jobs"),
		})
		defer func() {
			lib.mu.Lock()
			active := lib.activeLoad
			lib.mu.Unlock()
			if active != nil && active.cmd != nil && active.cmd.Process != nil {
				_ = active.cmd.Process.Kill()
			}
			lib.Close()
		}()

		gpuOn := true
		refusal, answered := lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "whisper-large-v3-turbo", UseGPU: &gpuOn}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("initial gpu load failed: answered=%v refusal=%+v", answered, refusal)
		}
		lib.mu.Lock()
		firstLoad := lib.activeLoad
		lib.mu.Unlock()
		if firstLoad == nil {
			t.Fatalf("expected initial gpu load in flight")
		}

		gpuOff := false
		refusal, answered = lib.Act(context.Background(), SpeechAction{Name: SpeechActionLoad, Model: "whisper-large-v3-turbo", UseGPU: &gpuOff}, time.Now().Add(5*time.Second))
		if !answered || refusal != nil {
			t.Fatalf("cpu toggle load failed: answered=%v refusal=%+v", answered, refusal)
		}
		select {
		case <-firstLoad.done:
		default:
			t.Fatalf("expected gpu load to be terminated on useGPU toggle")
		}
		seq := speechCallSequence(t, fake.state)
		want := []string{"load:whisper-large-v3-turbo", "unload", "load:whisper-large-v3-turbo"}
		if strings.Join(seq, ",") != strings.Join(want, ",") {
			t.Fatalf("call sequence = %v, want %v", seq, want)
		}
	})
}
