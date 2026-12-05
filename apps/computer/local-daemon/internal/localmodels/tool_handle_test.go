package localmodels

import (
	"fmt"
	"sync"
	"testing"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestToolHandleConcurrentAccessAndImmutability(t *testing.T) {
	initial := &Tool{
		Python:          "/kits/v1/python",
		ModuleDirectory: "/kits/v1/modules",
		StateDirectory:  "/state",
		BaseDirectory:   "/models",
	}
	handle := NewToolHandleWithOrigin(initial, KitOriginBundled)
	if handle.Generation() != 1 || handle.ActiveOrigin() != KitOriginBundled {
		t.Fatalf("unexpected initial state: gen=%d origin=%q", handle.Generation(), handle.ActiveOrigin())
	}

	// Mutating the original or returned Tool must not mutate handle's snapshot.
	initial.Python = "/mutated/original"
	snap := handle.Current()
	if snap == nil || snap.Python != "/kits/v1/python" {
		t.Fatalf("handle snapshot mutated through input pointer: %+v", snap)
	}
	snap.Python = "/mutated/snapshot"
	if again := handle.Current(); again == nil || again.Python != "/kits/v1/python" {
		t.Fatalf("handle snapshot mutated through returned pointer: %+v", again)
	}

	var wg sync.WaitGroup
	for writer := range 4 {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := range 200 {
				origin := KitOriginActive
				if i%2 == 0 {
					origin = KitOriginBundled
				}
				handle.SwapWithOrigin(&Tool{
					Python:          fmt.Sprintf("/kits/w%d-%d/python", id, i),
					ModuleDirectory: fmt.Sprintf("/kits/w%d-%d/modules", id, i),
					StateDirectory:  "/state",
					BaseDirectory:   "/models",
				}, origin)
			}
		}(writer)
	}
	for range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range 400 {
				cur := handle.Current()
				if cur == nil {
					t.Errorf("expected non-nil tool during concurrent swaps")
					return
				}
				if cur.StateDirectory != "/state" || cur.BaseDirectory != "/models" {
					t.Errorf("corrupted tool snapshot: %+v", cur)
					return
				}
				_ = handle.ActiveOrigin()
				_ = handle.Generation()
			}
		}()
	}
	wg.Wait()

	if handle.Generation() != 1+4*200 {
		t.Fatalf("generation = %d, want %d", handle.Generation(), 1+4*200)
	}

	// Swap to nil works safely too.
	handle.Swap(nil)
	if handle.Current() != nil {
		t.Fatalf("expected nil tool after Swap(nil), got %+v", handle.Current())
	}
}

func TestToolHandleSwapInvalidatesSpeechAndTtsCaches(t *testing.T) {
	fake1 := newFakeTool(t)
	fake2 := newFakeTool(t)
	handle := NewToolHandleWithOrigin(&fake1.tool, KitOriginBundled)

	speech := NewSpeech(SpeechOptions{ToolHandle: handle})
	defer speech.Close()
	tts := NewTts(TtsOptions{ToolHandle: handle})
	defer tts.Close()

	// Seed cached probe state and voices cache for generation 1.
	speech.setSpeechSupport(speechSupportNo, "0.1.0-dev.100")
	tts.setTtsSupport(speechSupportYes, "0.1.0-dev.112")
	tts.mu.Lock()
	tts.voicesCacheVersion = "0.1.0-dev.112"
	tts.voicesCache = map[string][]wire.LocalTtsVoice{
		"model:q4": {{ID: "voice-1", Name: "Voice 1"}},
	}
	tts.mu.Unlock()

	// Swapping the shared ToolHandle bumps generation, which must automatically
	// invalidate cached support probes and TTS voices without restarting Daemon.
	handle.SwapWithOrigin(&fake2.tool, KitOriginActive)
	if got := handle.Generation(); got != 2 {
		t.Fatalf("generation after swap = %d, want 2", got)
	}

	if state, ver := speech.speechSupportSnapshot(); state != speechSupportUnknown || ver != "" {
		t.Fatalf("speech support cache survived ToolHandle swap: state=%v ver=%q", state, ver)
	}
	if state, ver := tts.ttsSupportSnapshot(); state != speechSupportUnknown || ver != "" {
		t.Fatalf("tts support cache survived ToolHandle swap: state=%v ver=%q", state, ver)
	}
	tts.mu.Lock()
	voicesCount := len(tts.voicesCache)
	voicesVer := tts.voicesCacheVersion
	tts.mu.Unlock()
	if voicesCount != 0 || voicesVer != "" {
		t.Fatalf("expected tts voicesCache to clear on kit swap, had %d entries ver=%q", voicesCount, voicesVer)
	}

	// Explicit ResetKitCaches also clears both libraries cleanly.
	speech.setSpeechSupport(speechSupportYes, "0.1.0-dev.115")
	tts.setTtsSupport(speechSupportYes, "0.1.0-dev.115")
	speech.ResetKitCaches()
	tts.ResetKitCaches()
	if state, _ := speech.speechSupportSnapshot(); state != speechSupportUnknown {
		t.Fatalf("speech ResetKitCaches did not reset support: %v", state)
	}
	if state, _ := tts.ttsSupportSnapshot(); state != speechSupportUnknown {
		t.Fatalf("tts ResetKitCaches did not reset support: %v", state)
	}
}
