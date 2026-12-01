package voicemedia

import (
	"bytes"
	"context"
	"errors"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
)

func TestResolveArchiveRecoveryRoutesBySpeechProvider(t *testing.T) {
	service := New(nil, nil, nil)
	service.SetArchiveRecoveryConcurrency(4)

	sonioxCalls := 0
	soniox := voicetranscription.NewKeyedSonioxTranscriber(func(context.Context) (string, error) {
		sonioxCalls++
		return "", nil
	}, voicetranscription.SonioxConfig{})
	service.SetArchiveTranscriber(soniox, func(text string) string { return text })

	localASR := recoveryASRFunc(func(context.Context, []byte) ([]voicetranscription.StreamingResult, error) {
		return nil, nil
	})
	var resolvedTarget SpeechDispatchConfig
	service.SetLocalArchiveTranscriber(func(cfg SpeechDispatchConfig) (voicetranscription.ArchiveTranscriber, bool) {
		resolvedTarget = cfg
		return localASR, cfg.ComputerID != ""
	})

	// Local session works even when no Soniox key is configured.
	localCfg := SpeechDispatchConfig{Provider: "local", ComputerID: "computer_1", ModelID: "whisper-large-v3-turbo"}
	asr, opts, concurrency, ready, err := service.resolveArchiveRecoveryForSpeech(t.Context(), localCfg)
	if err != nil || !ready || asr == nil {
		t.Fatalf("local resolve = (asr=%v, ready=%v, err=%v), want ready local transcriber", asr != nil, ready, err)
	}
	if concurrency != 1 || opts != localRecoveryBlockOptions {
		t.Fatalf("local opts = (%+v, concurrency=%d), want serial localRecoveryBlockOptions", opts, concurrency)
	}
	if resolvedTarget.ComputerID != "computer_1" || resolvedTarget.ModelID != "whisper-large-v3-turbo" {
		t.Fatalf("resolvedTarget = %+v", resolvedTarget)
	}
	if sonioxCalls != 0 {
		t.Fatalf("local session must not query Soniox key, got %d calls", sonioxCalls)
	}

	// Local session never falls back to Soniox even when a Soniox key exists.
	keyedSoniox := voicetranscription.NewKeyedSonioxTranscriber(func(context.Context) (string, error) {
		return "soniox-key", nil
	}, voicetranscription.SonioxConfig{})
	service.SetArchiveTranscriber(keyedSoniox, func(text string) string { return text })
	_, _, _, ready, err = service.resolveArchiveRecoveryForSpeech(t.Context(), SpeechDispatchConfig{Provider: "local"})
	if err != nil || ready {
		t.Fatalf("unresolvable local session = (ready=%v, err=%v), want false nil", ready, err)
	}

	// Cloud/legacy session still uses Soniox with default block options and concurrency.
	asr, opts, concurrency, ready, err = service.resolveArchiveRecoveryForSpeech(t.Context(), SpeechDispatchConfig{Provider: "cloud"})
	if err != nil || !ready || asr != keyedSoniox {
		t.Fatalf("cloud resolve = (asr=%v, ready=%v, err=%v), want keyedSoniox", asr, ready, err)
	}
	if concurrency != 4 || opts != defaultRecoveryBlockOptions {
		t.Fatalf("cloud opts = (%+v, concurrency=%d), want default opts and concurrency 4", opts, concurrency)
	}
}

func TestLocalRecoveryPipelineHandlesUntimedLocalizedTail(t *testing.T) {
	// 113 seconds of non-silent PCM with a localized recovery tail from 47.4s..113s.
	const totalMS int64 = 113_000
	pcm := make([]byte, totalMS*32)
	for i := 0; i < len(pcm); i += 2 {
		pcm[i] = 0x00
		pcm[i+1] = 0x10 // amplitude 4096 (> quiet threshold)
	}
	reader := bytes.NewReader(pcm)

	var inFlight atomic.Int32
	var maxInFlight atomic.Int32
	var calls int
	localASR := recoveryASRFunc(func(_ context.Context, chunk []byte) ([]voicetranscription.StreamingResult, error) {
		cur := inFlight.Add(1)
		defer inFlight.Add(-1)
		for {
			prev := maxInFlight.Load()
			if cur <= prev || maxInFlight.CompareAndSwap(prev, cur) {
				break
			}
		}
		calls++
		durMS := int64(len(chunk) / 32)
		if durMS > localRecoveryBlockOptions.maxBlockMS {
			t.Errorf("chunk duration %dms exceeds local maxBlockMS %dms", durMS, localRecoveryBlockOptions.maxBlockMS)
		}
		// Local sidecar returns segment-level text without word timings.
		return []voicetranscription.StreamingResult{{
			Text:        "local utterance segment",
			StartMS:     0,
			EndMS:       durMS,
			ProcessedMS: durMS,
			Final:       true,
		}}, nil
	})

	plan := []recoveryRange{{Start: 47_400, End: totalMS}}
	var blocks []recoveryBlock
	err := runRecoveryBlockPipelineWithOptions(
		t.Context(),
		reader,
		plan[0].Start,
		plan[0].End,
		1,
		localRecoveryBlockOptions,
		func(ctx context.Context, cursor, _ int64) (recoveryBlock, error) {
			return transcribeNextRecoveryBlockWithOptions(ctx, reader, localASR, cursor, plan[0].End, localRecoveryBlockOptions)
		},
		func(_ context.Context, block recoveryBlock) error {
			if block.Read != block.Start {
				t.Errorf("local block read=%d != start=%d (expected zero overlap)", block.Read, block.Start)
			}
			blocks = append(blocks, block)
			return nil
		},
	)
	if err != nil {
		t.Fatalf("runRecoveryBlockPipelineWithOptions: %v", err)
	}
	if maxInFlight.Load() != 1 {
		t.Fatalf("maxInFlight = %d, want 1", maxInFlight.Load())
	}
	if calls != 3 {
		t.Fatalf("calls = %d, want 3 chunks for 65.6s tail at 25s blocks", calls)
	}
	merged, err := mergePlannedRecoveryBlocks(plan, blocks, nil)
	if err != nil {
		t.Fatalf("mergePlannedRecoveryBlocks failed for untimed local segments: %v", err)
	}
	if len(merged) != 3 || merged[0].StartMS != 47_400 || merged[len(merged)-1].EndMS != totalMS {
		t.Fatalf("unexpected merged segments: %+v", merged)
	}
}

func TestResolveArchiveRecoveryQueryErrorDoesNotFallbackToCloud(t *testing.T) {
	dbErr := errors.New("connection reset by peer")
	for _, tc := range []struct {
		name string
		err  error
	}{
		{name: "transient db error", err: dbErr},
		{name: "missing session row", err: pgx.ErrNoRows},
	} {
		t.Run(tc.name, func(t *testing.T) {
			service := New(nil, nil, nil)
			sonioxKeyCalls := 0
			soniox := voicetranscription.NewKeyedSonioxTranscriber(func(context.Context) (string, error) {
				sonioxKeyCalls++
				return "soniox-live-key", nil
			}, voicetranscription.SonioxConfig{})
			service.SetArchiveTranscriber(soniox, func(text string) string { return text })

			localResolveCalls := 0
			service.SetLocalArchiveTranscriber(func(SpeechDispatchConfig) (voicetranscription.ArchiveTranscriber, bool) {
				localResolveCalls++
				return nil, false
			})
			service.speechConfigReader = func(context.Context, string) ([]byte, error) {
				return nil, tc.err
			}

			asr, _, _, ready, err := service.resolveArchiveRecovery(t.Context(), "capture_1")
			if !errors.Is(err, tc.err) {
				t.Fatalf("resolveArchiveRecovery err = %v, want %v", err, tc.err)
			}
			if asr != nil || ready {
				t.Fatalf("resolveArchiveRecovery = (asr=%v, ready=%v), want (nil, false)", asr != nil, ready)
			}
			if sonioxKeyCalls != 0 {
				t.Fatalf("Soniox key queried %d times on speech_config error, want 0", sonioxKeyCalls)
			}
			if localResolveCalls != 0 {
				t.Fatalf("local resolver called %d times on speech_config error, want 0", localResolveCalls)
			}
		})
	}

	// A successful NULL/empty speech_config read still routes legacy sessions to cloud Soniox.
	service := New(nil, nil, nil)
	sonioxKeyCalls := 0
	soniox := voicetranscription.NewKeyedSonioxTranscriber(func(context.Context) (string, error) {
		sonioxKeyCalls++
		return "soniox-live-key", nil
	}, voicetranscription.SonioxConfig{})
	service.SetArchiveTranscriber(soniox, func(text string) string { return text })
	service.speechConfigReader = func(context.Context, string) ([]byte, error) {
		return nil, nil
	}
	asr, _, _, ready, err := service.resolveArchiveRecovery(t.Context(), "capture_legacy")
	if err != nil || !ready || asr != soniox || sonioxKeyCalls != 1 {
		t.Fatalf("legacy NULL speech_config = (asr=%v, ready=%v, err=%v, calls=%d), want soniox", asr == soniox, ready, err, sonioxKeyCalls)
	}
}

func TestLocalRecoveryDoesNotAdvanceCursorOnTimeoutOrMalformedPayload(t *testing.T) {
	const totalMS int64 = 10_000
	reader := bytes.NewReader(make([]byte, totalMS*32))
	for _, tc := range []struct {
		name string
		err  error
	}{
		{name: "slow body timeout", err: voicetranscription.ErrProviderTimeout},
		{name: "malformed payload", err: voicetranscription.ErrInvalidProviderPayload},
	} {
		t.Run(tc.name, func(t *testing.T) {
			committed := 0
			asr := recoveryASRFunc(func(context.Context, []byte) ([]voicetranscription.StreamingResult, error) {
				return nil, tc.err
			})
			err := runRecoveryBlockPipelineWithOptions(
				t.Context(),
				reader,
				0,
				totalMS,
				1,
				localRecoveryBlockOptions,
				func(ctx context.Context, cursor, _ int64) (recoveryBlock, error) {
					return transcribeNextRecoveryBlockWithOptions(ctx, reader, asr, cursor, totalMS, localRecoveryBlockOptions)
				},
				func(context.Context, recoveryBlock) error {
					committed++
					return nil
				},
			)
			if !errors.Is(err, tc.err) {
				t.Fatalf("pipeline err = %v, want %v", err, tc.err)
			}
			if committed != 0 {
				t.Fatalf("committed = %d blocks, want 0 (cursor must not advance)", committed)
			}
		})
	}
}

func TestRecoveryRepairPlansRespectLocalMaxBlockMS(t *testing.T) {
	maxBlock := localRecoveryBlockOptions.maxBlockMS
	plans := recoveryRepairPlans(0, 25_000, 48_000, false, maxBlock)
	if len(plans) == 0 {
		t.Fatalf("expected at least one repair plan for 48s local span")
	}
	for _, ends := range plans {
		start := int64(0)
		for _, end := range ends {
			if end-start > maxBlock {
				t.Fatalf("plan %v contains block [%d..%d] exceeding local maxBlockMS %d", ends, start, end, maxBlock)
			}
			start = end
		}
		if start != 48_000 {
			t.Fatalf("plan %v ended at %d, want 48000", ends, start)
		}
	}
}

type fakeLocalRecoveryAudioProvider struct{}

var _ recoveryAudioProvider = fakeLocalRecoveryAudioProvider{}

func (fakeLocalRecoveryAudioProvider) Materialize(context.Context, MaterializeRequest) (MaterializedAudio, error) {
	return MaterializedAudio{}, nil
}

func (fakeLocalRecoveryAudioProvider) openRecoveryAudio(context.Context, store.CaptureMediaOutput) (*recoveryAudio, error) {
	return nil, nil
}

func TestRecoversTranscriptsWithLocalOnlyResolver(t *testing.T) {
	service := New(nil, nil, fakeLocalRecoveryAudioProvider{})
	if service.recoversTranscripts() {
		t.Fatalf("expected recoversTranscripts=false when neither cloud nor local transcriber is set")
	}
	service.SetLocalArchiveTranscriber(func(SpeechDispatchConfig) (voicetranscription.ArchiveTranscriber, bool) {
		return nil, false
	})
	if !service.recoversTranscripts() {
		t.Fatalf("expected recoversTranscripts=true when only local archive transcriber is registered")
	}
}
