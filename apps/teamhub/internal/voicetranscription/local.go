package voicetranscription

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	agentapi "github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
)

const (
	localArchiveRequestTimeout = 75 * time.Second
	maxLocalResponseBytes      = 4 << 20
)

// LocalConfig configures archive transcription through Node Services' local ASR
// relay or a direct OpenAI-compatible local speech sidecar.
type LocalConfig struct {
	RelayURL   string
	RelayToken string
	DirectURL  string
	HTTPClient *http.Client
}

// LocalTarget identifies the Computer and local speech model that recorded a
// VoiceSession.
type LocalTarget struct {
	TenantID          string
	OwnerActorID      string
	ComputerID        string
	ModelID           string
	Language          string
	UseGPU            *bool
	KeepLoadedSeconds *int
}

// LocalTranscriber transcribes bounded 16 kHz mono PCM archive blocks through
// the owner's Local Computer speech sidecar (relayed via Node Services) or a
// direct local speech URL.
type LocalTranscriber struct {
	relayClient *agentapi.ClientWithResponses
	directURL   string
	httpClient  *http.Client
	target      LocalTarget
}

// NewLocalTranscriber validates cfg and target and returns an ArchiveTranscriber
// backed by local speech.
func NewLocalTranscriber(cfg LocalConfig, target LocalTarget) (*LocalTranscriber, error) {
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: localArchiveRequestTimeout}
	}
	var relayClient *agentapi.ClientWithResponses
	relayURL := strings.TrimSpace(cfg.RelayURL)
	relayToken := strings.TrimSpace(cfg.RelayToken)
	if strings.TrimSpace(target.ComputerID) != "" && relayURL != "" && relayToken != "" {
		if strings.TrimSpace(target.TenantID) == "" || strings.TrimSpace(target.OwnerActorID) == "" {
			return nil, errors.New("local speech relay target requires tenant_id and owner_actor_id")
		}
		if err := validateHTTPOriginURL(relayURL, false); err != nil {
			return nil, err
		}
		authorize := agentapi.WithRequestEditorFn(func(_ context.Context, request *http.Request) error {
			request.Header.Set("Authorization", "Bearer "+relayToken)
			return nil
		})
		client, err := agentapi.NewClientWithResponses(
			strings.TrimRight(relayURL, "/"),
			agentapi.WithHTTPClient(httpClient),
			authorize,
		)
		if err != nil {
			return nil, err
		}
		relayClient = client
	}
	directURL := strings.TrimRight(strings.TrimSpace(cfg.DirectURL), "/")
	if directURL != "" {
		if err := validateHTTPOriginURL(directURL, true); err != nil {
			return nil, err
		}
	}
	if relayClient == nil && directURL == "" {
		return nil, ErrProviderNotConfigured
	}
	return &LocalTranscriber{
		relayClient: relayClient,
		directURL:   directURL,
		httpClient:  httpClient,
		target:      target,
	}, nil
}

func validateHTTPOriginURL(raw string, allowPath bool) error {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" ||
		(parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return errors.New("local voice transcription URL must be an absolute HTTP URL without credentials, query, or fragment")
	}
	if !allowPath && parsed.Path != "" && parsed.Path != "/" {
		return errors.New("local voice transcription relay URL must be an origin without a path")
	}
	return nil
}

// TranscribeArchivePCM transcribes one bounded 16 kHz mono PCM block through
// the configured local speech backend.
func (t *LocalTranscriber) TranscribeArchivePCM(ctx context.Context, pcm []byte) ([]StreamingResult, error) {
	if len(pcm) == 0 || len(pcm)%2 != 0 || len(pcm) > 60*16000*2 {
		return nil, ErrInvalidInput
	}
	ctx, cancel := context.WithTimeout(ctx, localArchiveRequestTimeout)
	defer cancel()
	wav := wrapPCM16MonoWAV(pcm, 16000)
	totalMS := int64(len(pcm) / 32)
	if t.relayClient != nil {
		return t.transcribeViaRelay(ctx, wav, totalMS)
	}
	if t.directURL != "" {
		return t.transcribeDirect(ctx, wav, totalMS)
	}
	return nil, ErrProviderNotConfigured
}

type localSegment struct {
	Start float64 `json:"start"`
	End   float64 `json:"end"`
	Text  string  `json:"text"`
}

func (t *LocalTranscriber) transcribeViaRelay(ctx context.Context, wav []byte, totalMS int64) ([]StreamingResult, error) {
	body := agentapi.LocalAsrTranscribeRequest{
		TenantId:          t.target.TenantID,
		OwnerActorId:      t.target.OwnerActorID,
		ComputerId:        t.target.ComputerID,
		UseGpu:            t.target.UseGPU,
		KeepLoadedSeconds: t.target.KeepLoadedSeconds,
		AudioWavBase64:    base64.StdEncoding.EncodeToString(wav),
	}
	if modelID := strings.TrimSpace(t.target.ModelID); modelID != "" {
		body.ModelId = &modelID
	}
	if language := strings.TrimSpace(t.target.Language); language != "" {
		body.Language = &language
	}
	response, err := t.relayClient.TranscribeLocalAsrWithResponse(ctx, body)
	if err != nil {
		return nil, mapProviderTransportError(ctx, err)
	}
	if statusErr := mapLocalRelayHTTPStatus(response.StatusCode(), response.Body); statusErr != nil {
		return nil, statusErr
	}
	text, segments, err := parseLocalTranscribeResponse(response.Body)
	if err != nil {
		return nil, err
	}
	return localSegments(text, segments, totalMS), nil
}

func (t *LocalTranscriber) transcribeDirect(ctx context.Context, wav []byte, totalMS int64) ([]StreamingResult, error) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("file", "archive.wav")
	if err != nil {
		return nil, ErrProviderFailure
	}
	if _, err := part.Write(wav); err != nil {
		return nil, ErrProviderFailure
	}
	model := strings.TrimSpace(t.target.ModelID)
	if model == "" {
		model = "default"
	}
	_ = writer.WriteField("model", model)
	_ = writer.WriteField("response_format", "verbose_json")
	if lang := strings.TrimSpace(t.target.Language); lang != "" && lang != "auto" {
		_ = writer.WriteField("language", lang)
	}
	if t.target.UseGPU != nil {
		_ = writer.WriteField("use_gpu", strconv.FormatBool(*t.target.UseGPU))
	}
	if t.target.KeepLoadedSeconds != nil {
		_ = writer.WriteField("keep_loaded_seconds", strconv.Itoa(*t.target.KeepLoadedSeconds))
	}
	if err := writer.Close(); err != nil {
		return nil, ErrProviderFailure
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.directURL+"/v1/audio/transcriptions", &body)
	if err != nil {
		return nil, ErrProviderFailure
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	resp, err := t.httpClient.Do(req)
	if err != nil {
		return nil, mapProviderTransportError(ctx, err)
	}
	defer resp.Body.Close()
	if statusErr := mapLocalHTTPStatus(resp.StatusCode); statusErr != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		return nil, statusErr
	}
	rawBody, err := io.ReadAll(io.LimitReader(resp.Body, maxLocalResponseBytes+1))
	if err != nil {
		return nil, mapProviderTransportError(ctx, err)
	}
	if len(rawBody) > maxLocalResponseBytes {
		return nil, ErrInvalidProviderPayload
	}
	text, segments, err := parseLocalTranscribeResponse(rawBody)
	if err != nil {
		return nil, err
	}
	return localSegments(text, segments, totalMS), nil
}

// parseLocalTranscribeResponse requires a JSON object carrying an explicit
// string "text" field so malformed payloads (null, {}, missing text) are
// rejected instead of being mistaken for valid silence ({"text": ""}).
func parseLocalTranscribeResponse(raw []byte) (string, []localSegment, error) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return "", nil, ErrInvalidProviderPayload
	}
	var parsed struct {
		Text     *string         `json:"text"`
		Segments *[]localSegment `json:"segments"`
	}
	if err := json.Unmarshal(trimmed, &parsed); err != nil || parsed.Text == nil {
		return "", nil, ErrInvalidProviderPayload
	}
	var segments []localSegment
	if parsed.Segments != nil {
		segments = *parsed.Segments
	}
	return *parsed.Text, segments, nil
}

// Node Services wraps sidecar HTTP errors in 502 or 503 responses and carries
// the original status in the Daemon's error code.
func mapLocalRelayHTTPStatus(status int, body []byte) error {
	if status != http.StatusBadGateway && status != http.StatusServiceUnavailable {
		return mapLocalHTTPStatus(status)
	}
	code := parseRelayErrorCode(body)
	if raw, ok := strings.CutPrefix(code, "SIDECAR_HTTP_"); ok && len(raw) == 3 {
		if inner, err := strconv.Atoi(raw); err == nil && inner >= 400 && inner <= 599 {
			return mapLocalHTTPStatus(inner)
		}
	}
	if status == http.StatusBadGateway && isPermanentLocalRelayCode(code) {
		return ErrProviderRejected
	}
	return ErrProviderFailure
}

func parseRelayErrorCode(body []byte) string {
	var envelope struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	if err := json.Unmarshal(body, &envelope); err != nil {
		return ""
	}
	return strings.ToUpper(strings.TrimSpace(envelope.Error.Code))
}

func isPermanentLocalRelayCode(code string) bool {
	switch code {
	case "TOOL_NOT_INSTALLED",
		"SPEECH_UNSUPPORTED",
		"LOCAL_SPEECH_UNSUPPORTED",
		"LOCAL_VOICE_ASR_UNSUPPORTED",
		"OWNER_MISMATCH",
		"INVALID_AUDIO",
		"TRANSCRIBE_INVALID_JSON":
		return true
	}
	return false
}

// mapLocalHTTPStatus maps local ASR sidecar and generic relay statuses to
// recovery errors. Computer offline (503) and temporary absence (404) stay
// retryable so recovery resumes once the owner's machine reconnects.
func mapLocalHTTPStatus(status int) error {
	switch {
	case status >= 200 && status < 300:
		return nil
	case status == http.StatusTooManyRequests:
		return ErrProviderRateLimited
	case status == http.StatusRequestTimeout, status == http.StatusGatewayTimeout:
		return ErrProviderTimeout
	case status == http.StatusNotFound:
		return ErrProviderFailure
	case status >= 400 && status < 500:
		return ErrProviderRejected
	default:
		return ErrProviderFailure
	}
}

func localSegments(text string, raw []localSegment, totalMS int64) []StreamingResult {
	if totalMS <= 0 {
		return nil
	}
	ordered := make([]localSegment, 0, len(raw))
	for _, seg := range raw {
		if strings.TrimSpace(seg.Text) == "" {
			continue
		}
		ordered = append(ordered, seg)
	}
	sort.SliceStable(ordered, func(i, j int) bool {
		if math.IsNaN(ordered[i].Start) || math.IsNaN(ordered[j].Start) {
			return false
		}
		return ordered[i].Start < ordered[j].Start
	})
	out := make([]StreamingResult, 0, len(ordered))
	var unplaced []string
	var previousEnd int64
	for _, seg := range ordered {
		trimmed := strings.TrimSpace(seg.Text)
		if trimmed == "" {
			continue
		}
		startMS := sanitizeSecondsToMS(seg.Start, previousEnd, totalMS)
		endMS := sanitizeSecondsToMS(seg.End, totalMS, totalMS)
		if startMS < previousEnd {
			startMS = previousEnd
		}
		if startMS >= totalMS {
			if len(out) > 0 {
				out[len(out)-1].Text = strings.TrimSpace(out[len(out)-1].Text + " " + trimmed)
				out[len(out)-1].EndMS = totalMS
			} else {
				unplaced = append(unplaced, trimmed)
			}
			continue
		}
		if endMS <= startMS {
			endMS = min(totalMS, startMS+1)
		}
		out = append(out, StreamingResult{
			Text:        trimmed,
			StartMS:     startMS,
			EndMS:       endMS,
			ProcessedMS: totalMS,
			Final:       true,
		})
		previousEnd = endMS
	}
	if len(out) > 0 {
		return out
	}
	if trimmed := strings.TrimSpace(text); trimmed != "" {
		return []StreamingResult{{
			Text:        trimmed,
			StartMS:     0,
			EndMS:       totalMS,
			ProcessedMS: totalMS,
			Final:       true,
		}}
	}
	if len(unplaced) > 0 {
		return []StreamingResult{{
			Text:        strings.Join(unplaced, " "),
			StartMS:     0,
			EndMS:       totalMS,
			ProcessedMS: totalMS,
			Final:       true,
		}}
	}
	return nil
}

func sanitizeSecondsToMS(seconds float64, fallbackMS, totalMS int64) int64 {
	if math.IsNaN(seconds) || math.IsInf(seconds, 0) {
		return clampInt64(fallbackMS, 0, totalMS)
	}
	return clampInt64(int64(math.Round(seconds*1000)), 0, totalMS)
}

func clampInt64(value, low, high int64) int64 {
	if value < low {
		return low
	}
	if value > high {
		return high
	}
	return value
}
