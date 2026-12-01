package voicetranscription

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func testHandlerClient(handler http.HandlerFunc) *http.Client {
	return &http.Client{
		Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
			rec := httptest.NewRecorder()
			handler(rec, r)
			return rec.Result(), nil
		}),
	}
}

func TestLocalTranscriberRelayAndSegments(t *testing.T) {
	var gotAuth string
	var gotBody map[string]any
	client := testHandlerClient(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.Path != "/internal/v1/voice/local-asr/transcribe" {
			http.NotFound(w, r)
			return
		}
		gotAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&gotBody); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{
			"text": "Hello world. Second sentence.",
			"model": "whisper-large-v3-turbo",
			"requested_device": "gpu",
			"segments": [
				{"start": 0.2, "end": 1.1, "text": "Hello world."},
				{"start": 1.0, "end": 1.9, "text": "Second sentence."}
			]
		}`))
	})

	useGPU := true
	keepLoaded := 900
	transcriber, err := NewLocalTranscriber(LocalConfig{
		RelayURL:   "http://node-services.local",
		RelayToken: "internal-secret",
		HTTPClient: client,
	}, LocalTarget{
		TenantID:          "tenant_1",
		OwnerActorID:      "actor_1",
		ComputerID:        "computer_1",
		ModelID:           "whisper-large-v3-turbo",
		Language:          "auto",
		UseGPU:            &useGPU,
		KeepLoadedSeconds: &keepLoaded,
	})
	if err != nil {
		t.Fatalf("NewLocalTranscriber: %v", err)
	}
	pcm := make([]byte, 2*16000*2) // 2 seconds of 16 kHz mono PCM
	segments, err := transcriber.TranscribeArchivePCM(context.Background(), pcm)
	if err != nil {
		t.Fatalf("TranscribeArchivePCM: %v", err)
	}
	if gotAuth != "Bearer internal-secret" {
		t.Fatalf("Authorization = %q, want Bearer internal-secret", gotAuth)
	}
	if gotBody["computer_id"] != "computer_1" || gotBody["model_id"] != "whisper-large-v3-turbo" {
		t.Fatalf("unexpected relay body: %+v", gotBody)
	}
	rawWav, err := base64.StdEncoding.DecodeString(gotBody["audio_wav_base64"].(string))
	if err != nil || len(rawWav) != 44+len(pcm) || string(rawWav[:4]) != "RIFF" {
		t.Fatalf("unexpected WAV payload len=%d err=%v", len(rawWav), err)
	}
	if len(segments) != 2 {
		t.Fatalf("len(segments) = %d, want 2: %+v", len(segments), segments)
	}
	if segments[0].StartMS != 200 || segments[0].EndMS != 1100 || segments[0].Text != "Hello world." {
		t.Fatalf("segment[0] = %+v", segments[0])
	}
	// Overlapping segment start is clamped monotonically to previous EndMS.
	if segments[1].StartMS != 1100 || segments[1].EndMS != 1900 || segments[1].Text != "Second sentence." {
		t.Fatalf("segment[1] = %+v", segments[1])
	}
}

func TestLocalTranscriberDirectFallbackTextAndSilence(t *testing.T) {
	var responseBody string
	var gotModel, gotLang, gotFilename string
	client := testHandlerClient(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/transcriptions" {
			http.NotFound(w, r)
			return
		}
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		gotModel = r.FormValue("model")
		gotLang = r.FormValue("language")
		file, header, err := r.FormFile("file")
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		gotFilename = header.Filename
		_, _ = io.Copy(io.Discard, file)
		_ = file.Close()
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(responseBody))
	})

	transcriber, err := NewLocalTranscriber(LocalConfig{
		DirectURL:  "http://127.0.0.1:18220",
		HTTPClient: client,
	}, LocalTarget{
		ModelID:  "qwen3-asr-0.6b",
		Language: "auto",
	})
	if err != nil {
		t.Fatalf("NewLocalTranscriber: %v", err)
	}
	pcm := make([]byte, 16000*2) // 1s

	responseBody = `{"text":"  plain transcript without segments  "}`
	segments, err := transcriber.TranscribeArchivePCM(context.Background(), pcm)
	if err != nil {
		t.Fatalf("TranscribeArchivePCM text fallback: %v", err)
	}
	if gotModel != "qwen3-asr-0.6b" || gotLang != "" || gotFilename != "archive.wav" {
		t.Fatalf("unexpected direct form fields: model=%q lang=%q file=%q", gotModel, gotLang, gotFilename)
	}
	if len(segments) != 1 || segments[0].StartMS != 0 || segments[0].EndMS != 1000 || segments[0].Text != "plain transcript without segments" {
		t.Fatalf("unexpected text fallback segments: %+v", segments)
	}

	responseBody = `{"text":"   ","segments":[]}`
	segments, err = transcriber.TranscribeArchivePCM(context.Background(), pcm)
	if err != nil || len(segments) != 0 {
		t.Fatalf("silence = (%+v, %v), want empty nil", segments, err)
	}
}

func TestLocalTranscriberMapsHTTPStatuses(t *testing.T) {
	cases := []struct {
		status int
		want   error
	}{
		{http.StatusServiceUnavailable, ErrProviderFailure},
		{http.StatusBadGateway, ErrProviderFailure},
		{http.StatusNotFound, ErrProviderFailure},
		{http.StatusGatewayTimeout, ErrProviderTimeout},
		{http.StatusTooManyRequests, ErrProviderRateLimited},
		{http.StatusBadRequest, ErrProviderRejected},
		{http.StatusConflict, ErrProviderRejected},
	}
	for _, tc := range cases {
		client := testHandlerClient(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(`{"error":{"code":"ERR","message":"boom"}}`))
		})
		transcriber, err := NewLocalTranscriber(LocalConfig{
			RelayURL:   "http://node-services.local",
			RelayToken: "secret",
			HTTPClient: client,
		}, LocalTarget{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_1",
			ComputerID:   "computer_1",
		})
		if err != nil {
			t.Fatalf("NewLocalTranscriber: %v", err)
		}
		_, err = transcriber.TranscribeArchivePCM(context.Background(), make([]byte, 3200))
		if !errors.Is(err, tc.want) {
			t.Fatalf("status %d -> err = %v, want %v", tc.status, err, tc.want)
		}
	}
}

func TestLocalTranscriberRejectsUnconfiguredTarget(t *testing.T) {
	_, err := NewLocalTranscriber(LocalConfig{}, LocalTarget{ComputerID: "computer_1"})
	if !errors.Is(err, ErrProviderNotConfigured) {
		t.Fatalf("NewLocalTranscriber unconfigured = %v, want ErrProviderNotConfigured", err)
	}
	if !strings.Contains(ErrProviderNotConfigured.Error(), "voice transcription") {
		t.Fatalf("unexpected error text: %v", ErrProviderNotConfigured)
	}
}
