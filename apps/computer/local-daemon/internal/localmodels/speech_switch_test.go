package localmodels

import (
	"context"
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
	// Reloading the same model does not trigger an unnecessary unload.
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
