package localmodels

import (
	"strings"

	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type downloadProgressFields struct {
	Step           string
	DoneBytes      uint64
	TotalBytes     uint64
	BytesPerSecond uint64
	HasSpeed       bool
	Source         string
	Connections    *uint64
}

func normalizeDownloadStep(step string) string {
	if strings.TrimSpace(step) == "verify" {
		return "verify"
	}
	return "download"
}

// mergeDownloadProgressFields folds one incoming progress observation onto the
// previous observation of the same active download lifecycle so done bytes,
// total bytes, speed, and download source never regress across multi-file
// verification steps, mirror retries, or stale status snapshots.
func mergeDownloadProgressFields(prev *downloadProgressFields, next downloadProgressFields) downloadProgressFields {
	next.Step = normalizeDownloadStep(next.Step)
	next.Source = clip(strings.TrimSpace(next.Source), 200)

	if prev == nil {
		if next.TotalBytes > 0 && next.DoneBytes > next.TotalBytes {
			next.DoneBytes = next.TotalBytes
		}
		if next.Step == "verify" {
			next.BytesPerSecond = 0
			next.HasSpeed = false
		}
		next.Connections = cloneUint64Ptr(next.Connections)
		return next
	}

	prevTotal := prev.TotalBytes
	prevDone := prev.DoneBytes
	if prevTotal > 0 && prevDone > prevTotal {
		prevDone = prevTotal
	}
	incomingDone := next.DoneBytes
	incomingTotal := next.TotalBytes

	switch {
	case next.TotalBytes == 0 && prevTotal > 0:
		next.TotalBytes = prevTotal
		if next.DoneBytes < prevDone {
			next.DoneBytes = prevDone
		}
	case prevTotal == 0:
		if next.DoneBytes < prevDone {
			next.DoneBytes = prevDone
		}
	case next.TotalBytes == prevTotal:
		if next.DoneBytes < prevDone {
			next.DoneBytes = prevDone
		}
	case next.TotalBytes < prevTotal:
		// A smaller total during verification or with fewer done bytes
		// indicates a single-file or stale payload; keep the job total and
		// high-water bytes instead of bouncing backwards.
		clampedIncoming := min(next.DoneBytes, next.TotalBytes)
		if next.Step == "verify" || clampedIncoming < prevDone {
			next.TotalBytes = prevTotal
			next.DoneBytes = max(prevDone, min(next.DoneBytes, prevTotal))
		}
	default:
		// Total expanded mid-job: keep bytes non-decreasing without exceeding
		// the new total.
		if next.DoneBytes < prevDone {
			next.DoneBytes = prevDone
		}
	}

	if next.TotalBytes > 0 && next.DoneBytes > next.TotalBytes {
		next.DoneBytes = next.TotalBytes
	}

	// Keep final verification sticky if an older kit restarts byte counts to
	// hash the completed payload while reporting step="download". Intermediate
	// multi-file verifications (prevDone < prevTotal) transition cleanly back
	// to "download" for subsequent files.
	if prev.Step == "verify" &&
		(prevTotal == 0 || prevDone >= prevTotal) &&
		next.Step == "download" &&
		(incomingTotal == 0 || incomingTotal == prevTotal) &&
		incomingDone < prevDone {
		next.Step = "verify"
	}

	if next.Step == "verify" {
		next.BytesPerSecond = 0
		next.HasSpeed = false
		if prev.Source != "" && (next.Source == "" || next.Source == "huggingface") {
			next.Source = prev.Source
		}
		next.Connections = cloneUint64Ptr(next.Connections)
	} else {
		if next.BytesPerSecond == 0 && prev.BytesPerSecond > 0 {
			next.BytesPerSecond = prev.BytesPerSecond
			next.HasSpeed = true
		}
		if next.Source == "" && prev.Source != "" {
			next.Source = prev.Source
		}
		if next.Connections == nil && prev.Connections != nil {
			next.Connections = cloneUint64Ptr(prev.Connections)
		} else {
			next.Connections = cloneUint64Ptr(next.Connections)
		}
	}

	return next
}

func cloneSpeechDownloadProgress(progress *wire.LocalSpeechDownloadProgress) *wire.LocalSpeechDownloadProgress {
	if progress == nil {
		return nil
	}
	copied := *progress
	copied.Connections = cloneUint64Ptr(progress.Connections)
	return &copied
}

func speechProgressToFields(progress *wire.LocalSpeechDownloadProgress) *downloadProgressFields {
	if progress == nil {
		return nil
	}
	return &downloadProgressFields{
		Step:           progress.Step,
		DoneBytes:      progress.DoneBytes,
		TotalBytes:     progress.TotalBytes,
		BytesPerSecond: progress.BytesPerSecond,
		HasSpeed:       progress.BytesPerSecond > 0,
		Source:         progress.Source,
		Connections:    progress.Connections,
	}
}

func mergeSpeechDownloadProgress(prev, next *wire.LocalSpeechDownloadProgress) *wire.LocalSpeechDownloadProgress {
	if next == nil {
		return cloneSpeechDownloadProgress(prev)
	}
	merged := mergeDownloadProgressFields(speechProgressToFields(prev), *speechProgressToFields(next))
	return &wire.LocalSpeechDownloadProgress{
		Step:           merged.Step,
		DoneBytes:      merged.DoneBytes,
		TotalBytes:     merged.TotalBytes,
		BytesPerSecond: merged.BytesPerSecond,
		Source:         merged.Source,
		Connections:    merged.Connections,
	}
}

func speechDownloadProgressEqual(a, b *wire.LocalSpeechDownloadProgress) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Step == b.Step &&
		a.DoneBytes == b.DoneBytes &&
		a.TotalBytes == b.TotalBytes &&
		a.BytesPerSecond == b.BytesPerSecond &&
		a.Source == b.Source &&
		equalUint64Ptr(a.Connections, b.Connections)
}

func modelProgressToFields(progress *wire.LocalModelDownloadProgress) *downloadProgressFields {
	if progress == nil {
		return nil
	}
	var rate uint64
	hasSpeed := progress.BytesPerSecond != nil
	if hasSpeed {
		rate = *progress.BytesPerSecond
	}
	return &downloadProgressFields{
		Step:           progress.Step,
		DoneBytes:      progress.DoneBytes,
		TotalBytes:     progress.TotalBytes,
		BytesPerSecond: rate,
		HasSpeed:       hasSpeed,
		Source:         progress.Source,
	}
}

func mergeModelDownloadProgress(prev, next *wire.LocalModelDownloadProgress) *wire.LocalModelDownloadProgress {
	if next == nil {
		return cloneDownloadProgress(prev)
	}
	merged := mergeDownloadProgressFields(modelProgressToFields(prev), *modelProgressToFields(next))
	var ratePtr *uint64
	if merged.Step == "download" && merged.HasSpeed {
		rate := merged.BytesPerSecond
		ratePtr = &rate
	}
	return &wire.LocalModelDownloadProgress{
		Step:           merged.Step,
		DoneBytes:      merged.DoneBytes,
		TotalBytes:     merged.TotalBytes,
		BytesPerSecond: ratePtr,
		Source:         merged.Source,
	}
}

func modelDownloadProgressEqual(a, b *wire.LocalModelDownloadProgress) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.Step == b.Step &&
		a.DoneBytes == b.DoneBytes &&
		a.TotalBytes == b.TotalBytes &&
		equalUint64Ptr(a.BytesPerSecond, b.BytesPerSecond) &&
		a.Source == b.Source
}

// shouldPublishDownloadImmediately returns true when entering downloading for
// the first time or entering final verification (all bytes accounted for),
// while keeping mid-download file-level download/verify flips throttled.
func shouldPublishDownloadImmediately(prevState, prevStep, nextStep string, doneBytes, totalBytes uint64) bool {
	if prevState != "downloading" {
		return true
	}
	if prevStep != "verify" && nextStep == "verify" {
		return totalBytes == 0 || doneBytes >= totalBytes
	}
	return false
}

// preserveSupervisedSpeechDownloadsLocked merges live in-memory download
// progress for actively supervised speech jobs onto an incoming status
// refresh so a slower CLI status read cannot roll back JSONL stream progress.
func preserveSupervisedSpeechDownloadsLocked(
	prev *wire.LocalSpeechSnapshot,
	next *wire.LocalSpeechSnapshot,
	jobs map[string]int,
) {
	if prev == nil || !prev.Available || next == nil || !next.Available || len(jobs) == 0 {
		return
	}
	live := make(map[string]*wire.LocalSpeechDownloadProgress)
	for i := range prev.Models {
		model := &prev.Models[i]
		if jobs[model.ID] > 0 && model.State == "downloading" && model.Download != nil {
			live[model.ID] = model.Download
		}
	}
	if len(live) == 0 {
		return
	}
	for i := range next.Models {
		model := &next.Models[i]
		prevDL, ok := live[model.ID]
		if !ok {
			continue
		}
		switch model.State {
		case "downloading":
			model.Download = mergeSpeechDownloadProgress(prevDL, model.Download)
			model.Error = nil
		case "absent":
			model.State = "downloading"
			model.Download = cloneSpeechDownloadProgress(prevDL)
			model.Error = nil
		}
	}
}

// preserveSupervisedTtsDownloadsLocked mirrors
// preserveSupervisedSpeechDownloadsLocked for local TTS snapshots.
func preserveSupervisedTtsDownloadsLocked(
	prev *wire.LocalTtsSnapshot,
	next *wire.LocalTtsSnapshot,
	jobs map[string]int,
) {
	if prev == nil || !prev.Available || next == nil || !next.Available || len(jobs) == 0 {
		return
	}
	live := make(map[string]*wire.LocalSpeechDownloadProgress)
	for i := range prev.Models {
		model := &prev.Models[i]
		if jobs[model.ID] > 0 && model.State == "downloading" && model.Download != nil {
			live[model.ID] = model.Download
		}
	}
	if len(live) == 0 {
		return
	}
	for i := range next.Models {
		model := &next.Models[i]
		prevDL, ok := live[model.ID]
		if !ok {
			continue
		}
		switch model.State {
		case "downloading":
			model.Download = mergeSpeechDownloadProgress(prevDL, model.Download)
			model.Error = nil
		case "absent":
			model.State = "downloading"
			model.Download = cloneSpeechDownloadProgress(prevDL)
			model.Error = nil
		}
	}
}
