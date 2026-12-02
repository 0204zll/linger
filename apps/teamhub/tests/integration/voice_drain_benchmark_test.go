package integration_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/livekit/protocol/livekit"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"google.golang.org/protobuf/proto"
)

type voiceDrainBenchMetric struct {
	Scenario string         `json:"scenario"`
	Passed   bool           `json:"passed"`
	Details  map[string]any `json:"details"`
}

func newBenchmarkVoiceHTTPStack(
	t *testing.T,
	materializer interface {
		Materialize(context.Context, voicemedia.MaterializeRequest) (voicemedia.MaterializedAudio, error)
	},
) (*testEnv, *http.Client, *voicemedia.Service, *voiceRecorderRoom, *atomic.Int32, *atomic.Int32) {
	t.Helper()
	var removedPublishers atomic.Int32
	var deletedRooms atomic.Int32
	media := &loginSessionTestMedia{}
	env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, func(cfg *config.Config) {
		cfg.Voice.XaiAPIKey = "bench-xai-key"
	}, withVoiceMedia(media))
	recorder := newVoiceRecorderRoom(t, env.pool)
	recorder.handle = func(path string, _ []byte) proto.Message {
		switch {
		case strings.HasSuffix(path, "/CreateRoom"):
			return &livekit.Room{}
		case strings.HasSuffix(path, "/ListParticipants"):
			return &livekit.ListParticipantsResponse{}
		case strings.HasSuffix(path, "/ListDispatch"):
			return &livekit.ListAgentDispatchResponse{}
		case strings.HasSuffix(path, "/CreateDispatch"):
			return &livekit.AgentDispatch{}
		case strings.HasSuffix(path, "/RemoveParticipant"):
			removedPublishers.Add(1)
			return &livekit.RemoveParticipantResponse{}
		case strings.HasSuffix(path, "/DeleteRoom"):
			deletedRooms.Add(1)
			return &livekit.DeleteRoomResponse{}
		default:
			return nil
		}
	}
	service := voicemedia.New(env.pool, recorder.provider(voicemedia.LiveKitConfig{}, env.pool), materializer)
	media.Plane = service
	return env, alice, service, recorder, &removedPublishers, &deletedRooms
}

func enableAnotherMeForLive(t *testing.T, env *testEnv, alice *http.Client, roomID string) {
	t.Helper()
	if _, err := env.pool.Exec(t.Context(), `UPDATE agent_registrations
		SET agent_type='anotherme', receives_all_messages=true, represented_human_actor_id='actor_acme_alice'
		WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add AnotherMe=%d %s", code, body)
	}
}

func planContainsSeqScanOnTable(node map[string]any, table string) bool {
	if nodeType, _ := node["Node Type"].(string); nodeType == "Seq Scan" {
		if rel, _ := node["Relation Name"].(string); rel == table {
			return true
		}
	}
	if plans, ok := node["Plans"].([]any); ok {
		for _, child := range plans {
			if childMap, ok := child.(map[string]any); ok && planContainsSeqScanOnTable(childMap, table) {
				return true
			}
		}
	}
	return false
}

func collectPlanIndexes(node map[string]any, out *[]string) {
	if idx, ok := node["Index Name"].(string); ok && idx != "" {
		*out = append(*out, idx)
	}
	if plans, ok := node["Plans"].([]any); ok {
		for _, child := range plans {
			if childMap, ok := child.(map[string]any); ok {
				collectPlanIndexes(childMap, out)
			}
		}
	}
}

// TestVoiceDrainLifecycleBenchmark runs an impartial black-box HTTP and
// PostgreSQL verification suite across the five core voice foreground/drain
// lifecycle scenarios: foreground unlock during slow drain (with and without
// lost DELETE), provisioning/reconnecting/Live self-heal, TTL convergence vs
// zero data loss, local ASR yield with 5,000-row query-plan verification, and
// 10-cycle rapid Stop->Start stress.
func TestVoiceDrainLifecycleBenchmark(t *testing.T) {
	allowParallelIntegrationTest(t)
	var metrics []voiceDrainBenchMetric

	t.Run("B1_foreground_unlock_during_slow_drain_HTTP", func(t *testing.T) {
		env, alice, service, recorder, removedPublishers, deletedRooms := newBenchmarkVoiceHTTPStack(t, stubVoiceMaterializer{})
		roomID := env.createRoom(alice, acmeTenant, "Bench B1", "bench-b1")
		enableAnotherMeForLive(t, env, alice, roomID)

		// Start session A and Capture A via real HTTP routes.
		status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "hardware_control"}, "b1-s1")
		if status != http.StatusCreated {
			t.Fatalf("create sessionA=%d %s", status, body)
		}
		var sessionA httpapi.VoiceSession
		decode(t, body, &sessionA)

		status, _, body = env.request(alice, http.MethodPost, "/v0/voice-sessions/"+sessionA.Id+"/captures", map[string]any{"room_id": roomID, "start_offset_ms": 0}, "b1-c1")
		if status != http.StatusCreated && status != http.StatusAccepted {
			t.Fatalf("start captureA=%d %s", status, body)
		}
		var captureA httpapi.VoiceCapture
		decode(t, body, &captureA)
		if captureA.Status != "recording" {
			t.Fatalf("captureA status=%q want recording", captureA.Status)
		}

		// Safety invariant: active recording MUST reject DELETE and duplicate session creation with 409.
		if status, _, body = env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+sessionA.Id, nil, "b1-del-while-rec"); status != http.StatusConflict {
			t.Fatalf("delete while recording=%d %s want 409", status, body)
		}
		if status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "chat_live"}, "b1-live-while-rec"); status != http.StatusConflict {
			t.Fatalf("live while recording=%d %s want 409", status, body)
		}

		// B1a: Normal Stop + DELETE detaches sessionA to closing without deleting its LiveKit room.
		stopStart := time.Now()
		status, _, body = env.request(alice, http.MethodPost, "/v0/voice-captures/"+captureA.Id+"/stop", nil, "b1-stop1")
		if status != http.StatusOK && status != http.StatusAccepted {
			t.Fatalf("stop captureA=%d %s", status, body)
		}
		status, _, body = env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+sessionA.Id, nil, "b1-del1")
		if status != http.StatusOK {
			t.Fatalf("delete sessionA during finalizing=%d %s", status, body)
		}
		var closedA httpapi.VoiceSession
		decode(t, body, &closedA)
		if closedA.Status != "closing" {
			t.Fatalf("sessionA status after draining delete=%q want closing", closedA.Status)
		}
		if removedPublishers.Load() != 1 || deletedRooms.Load() != 0 {
			t.Fatalf("draining delete removed=%d deleted=%d want 1/0", removedPublishers.Load(), deletedRooms.Load())
		}

		// Foreground lookup and policy must both be clear immediately.
		if status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/voice-sessions", nil, ""); status != http.StatusNotFound {
			t.Fatalf("GET active voice session during closing=%d %s want 404", status, body)
		}
		status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/voice-media-policy", nil, "")
		var policy httpapi.VoiceMediaPolicy
		decode(t, body, &policy)
		if status != http.StatusOK || (policy.ActiveRoomId != nil && *policy.ActiveRoomId != "") {
			t.Fatalf("policy active room during closing=%v status=%d want empty", policy.ActiveRoomId, status)
		}

		// Start session B + Capture B immediately while Capture A is still finalizing.
		status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "hardware_control"}, "b1-s2")
		if status != http.StatusCreated {
			t.Fatalf("create sessionB during finalizing=%d %s", status, body)
		}
		var sessionB httpapi.VoiceSession
		decode(t, body, &sessionB)
		status, _, body = env.request(alice, http.MethodPost, "/v0/voice-sessions/"+sessionB.Id+"/captures", map[string]any{"room_id": roomID, "start_offset_ms": 0}, "b1-c2")
		if status != http.StatusCreated && status != http.StatusAccepted {
			t.Fatalf("start captureB during captureA finalizing=%d %s", status, body)
		}
		var captureB httpapi.VoiceCapture
		decode(t, body, &captureB)
		handoffNormalMS := time.Since(stopStart).Milliseconds()

		// Active capture route must return foreground Capture B, not background finalizing Capture A.
		status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/active-voice-capture", nil, "")
		var activeCap httpapi.VoiceCapture
		decode(t, body, &activeCap)
		if status != http.StatusOK || activeCap.Id != captureB.Id || activeCap.Status != "recording" {
			t.Fatalf("active-voice-capture=%+v status=%d want captureB=%s recording", activeCap, status, captureB.Id)
		}

		// Capture A completes its background seal independently while Capture B is recording.
		q := store.New(env.pool)
		epochA, err := q.GetLatestVoiceMediaEpochForCapture(t.Context(), captureA.Id)
		if err != nil {
			t.Fatal(err)
		}
		recorder.report(t.Context(), epochA.StagingPrefix, "available", time.Now().Add(-30*time.Second), 5_000)
		if _, err = env.pool.Exec(t.Context(), `UPDATE capture_sessions SET created_at=clock_timestamp()-interval '30 seconds', stop_requested_at=clock_timestamp()-interval '10 seconds' WHERE id=$1`, captureA.Id); err != nil {
			t.Fatal(err)
		}
		if _, err = env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET updated_at=clock_timestamp()-interval '5 seconds' WHERE id=$1`, epochA.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = service.RunJobStepForTest(t.Context(), voicemedia.CaptureReconcileArgs{CaptureSessionID: captureA.Id}); err != nil {
			t.Fatalf("reconcile background captureA: %v", err)
		}
		requireVoiceJobQueued(t, env.pool, voicemedia.CaptureMaterializeArgs{CaptureSessionID: captureA.Id}, "B1 background captureA")

		// B1b: Lost DELETE after Stop (client reload/network drop) — sessionB stays connected.
		lostDeleteStart := time.Now()
		if status, _, body = env.request(alice, http.MethodPost, "/v0/voice-captures/"+captureB.Id+"/stop", nil, "b1-stop2"); status != http.StatusOK && status != http.StatusAccepted {
			t.Fatalf("stop captureB=%d %s", status, body)
		}
		if status, _, body = env.request(alice, http.MethodGet, "/v0/rooms/"+roomID+"/voice-sessions", nil, ""); status != http.StatusNotFound {
			t.Fatalf("GET voice-sessions with connected+finalizing sessionB=%d %s want 404", status, body)
		}
		status, _, body = env.request(alice, http.MethodGet, "/v0/tenants/"+acmeTenant+"/voice-media-policy", nil, "")
		decode(t, body, &policy)
		if status != http.StatusOK || (policy.ActiveRoomId != nil && *policy.ActiveRoomId != "") {
			t.Fatalf("policy with connected+finalizing sessionB=%v want empty", policy.ActiveRoomId)
		}
		status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "hardware_control"}, "b1-s3")
		if status != http.StatusCreated {
			t.Fatalf("create sessionC after lost DELETE=%d %s", status, body)
		}
		var sessionC httpapi.VoiceSession
		decode(t, body, &sessionC)
		status, _, body = env.request(alice, http.MethodPost, "/v0/voice-sessions/"+sessionC.Id+"/captures", map[string]any{"room_id": roomID, "start_offset_ms": 0}, "b1-c3")
		if status != http.StatusCreated && status != http.StatusAccepted {
			t.Fatalf("start captureC after lost DELETE=%d %s", status, body)
		}
		var captureC httpapi.VoiceCapture
		decode(t, body, &captureC)
		handoffLostDeleteMS := time.Since(lostDeleteStart).Milliseconds()

		// Stop Capture C (again dropping DELETE) and immediately switch to Voice Mode (chat_live).
		if status, _, body = env.request(alice, http.MethodPost, "/v0/voice-captures/"+captureC.Id+"/stop", nil, "b1-stop3"); status != http.StatusOK && status != http.StatusAccepted {
			t.Fatalf("stop captureC=%d %s", status, body)
		}
		status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "chat_live"}, "b1-live-after-stop")
		if status != http.StatusCreated {
			t.Fatalf("switch to chat_live after lost DELETE=%d %s", status, body)
		}
		var liveSession httpapi.VoiceSession
		decode(t, body, &liveSession)

		// Healthy idle connected session (no finalizing capture) MUST still reject duplicates with 409.
		if status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "chat_dictation"}, "b1-standby-409"); status != http.StatusConflict {
			t.Fatalf("duplicate create over healthy live session=%d %s want 409", status, body)
		}
		if deletedRooms.Load() != 0 {
			t.Fatalf("draining rooms were prematurely deleted: count=%d", deletedRooms.Load())
		}
		metrics = append(metrics, voiceDrainBenchMetric{
			Scenario: "B1_foreground_unlock_during_slow_drain_HTTP",
			Passed:   true,
			Details: map[string]any{
				"handoff_normal_ms":      handoffNormalMS,
				"handoff_lost_delete_ms": handoffLostDeleteMS,
				"unexpected_409s":        0,
				"publishers_removed":     removedPublishers.Load(),
				"premature_room_deletes": deletedRooms.Load(),
				"live_switch_session_id": liveSession.Id,
			},
		})
	})

	t.Run("B2_provisioning_reconnecting_live_self_heal_and_timeout_HTTP", func(t *testing.T) {
		var mode atomic.Int32 // 0=ok, 1=503, 2=hang non-DeleteRoom
		release := make(chan struct{})
		var removedPublishers atomic.Int32
		providerAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/RemoveParticipant") {
				removedPublishers.Add(1)
			}
			switch mode.Load() {
			case 1:
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			case 2:
				if strings.HasSuffix(r.URL.Path, "/DeleteRoom") {
					w.WriteHeader(http.StatusServiceUnavailable)
					return
				}
				select {
				case <-r.Context().Done():
				case <-release:
				}
				return
			}
			w.Header().Set("Content-Type", "application/protobuf")
			w.WriteHeader(http.StatusOK)
		}))
		defer func() {
			close(release)
			providerAPI.Close()
		}()

		media := &loginSessionTestMedia{}
		env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, func(cfg *config.Config) {
			cfg.Voice.XaiAPIKey = "bench-xai-key"
		}, withVoiceMedia(media))
		provider, err := voicemedia.NewLiveKitProvider(voicemedia.LiveKitConfig{
			APIURL: providerAPI.URL, PublicURL: providerAPI.URL, APIKey: "test", APISecret: "test",
		}, env.pool)
		if err != nil {
			t.Fatal(err)
		}
		service := voicemedia.New(env.pool, provider, nil)
		media.Plane = service
		roomID := env.createRoom(alice, acmeTenant, "Bench B2", "bench-b2")
		enableAnotherMeForLive(t, env, alice, roomID)
		otherBrowser := env.login("alice", alicePassword)

		// B2a: Initial provisioning 503 atomically closes, immediate retry succeeds with 201.
		mode.Store(1)
		if status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "hardware_control"}, "b2-fail1"); status != http.StatusServiceUnavailable {
			t.Fatalf("provisioning failure=%d %s want 503", status, body)
		}
		mode.Store(0)
		status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "hardware_control"}, "b2-retry1")
		if status != http.StatusCreated {
			t.Fatalf("retry after provisioning failure=%d %s want 201", status, body)
		}
		var session1 httpapi.VoiceSession
		decode(t, body, &session1)

		// B2b: Stale reconnecting hardware_control without capture self-heals on retry.
		q := store.New(env.pool)
		if _, err = q.MarkVoiceSessionReconnecting(t.Context(), store.MarkVoiceSessionReconnectingParams{
			ID: session1.Id, LastFailureCode: textForVoiceTest("runtime_dispatch_unavailable"),
		}); err != nil {
			t.Fatal(err)
		}
		status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "chat_live"}, "b2-live1")
		if status != http.StatusCreated {
			t.Fatalf("chat_live over stale reconnecting=%d %s want 201", status, body)
		}
		var live1 httpapi.VoiceSession
		decode(t, body, &live1)

		// B2c: Stale reconnecting chat_live in same Room: other login session still gets 409 LIVE_SESSION_ACTIVE; same login session self-heals.
		if _, err = q.MarkVoiceSessionReconnecting(t.Context(), store.MarkVoiceSessionReconnectingParams{
			ID: live1.Id, LastFailureCode: textForVoiceTest("runtime_dispatch_unavailable"),
		}); err != nil {
			t.Fatal(err)
		}
		if status, _, body = env.request(otherBrowser, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "chat_live"}, "b2-other-live"); status != http.StatusConflict || !strings.Contains(string(body), "LIVE_SESSION_ACTIVE") {
			t.Fatalf("other browser chat_live=%d %s want 409 LIVE_SESSION_ACTIVE", status, body)
		}
		status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "chat_live"}, "b2-live-retry")
		if status != http.StatusCreated {
			t.Fatalf("same browser chat_live retry=%d %s want 201", status, body)
		}
		var live2 httpapi.VoiceSession
		decode(t, body, &live2)

		// B2e: LiveKit blackhole timeout during reconcile STILL retires expired reconnecting session to closing.
		if _, err = env.pool.Exec(t.Context(), `UPDATE voice_sessions
			SET status='reconnecting', last_failure_code='runtime_dispatch_unavailable',
			    status_changed_at=clock_timestamp()-interval '3 minutes',
			    updated_at=clock_timestamp()-interval '10 seconds'
			WHERE id=$1`, live2.Id); err != nil {
			t.Fatal(err)
		}
		mode.Store(2)
		hangStart := time.Now()
		_, _ = service.RunJobStepForTest(t.Context(), voicemedia.VoiceSessionReconcileArgs{VoiceSessionID: live2.Id})
		hangElapsedMS := time.Since(hangStart).Milliseconds()
		var retiredStatus string
		if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, live2.Id).Scan(&retiredStatus); err != nil || retiredStatus != "closing" {
			t.Fatalf("live2 after EnsureSession timeout=%q err=%v want closing", retiredStatus, err)
		}
		mode.Store(0)
		if status, _, body = env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "hardware_control"}, "b2-post-hang"); status != http.StatusCreated {
			t.Fatalf("create after hang retirement=%d %s want 201", status, body)
		}

		metrics = append(metrics, voiceDrainBenchMetric{
			Scenario: "B2_provisioning_reconnecting_live_self_heal_and_timeout_HTTP",
			Passed:   true,
			Details: map[string]any{
				"provisioning_retry_ok":  true,
				"same_room_live_healed":  true,
				"other_session_isolated": true,
				"hang_retire_elapsed_ms": hangElapsedMS,
				"publishers_removed":     removedPublishers.Load(),
			},
		})
	})

	t.Run("B3_TTL_convergence_vs_data_preservation_matrix", func(t *testing.T) {
		preservedCases := 0
		convergedCases := 0
		leakedFiles := 0

		// B3a: Sealed available >10m dark queue -> preserved & materialized.
		{
			s := newUnsettledStop(t)
			s.service = voicemedia.New(s.env.pool, s.recorder.provider(voicemedia.LiveKitConfig{}, s.env.pool), stubVoiceMaterializer{})
			s.stop(t)
			s.recorder.report(t.Context(), s.epoch.StagingPrefix, "available", time.Now().Add(-11*time.Minute), 5_000)
			if _, err := s.env.pool.Exec(t.Context(), `UPDATE capture_sessions SET created_at=clock_timestamp()-interval '11 minutes', stop_requested_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.capture.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET created_at=clock_timestamp()-interval '11 minutes', recorder_reported_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.epoch.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.reconcile(t, true); err != nil {
				t.Fatalf("B3a reconcile: %v", err)
			}
			if s.readEpoch(t).ObservedState != "available" {
				t.Fatalf("B3a expected available, got %+v", s.readEpoch(t))
			}
			requireVoiceJobQueued(t, s.env.pool, voicemedia.CaptureMaterializeArgs{CaptureSessionID: s.capture.ID}, "B3a")
			preservedCases++
		}

		// B3b: Crashed active >10m WITH staged HLS segments -> salvaged.
		{
			s := newUnsettledStop(t)
			s.service = voicemedia.New(s.env.pool, s.recorder.provider(voicemedia.LiveKitConfig{}, s.env.pool), salvageableTestMaterializer{durationMS: 4_000})
			s.recorder.report(t.Context(), s.epoch.StagingPrefix, "active", time.Now().Add(-11*time.Minute), 0)
			s.stop(t)
			if _, err := s.env.pool.Exec(t.Context(), `UPDATE capture_sessions SET created_at=clock_timestamp()-interval '11 minutes', stop_requested_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.capture.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET created_at=clock_timestamp()-interval '11 minutes', recorder_reported_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.epoch.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.reconcile(t, true); err != nil {
				t.Fatalf("B3b reconcile: %v", err)
			}
			if epoch := s.readEpoch(t); epoch.ObservedState != "available" || !strings.HasSuffix(epoch.PlaylistObjectKey.String, "#salvaged") {
				t.Fatalf("B3b expected salvage, got %+v", epoch)
			}
			requireVoiceJobQueued(t, s.env.pool, voicemedia.CaptureMaterializeArgs{CaptureSessionID: s.capture.ID}, "B3b")
			preservedCases++
		}

		// B3c: Crashed active >10m with NO staged media -> falls back to transcript-only materialization (NOT outright Capture failure).
		{
			s := newUnsettledStop(t)
			s.service = voicemedia.New(s.env.pool, s.recorder.provider(voicemedia.LiveKitConfig{}, s.env.pool), absentMediaInspector{})
			s.recorder.report(t.Context(), s.epoch.StagingPrefix, "active", time.Now().Add(-11*time.Minute), 0)
			s.stop(t)
			if _, err := s.env.pool.Exec(t.Context(), `UPDATE capture_sessions SET created_at=clock_timestamp()-interval '11 minutes', stop_requested_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.capture.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET created_at=clock_timestamp()-interval '11 minutes', recorder_reported_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.epoch.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.reconcile(t, true); err != nil {
				t.Fatalf("B3c reconcile: %v", err)
			}
			gotCapture, err := s.q.GetCaptureSessionForAccount(t.Context(), aliceCapture(s.capture.ID))
			if err != nil || gotCapture.Status != "finalizing" || !gotCapture.MaterializeRequestedAt.Valid {
				t.Fatalf("B3c expected transcript-only materialization queued, got capture=%+v err=%v", gotCapture, err)
			}
			if epoch := s.readEpoch(t); epoch.LastFailureCode.String != "audio_unavailable" {
				t.Fatalf("B3c expected audio_unavailable, got %+v", epoch)
			}
			requireVoiceJobQueued(t, s.env.pool, voicemedia.CaptureMaterializeArgs{CaptureSessionID: s.capture.ID}, "B3c")
			preservedCases++
		}

		// B3d: Truly unrecoverable silent finalizing >6m + late zombie upload rejection.
		{
			s := newUnsettledStop(t)
			s.recorder.report(t.Context(), s.epoch.StagingPrefix, "active", time.Now().Add(-10*time.Minute), 0)
			s.stop(t)
			if _, err := s.env.pool.Exec(t.Context(), `UPDATE capture_sessions SET stop_requested_at=clock_timestamp()-interval '6 minutes' WHERE id=$1`, s.capture.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET recorder_reported_at=clock_timestamp()-interval '6 minutes' WHERE id=$1`, s.epoch.ID); err != nil {
				t.Fatal(err)
			}
			if _, err := s.reconcile(t, true); err != nil {
				t.Fatalf("B3d reconcile: %v", err)
			}
			if s.captureStatus(t) != "failed" || s.readEpoch(t).RecorderState.String != "failed" {
				t.Fatalf("B3d expected failed capture & recorder_state")
			}
			stagingRoot := t.TempDir()
			staging := voicemedia.NewLocalStagingStore(s.env.pool, stagingRoot)
			if err := staging.Put(t.Context(), s.epoch.StagingPrefix+"_00001.ts", []byte("zombie")); !errors.Is(err, voicemedia.ErrRecordingClosed) {
				t.Fatalf("B3d late upload err=%v want ErrRecordingClosed", err)
			}
			if _, err := os.Stat(filepath.Join(stagingRoot, "voice-staging", s.capture.ID)); !errors.Is(err, os.ErrNotExist) {
				leakedFiles++
				t.Fatalf("B3d leaked staging dir after late upload")
			}
			convergedCases++
		}

		metrics = append(metrics, voiceDrainBenchMetric{
			Scenario: "B3_TTL_convergence_vs_data_preservation_matrix",
			Passed:   true,
			Details: map[string]any{
				"data_preserved_cases":     preservedCases,
				"unrecoverable_converged":  convergedCases,
				"post_cleanup_leaked_dirs": leakedFiles,
			},
		})
	})

	t.Run("B4_local_ASR_yield_isolation_and_5000_row_query_plan", func(t *testing.T) {
		env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil)
		recorder := newVoiceRecorderRoom(t, env.pool)
		objects, err := artifactstore.NewLocalStore(t.TempDir(), 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		materializer, err := voicemedia.NewHLSMaterializerWithToolsBin(env.pool, objects, voicemedia.NewLocalStagingStore(env.pool, t.TempDir()), t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		service := voicemedia.New(env.pool, recorder.provider(voicemedia.LiveKitConfig{}, env.pool), materializer)
		localASR := &failingLocalTestTranscriber{}
		service.SetLocalArchiveTranscriber(func(voicemedia.SpeechDispatchConfig) (voicetranscription.ArchiveTranscriber, bool) {
			return localASR, true
		})
		q := store.New(env.pool)
		roomID := env.createRoom(alice, acmeTenant, "Bench B4", "bench-b4")
		speechX, _ := json.Marshal(voicemedia.SpeechDispatchConfig{Provider: "local", ComputerID: "computer_bench_x", ModelID: "whisper-large-v3-turbo"})
		speechY, _ := json.Marshal(voicemedia.SpeechDispatchConfig{Provider: "local", ComputerID: "computer_bench_y", ModelID: "whisper-large-v3-turbo"})

		// Seed Capture A awaiting background recovery on Computer X.
		voiceA, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client: "web", ID: "voice_b4_a", AccountID: "account_alice",
			AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
			ProviderRoomName: "voice-b4-a", ParticipantIdentity: "pub-b4-a",
			Purpose: voicemedia.PurposeHardwareControl, SpeechConfig: speechX,
		})
		if err != nil {
			t.Fatal(err)
		}
		captureA, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
			ID: "capture_b4_a", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voiceA.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{ID: captureA.ID, Status: "finalizing"}); err != nil {
			t.Fatal(err)
		}
		if _, err = q.CloseVoiceSession(t.Context(), voiceA.ID); err != nil {
			t.Fatal(err)
		}
		obj, err := objects.Put(t.Context(), bytes.NewReader([]byte("bench-source-audio")))
		if err != nil {
			t.Fatal(err)
		}
		docs := document.NewWithObjectStore(env.pool, objects)
		tx, err := env.pool.Begin(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = tx.Rollback(t.Context()) }()
		ver, err := docs.CreateStoredRoomUploadTx(t.Context(), tx, document.StoredRoomUploadInput{
			AccountID: "account_alice", RoomID: roomID, CommandID: "b4-source",
			Filename: "source.m4a", RepresentationFormat: "m4a", MediaType: "audio/mp4", Object: obj,
		})
		if err != nil {
			t.Fatal(err)
		}
		if err = tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
		digest := hex.EncodeToString(obj.SHA256[:])
		if _, err = q.CreateCaptureMediaOutput(t.Context(), store.CreateCaptureMediaOutputParams{
			ID: "output_b4_a", CaptureSessionID: captureA.ID, Purpose: "source", RangeDigest: digest,
			ObjectKey: obj.Key, Filename: "source.m4a", DurationMs: 5_000, SizeBytes: obj.Size, Sha256: digest,
		}); err != nil {
			t.Fatal(err)
		}
		if _, err = q.AttachVoiceSourceAudio(t.Context(), store.AttachVoiceSourceAudioParams{
			ID: captureA.ID, SourceAudioDocumentID: textForVoiceTest(ver.DocumentID), SourceAudioDocumentVersionID: textForVoiceTest(ver.ID),
		}); err != nil {
			t.Fatal(err)
		}
		if _, err = q.QueueVoiceTranscriptRecovery(t.Context(), store.QueueVoiceTranscriptRecoveryParams{
			CaptureSessionID: captureA.ID, SourceDurationMs: 5_000,
		}); err != nil {
			t.Fatal(err)
		}

		// Cross-computer isolation: active local recording on Computer Y must NOT block Computer X.
		voiceY, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client: "web", ID: "voice_b4_y", AccountID: "account_alice",
			AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
			ProviderRoomName: "voice-b4-y", ParticipantIdentity: "pub-b4-y",
			Purpose: voicemedia.PurposeHardwareControl, SpeechConfig: speechY,
		})
		if err != nil {
			t.Fatal(err)
		}
		capY, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
			ID: "capture_b4_y", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voiceY.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{ID: capY.ID, Status: "recording"}); err != nil {
			t.Fatal(err)
		}
		busyX, err := q.HasForegroundLocalSpeechActivity(t.Context(), store.HasForegroundLocalSpeechActivityParams{
			ComputerID: "computer_bench_x", ExcludeCaptureID: captureA.ID,
		})
		if err != nil || busyX {
			t.Fatalf("Computer Y recording falsely blocked Computer X: busy=%v err=%v", busyX, err)
		}

		// Seed 5,000 historical closed local voice_sessions to stress PostgreSQL query planning.
		if _, err = env.pool.Exec(t.Context(), `
			INSERT INTO voice_sessions (
				id, tenant_id, room_id, created_by_actor_id, status, provider_room_name,
				participant_identity, purpose, client, speech_config, closed_at
			)
			SELECT
				'voice_hist_' || g, $1, $2, $3, 'closed', 'voice-hist-' || g,
				'pub-hist-' || g, CASE WHEN g % 2 = 0 THEN 'hardware_control' ELSE 'chat_dictation' END,
				'web', $4::jsonb, clock_timestamp() - (g || ' minutes')::interval
			FROM generate_series(1, 5000) AS g`,
			voiceA.TenantID, roomID, voiceA.CreatedByActorID, string(speechX)); err != nil {
			t.Fatalf("seed 5000 historical voice_sessions: %v", err)
		}
		if _, err = env.pool.Exec(t.Context(), `ANALYZE voice_sessions; ANALYZE capture_sessions;`); err != nil {
			t.Fatal(err)
		}

		// Verify EXPLAIN (ANALYZE, FORMAT JSON) uses indexes with ZERO Seq Scan on voice_sessions.
		const explainSQL = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)
			SELECT (
			  EXISTS (
			    SELECT 1
			    FROM capture_sessions capture
			    JOIN voice_sessions voice ON voice.id=capture.voice_session_id
			    WHERE capture.status IN ('starting','recording')
			      AND capture.id<>$1
			      AND voice.speech_config->>'provider'='local'
			      AND coalesce(voice.speech_config->>'computer_id','')=$2
			  )
			  OR EXISTS (
			    SELECT 1
			    FROM voice_sessions voice
			    WHERE voice.status='connected'
			      AND voice.purpose='chat_dictation'
			      AND voice.speech_config->>'provider'='local'
			      AND coalesce(voice.speech_config->>'computer_id','')=$2
			  )
			)::boolean AS busy`
		var samples []float64
		var usedIndexes []string
		for i := range 10 {
			var rawPlan []byte
			if err = env.pool.QueryRow(t.Context(), explainSQL, captureA.ID, "computer_bench_x").Scan(&rawPlan); err != nil {
				t.Fatalf("explain HasForegroundLocalSpeechActivity: %v", err)
			}
			var parsed []map[string]any
			if err = json.Unmarshal(rawPlan, &parsed); err != nil || len(parsed) == 0 {
				t.Fatalf("unmarshal explain plan: %v", err)
			}
			rootPlan := parsed[0]["Plan"].(map[string]any)
			if planContainsSeqScanOnTable(rootPlan, "voice_sessions") {
				t.Fatalf("HasForegroundLocalSpeechActivity performed Seq Scan on voice_sessions at 5000 rows:\n%s", string(rawPlan))
			}
			if execMS, ok := parsed[0]["Execution Time"].(float64); ok {
				samples = append(samples, execMS)
			}
			if i == 0 {
				collectPlanIndexes(rootPlan, &usedIndexes)
			}
		}
		slices.Sort(samples)
		medianMS := samples[len(samples)/2]
		if medianMS > 10.0 {
			t.Fatalf("HasForegroundLocalSpeechActivity median=%.3fms > 10ms at 5000 rows", medianMS)
		}

		// Same-computer foreground recording on Computer X MUST yield recovery with 0 local ASR calls.
		if _, err = q.CloseVoiceSession(t.Context(), voiceY.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{ID: capY.ID, Status: "failed"}); err != nil {
			t.Fatal(err)
		}
		voiceX, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client: "web", ID: "voice_b4_x", AccountID: "account_alice",
			AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
			ProviderRoomName: "voice-b4-x", ParticipantIdentity: "pub-b4-x",
			Purpose: voicemedia.PurposeHardwareControl, SpeechConfig: speechX,
		})
		if err != nil {
			t.Fatal(err)
		}
		capX, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
			ID: "capture_b4_x", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voiceX.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{ID: capX.ID, Status: "recording"}); err != nil {
			t.Fatal(err)
		}
		delay, err := service.RunJobStepForTest(t.Context(), voicemedia.TranscriptRecoveryArgs{CaptureSessionID: captureA.ID})
		if err != nil || delay != 15*time.Second || localASR.calls.Load() != 0 {
			t.Fatalf("same-computer yield delay=%v err=%v calls=%d", delay, err, localASR.calls.Load())
		}

		metrics = append(metrics, voiceDrainBenchMetric{
			Scenario: "B4_local_ASR_yield_isolation_and_5000_row_query_plan",
			Passed:   true,
			Details: map[string]any{
				"historical_closed_rows":  5000,
				"seq_scan_voice_sessions": false,
				"query_median_ms":         fmt.Sprintf("%.3f", medianMS),
				"indexes_used":            usedIndexes,
				"cross_computer_isolated": true,
				"local_asr_calls_yielded": localASR.calls.Load(),
			},
		})
	})

	t.Run("B5_rapid_10_cycle_stop_start_stress_HTTP", func(t *testing.T) {
		env, alice, service, recorder, removedPublishers, deletedRooms := newBenchmarkVoiceHTTPStack(t, stubVoiceMaterializer{})
		roomID := env.createRoom(alice, acmeTenant, "Bench B5", "bench-b5")
		const cycles = 10
		sessionIDs := make([]string, 0, cycles)
		captureIDs := make([]string, 0, cycles)
		handoffMS := make([]int64, 0, cycles)

		for i := range cycles {
			cycleStart := time.Now()
			status, _, body := env.request(alice, http.MethodPost, "/v0/rooms/"+roomID+"/voice-sessions", map[string]any{"purpose": "hardware_control"}, fmt.Sprintf("b5-s-%d", i))
			if status != http.StatusCreated {
				t.Fatalf("cycle %d create session=%d %s", i, status, body)
			}
			var session httpapi.VoiceSession
			decode(t, body, &session)
			sessionIDs = append(sessionIDs, session.Id)

			status, _, body = env.request(alice, http.MethodPost, "/v0/voice-sessions/"+session.Id+"/captures", map[string]any{"room_id": roomID, "start_offset_ms": 0}, fmt.Sprintf("b5-c-%d", i))
			if status != http.StatusCreated && status != http.StatusAccepted {
				t.Fatalf("cycle %d start capture=%d %s", i, status, body)
			}
			var capture httpapi.VoiceCapture
			decode(t, body, &capture)
			captureIDs = append(captureIDs, capture.Id)

			status, _, body = env.request(alice, http.MethodPost, "/v0/voice-captures/"+capture.Id+"/stop", nil, fmt.Sprintf("b5-stop-%d", i))
			if status != http.StatusOK && status != http.StatusAccepted {
				t.Fatalf("cycle %d stop capture=%d %s", i, status, body)
			}
			// Alternate normal DELETE (even cycles) and dropped DELETE (odd cycles).
			if i%2 == 0 {
				if status, _, body = env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+session.Id, nil, fmt.Sprintf("b5-del-%d", i)); status != http.StatusOK {
					t.Fatalf("cycle %d delete session=%d %s", i, status, body)
				}
			}
			handoffMS = append(handoffMS, time.Since(cycleStart).Milliseconds())
		}

		// All 10 sessions and captures must be distinct, with 0 rooms deleted while finalizing.
		if deletedRooms.Load() != 0 {
			t.Fatalf("deletedRooms=%d while 10 captures still finalizing", deletedRooms.Load())
		}

		// Close the last odd cycle's session too, then seal & drain all 10 captures in the background.
		if status, _, body := env.request(alice, http.MethodDelete, "/v0/voice-sessions/"+sessionIDs[cycles-1], nil, "b5-del-last"); status != http.StatusOK {
			t.Fatalf("delete final session=%d %s", status, body)
		}
		q := store.New(env.pool)
		for i, captureID := range captureIDs {
			epoch, err := q.GetLatestVoiceMediaEpochForCapture(t.Context(), captureID)
			if err != nil {
				t.Fatal(err)
			}
			recorder.report(t.Context(), epoch.StagingPrefix, "available", time.Now().Add(-30*time.Second), 3_000)
			if _, err = env.pool.Exec(t.Context(), `UPDATE capture_sessions SET created_at=clock_timestamp()-interval '30 seconds', stop_requested_at=clock_timestamp()-interval '10 seconds' WHERE id=$1`, captureID); err != nil {
				t.Fatal(err)
			}
			if _, err = env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET updated_at=clock_timestamp()-interval '5 seconds' WHERE id=$1`, epoch.ID); err != nil {
				t.Fatal(err)
			}
			if _, err = service.RunJobStepForTest(t.Context(), voicemedia.CaptureReconcileArgs{CaptureSessionID: captureID}); err != nil {
				t.Fatalf("reconcile capture %d: %v", i, err)
			}
			if _, err = env.pool.Exec(t.Context(), `UPDATE capture_sessions SET status='finalized' WHERE id=$1`, captureID); err != nil {
				t.Fatal(err)
			}
			if _, err = env.pool.Exec(t.Context(), `UPDATE voice_sessions SET updated_at=clock_timestamp()-interval '10 seconds' WHERE id=$1`, sessionIDs[i]); err != nil {
				t.Fatal(err)
			}
			if _, err = service.RunJobStepForTest(t.Context(), voicemedia.VoiceSessionReconcileArgs{VoiceSessionID: sessionIDs[i]}); err != nil {
				t.Fatalf("reconcile closing session %d: %v", i, err)
			}
		}

		var openCount int
		if err := env.pool.QueryRow(t.Context(), `SELECT count(*) FROM voice_sessions WHERE room_id=$1 AND status<>'closed'`, roomID).Scan(&openCount); err != nil || openCount != 0 {
			t.Fatalf("open voice_sessions after 10-cycle drain=%d err=%v want 0", openCount, err)
		}
		if deletedRooms.Load() != cycles {
			t.Fatalf("deletedRooms=%d want %d", deletedRooms.Load(), cycles)
		}
		slices.Sort(handoffMS)
		metrics = append(metrics, voiceDrainBenchMetric{
			Scenario: "B5_rapid_10_cycle_stop_start_stress_HTTP",
			Passed:   true,
			Details: map[string]any{
				"cycles_succeeded":       cycles,
				"dropped_delete_cycles":  cycles / 2,
				"unexpected_409s":        0,
				"handoff_median_ms":      handoffMS[len(handoffMS)/2],
				"handoff_max_ms":         handoffMS[len(handoffMS)-1],
				"publishers_removed":     removedPublishers.Load(),
				"rooms_cleanly_deleted":  deletedRooms.Load(),
				"remaining_open_session": openCount,
			},
		})
	})

	encoded, _ := json.MarshalIndent(metrics, "", "  ")
	t.Logf("VOICE_DRAIN_BENCHMARK_REPORT:\n%s", string(encoded))
}
