package localmodels

import (
	"testing"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

func TestMergeSpeechDownloadProgressLegacyMultiFileSequence(t *testing.T) {
	const total uint64 = 941 * 1024 * 1024
	const mb uint64 = 1024 * 1024

	steps := []struct {
		name          string
		in            *wire.LocalSpeechDownloadProgress
		wantStep      string
		wantDone      uint64
		wantTotal     uint64
		wantSpeed     uint64
		wantSource    string
		wantImmediate bool
	}{
		{
			name:          "initial file download from modelscope",
			in:            &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 42 * mb, TotalBytes: total, BytesPerSecond: 15 * mb, Source: "modelscope"},
			wantStep:      "download",
			wantDone:      42 * mb,
			wantTotal:     total,
			wantSpeed:     15 * mb,
			wantSource:    "modelscope",
			wantImmediate: true,
		},
		{
			name:          "mid-download verify drops to 8 MiB and flashes default huggingface",
			in:            &wire.LocalSpeechDownloadProgress{Step: "verify", DoneBytes: 8 * mb, TotalBytes: total, BytesPerSecond: 0, Source: "huggingface"},
			wantStep:      "verify",
			wantDone:      42 * mb,
			wantTotal:     total,
			wantSpeed:     0,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "next file starts at lower byte count before catching up",
			in:            &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 16 * mb, TotalBytes: total, BytesPerSecond: 12 * mb, Source: "modelscope"},
			wantStep:      "download",
			wantDone:      42 * mb,
			wantTotal:     total,
			wantSpeed:     12 * mb,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "zero-speed tick keeps last measured download speed",
			in:            &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 180 * mb, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope"},
			wantStep:      "download",
			wantDone:      180 * mb,
			wantTotal:     total,
			wantSpeed:     12 * mb,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "second mid-download verify holds high-water bytes and source",
			in:            &wire.LocalSpeechDownloadProgress{Step: "verify", DoneBytes: 16 * mb, TotalBytes: total, BytesPerSecond: 0, Source: "huggingface"},
			wantStep:      "verify",
			wantDone:      180 * mb,
			wantTotal:     total,
			wantSpeed:     0,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "download advances to 900 MB",
			in:            &wire.LocalSpeechDownloadProgress{Step: "download", DoneBytes: 900 * mb, TotalBytes: total, BytesPerSecond: 18 * mb, Source: "modelscope"},
			wantStep:      "download",
			wantDone:      900 * mb,
			wantTotal:     total,
			wantSpeed:     18 * mb,
			wantSource:    "modelscope",
			wantImmediate: false,
		},
		{
			name:          "final verify publishes immediately at 100 percent and keeps source",
			in:            &wire.LocalSpeechDownloadProgress{Step: "verify", DoneBytes: total, TotalBytes: total, BytesPerSecond: 0, Source: "huggingface"},
			wantStep:      "verify",
			wantDone:      total,
			wantTotal:     total,
			wantSpeed:     0,
			wantSource:    "modelscope",
			wantImmediate: true,
		},
	}

	var prev *wire.LocalSpeechDownloadProgress
	prevState := "absent"
	prevStep := ""
	for _, tc := range steps {
		got := mergeSpeechDownloadProgress(prev, tc.in)
		gotImmediate := shouldPublishDownloadImmediately(prevState, prevStep, got.Step, got.DoneBytes, got.TotalBytes)
		if got.Step != tc.wantStep ||
			got.DoneBytes != tc.wantDone ||
			got.TotalBytes != tc.wantTotal ||
			got.BytesPerSecond != tc.wantSpeed ||
			got.Source != tc.wantSource ||
			gotImmediate != tc.wantImmediate {
			t.Fatalf("%s: got (%+v, immediate=%v), want (step=%q done=%d total=%d speed=%d source=%q immediate=%v)",
				tc.name, got, gotImmediate, tc.wantStep, tc.wantDone, tc.wantTotal, tc.wantSpeed, tc.wantSource, tc.wantImmediate)
		}
		prev = got
		prevState = "downloading"
		prevStep = got.Step
	}
}

func TestMergeSpeechDownloadProgressCumulativeMultiFileSequence(t *testing.T) {
	const total uint64 = 941 * 1024 * 1024
	const mb uint64 = 1024 * 1024

	p1 := mergeSpeechDownloadProgress(nil, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 42 * mb, TotalBytes: total, BytesPerSecond: 15 * mb, Source: "modelscope",
	})
	if !shouldPublishDownloadImmediately("absent", "", p1.Step, p1.DoneBytes, p1.TotalBytes) {
		t.Fatal("initial download should publish immediately")
	}

	p2 := mergeSpeechDownloadProgress(p1, &wire.LocalSpeechDownloadProgress{
		Step: "verify", DoneBytes: 42 * mb, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope",
	})
	if p2.Step != "verify" || p2.DoneBytes != 42*mb || p2.BytesPerSecond != 0 || p2.Source != "modelscope" {
		t.Fatalf("intermediate verify = %+v", p2)
	}
	if shouldPublishDownloadImmediately("downloading", p1.Step, p2.Step, p2.DoneBytes, p2.TotalBytes) {
		t.Fatal("intermediate verify must stay throttled")
	}

	p3 := mergeSpeechDownloadProgress(p2, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 216 * mb, TotalBytes: total, BytesPerSecond: 20 * mb, Source: "modelscope",
	})
	if p3.Step != "download" || p3.DoneBytes != 216*mb || p3.BytesPerSecond != 20*mb || p3.Source != "modelscope" {
		t.Fatalf("second file download = %+v", p3)
	}
	if shouldPublishDownloadImmediately("downloading", p2.Step, p3.Step, p3.DoneBytes, p3.TotalBytes) {
		t.Fatal("verify-to-download transition must stay throttled")
	}

	p4 := mergeSpeechDownloadProgress(p3, &wire.LocalSpeechDownloadProgress{
		Step: "verify", DoneBytes: total, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope",
	})
	if p4.Step != "verify" || p4.DoneBytes != total || p4.BytesPerSecond != 0 || p4.Source != "modelscope" {
		t.Fatalf("final verify = %+v", p4)
	}
	if !shouldPublishDownloadImmediately("downloading", p3.Step, p4.Step, p4.DoneBytes, p4.TotalBytes) {
		t.Fatal("final verify at 100 percent should publish immediately")
	}
}

func TestMergeSpeechDownloadProgressSingleFileFinalVerifyStaysSticky(t *testing.T) {
	const total uint64 = 237_431_441
	p1 := mergeSpeechDownloadProgress(nil, &wire.LocalSpeechDownloadProgress{
		Step: "verify", DoneBytes: total, TotalBytes: total, BytesPerSecond: 0, Source: "modelscope",
	})
	p2 := mergeSpeechDownloadProgress(p1, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 8_388_608, TotalBytes: total, BytesPerSecond: 0, Source: "huggingface",
	})
	if p2.Step != "verify" || p2.DoneBytes != total || p2.TotalBytes != total || p2.Source != "modelscope" || p2.BytesPerSecond != 0 {
		t.Fatalf("post-final-verify hash restart = %+v, want sticky verify at %d bytes from modelscope", p2, total)
	}

	// Starting a brand-new download lifecycle passes prev=nil and resets cleanly.
	fresh := mergeSpeechDownloadProgress(nil, &wire.LocalSpeechDownloadProgress{
		Step: "download", DoneBytes: 1024, TotalBytes: total, BytesPerSecond: 512, Source: "modelscope",
	})
	if fresh.Step != "download" || fresh.DoneBytes != 1024 || fresh.BytesPerSecond != 512 {
		t.Fatalf("fresh download after reset = %+v", fresh)
	}
}

func TestMergeModelDownloadProgressTotalChangesAndBounds(t *testing.T) {
	rate := uint64(5_000_000)
	p1 := mergeModelDownloadProgress(nil, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 400, TotalBytes: 1000, BytesPerSecond: &rate, Source: "modelscope",
	})

	// Missing total retains previous total and clamps done monotonically.
	zeroRate := uint64(0)
	p2 := mergeModelDownloadProgress(p1, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 100, TotalBytes: 0, BytesPerSecond: &zeroRate,
	})
	if p2.TotalBytes != 1000 || p2.DoneBytes != 400 || p2.Source != "modelscope" || p2.BytesPerSecond == nil || *p2.BytesPerSecond != rate {
		t.Fatalf("missing-total merge = %+v", p2)
	}

	// Single-file smaller total during verify keeps job total and high-water bytes.
	p3 := mergeModelDownloadProgress(p2, &wire.LocalModelDownloadProgress{
		Step: "verify", DoneBytes: 50, TotalBytes: 200, Source: "huggingface",
	})
	if p3.Step != "verify" || p3.TotalBytes != 1000 || p3.DoneBytes != 400 || p3.Source != "modelscope" || p3.BytesPerSecond != nil {
		t.Fatalf("smaller-total verify merge = %+v", p3)
	}

	// Single-file smaller total during download with higher ratio (15/20 = 75% > 40%)
	// but fewer done bytes (15 < 400) must still keep the job total and high-water bytes.
	p3b := mergeModelDownloadProgress(p3, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 15, TotalBytes: 20, BytesPerSecond: &rate, Source: "modelscope",
	})
	if p3b.Step != "download" || p3b.TotalBytes != 1000 || p3b.DoneBytes != 400 || p3b.Source != "modelscope" {
		t.Fatalf("smaller-total single-file download merge = %+v, want 400/1000", p3b)
	}

	// Done exceeding total is clamped to total.
	p4 := mergeModelDownloadProgress(p3b, &wire.LocalModelDownloadProgress{
		Step: "download", DoneBytes: 1500, TotalBytes: 1000, BytesPerSecond: &rate, Source: "modelscope",
	})
	if p4.DoneBytes != 1000 || p4.TotalBytes != 1000 {
		t.Fatalf("overflow clamp = %+v", p4)
	}
}
