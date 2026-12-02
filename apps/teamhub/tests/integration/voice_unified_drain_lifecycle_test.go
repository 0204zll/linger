package integration_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/livekit/protocol/livekit"
	artifactstore "github.com/simplexai-labs/linger/apps/teamhub/internal/artifact"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicemedia"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicetranscription"
	"google.golang.org/protobuf/proto"
)

func TestVoiceClosingSessionReleasesForegroundLockWhileDrainingCapture(t *testing.T) {
	allowParallelIntegrationTest(t)
	var removedPublishers atomic.Int32
	var deletedRooms atomic.Int32
	providerAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/RemoveParticipant"):
			removedPublishers.Add(1)
		case strings.HasSuffix(r.URL.Path, "/DeleteRoom"):
			deletedRooms.Add(1)
		}
		w.Header().Set("Content-Type", "application/protobuf")
		w.WriteHeader(http.StatusOK)
	}))
	defer providerAPI.Close()

	env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil)
	provider, err := voicemedia.NewLiveKitProvider(voicemedia.LiveKitConfig{
		APIURL: providerAPI.URL, PublicURL: providerAPI.URL, APIKey: "test", APISecret: "test",
	}, env.pool)
	if err != nil {
		t.Fatal(err)
	}
	service := voicemedia.New(env.pool, provider, nil)
	q := store.New(env.pool)
	roomID := env.createRoom(alice, acmeTenant, "Voice unified drain", "voice-unified-drain")
	authSession := loginSessionOf(t, env, "account_alice").String

	sessionA, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeHardwareControl,
	})
	if err != nil {
		t.Fatalf("create sessionA: %v", err)
	}
	captureA, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
		ID: "capture_drain_a", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: sessionA.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.CreateVoiceMediaEpoch(t.Context(), store.CreateVoiceMediaEpochParams{
		ID: "epoch_drain_a", VoiceSessionID: sessionA.ID, CaptureSessionID: captureA.ID,
		StagingPrefix: "voice-staging/capture_drain_a/epoch-0",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{
		ID: captureA.ID, Status: "recording",
	}); err != nil {
		t.Fatal(err)
	}

	// Closing while Capture is actively recording must still fail with conflict.
	if _, err = service.CloseVoiceSession(t.Context(), "account_alice", sessionA.ID); !errors.Is(err, voicemedia.ErrCaptureConflict) {
		t.Fatalf("close while recording err=%v want ErrCaptureConflict", err)
	}

	// Stop moves Capture to finalizing; closing sessionA now detaches it to
	// closing immediately (disconnecting only the human publisher while keeping
	// the LiveKit room alive for recorder seal / ASR tail flush).
	if stopped, stopErr := service.EndCapture(t.Context(), voicemedia.EndCaptureRequest{
		AccountID: "account_alice", CaptureSessionID: captureA.ID,
	}); stopErr != nil || stopped.Status != "finalizing" {
		t.Fatalf("stop captureA: %+v err=%v", stopped, stopErr)
	}
	closedA, err := service.CloseVoiceSession(t.Context(), "account_alice", sessionA.ID)
	if err != nil || closedA.Status != "closing" {
		t.Fatalf("close sessionA while finalizing=%+v err=%v", closedA, err)
	}
	if removedPublishers.Load() != 1 || deletedRooms.Load() != 0 {
		t.Fatalf("draining close removed=%d deleted=%d want removed=1 deleted=0", removedPublishers.Load(), deletedRooms.Load())
	}

	// Foreground queries and policy no longer return the closing session.
	if _, err = service.GetActiveVoiceSession(t.Context(), "account_alice", authSession, roomID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetActiveVoiceSession during closing err=%v want ErrNoRows", err)
	}
	policyRow, err := q.GetVoiceMediaPolicyForAccount(t.Context(), store.GetVoiceMediaPolicyForAccountParams{
		TenantID: acmeTenant, AccountID: "account_alice", AuthSessionID: authSession,
	})
	if err != nil || policyRow.LivekitRoomID != "" {
		t.Fatalf("policy active room during closing=%q err=%v", policyRow.LivekitRoomID, err)
	}

	// A brand-new foreground session can start immediately on the same login
	// session while sessionA is still closing and captureA is still finalizing.
	sessionB, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeHardwareControl,
	})
	if err != nil || sessionB.Status != "connected" || sessionB.ID == sessionA.ID {
		t.Fatalf("create sessionB while sessionA closing=%+v err=%v", sessionB, err)
	}

	// Once captureA exits finalizing (e.g. enters recovering), reconciling
	// sessionA deletes its old LiveKit room and closes it without affecting sessionB.
	if _, err = env.pool.Exec(t.Context(), `UPDATE capture_sessions SET status='recovering' WHERE id=$1`, captureA.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = env.pool.Exec(t.Context(), `UPDATE voice_sessions SET updated_at=clock_timestamp()-interval '10 seconds' WHERE id=$1`, sessionA.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = service.RunJobStepForTest(t.Context(), voicemedia.VoiceSessionReconcileArgs{VoiceSessionID: sessionA.ID}); err != nil {
		t.Fatalf("reconcile closing sessionA: %v", err)
	}
	if deletedRooms.Load() != 1 {
		t.Fatalf("deletedRooms=%d want 1", deletedRooms.Load())
	}
	var statusA, statusB string
	if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, sessionA.ID).Scan(&statusA); err != nil || statusA != "closed" {
		t.Fatalf("sessionA status=%q err=%v", statusA, err)
	}
	if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, sessionB.ID).Scan(&statusB); err != nil || statusB != "connected" {
		t.Fatalf("sessionB status=%q err=%v", statusB, err)
	}
}

func TestVoiceCreateSessionRecoversFromProvisioningFailureAndStaleReconnecting(t *testing.T) {
	allowParallelIntegrationTest(t)
	var failLiveKit atomic.Bool
	providerAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failLiveKit.Load() {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/protobuf")
		w.WriteHeader(http.StatusOK)
	}))
	defer providerAPI.Close()

	env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil)
	provider, err := voicemedia.NewLiveKitProvider(voicemedia.LiveKitConfig{
		APIURL: providerAPI.URL, PublicURL: providerAPI.URL, APIKey: "test", APISecret: "test",
	}, env.pool)
	if err != nil {
		t.Fatal(err)
	}
	service := voicemedia.New(env.pool, provider, nil)
	q := store.New(env.pool)
	roomID := env.createRoom(alice, acmeTenant, "Voice create recovery", "voice-create-recovery")
	authSession := loginSessionOf(t, env, "account_alice").String

	// 1. Initial EnsureSession failure must move the newly provisioned row to
	// closing immediately so the retry does not hit 409.
	failLiveKit.Store(true)
	failedSession, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeHardwareControl,
	})
	if !errors.Is(err, voicemedia.ErrProviderUnavailable) {
		t.Fatalf("failed create err=%v want ErrProviderUnavailable", err)
	}
	var failedStatus string
	if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, failedSession.ID).Scan(&failedStatus); err != nil || failedStatus != "closing" {
		t.Fatalf("failed provisioning session status=%q err=%v want closing", failedStatus, err)
	}

	failLiveKit.Store(false)
	recovered, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeHardwareControl,
	})
	if err != nil || recovered.Status != "connected" {
		t.Fatalf("retry create after provisioning failure=%+v err=%v", recovered, err)
	}

	// 2. A healthy connected session still rejects a duplicate create (409).
	if _, err = service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeChatDictation,
	}); !errors.Is(err, voicemedia.ErrCaptureConflict) {
		t.Fatalf("create over healthy connected session err=%v want ErrCaptureConflict", err)
	}

	// 3. A reconnecting session with no active recording Capture is automatically
	// detached to closing when a new session is created.
	if _, err = q.MarkVoiceSessionReconnecting(t.Context(), store.MarkVoiceSessionReconnectingParams{
		ID: recovered.ID, LastFailureCode: pgtype.Text{String: "runtime_dispatch_unavailable", Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	replacement, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeHardwareControl,
	})
	if err != nil || replacement.Status != "connected" || replacement.ID == recovered.ID {
		t.Fatalf("create over stale reconnecting session=%+v err=%v", replacement, err)
	}
	var detachedStatus string
	if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, recovered.ID).Scan(&detachedStatus); err != nil || detachedStatus != "closing" {
		t.Fatalf("detached reconnecting session status=%q err=%v want closing", detachedStatus, err)
	}

	// 4. A reconnecting session that still owns an active recording Capture is
	// NOT detached and keeps returning ErrCaptureConflict.
	if _, err = q.MarkVoiceSessionReconnecting(t.Context(), store.MarkVoiceSessionReconnectingParams{
		ID: replacement.ID, LastFailureCode: pgtype.Text{String: "runtime_dispatch_unavailable", Valid: true},
	}); err != nil {
		t.Fatal(err)
	}
	activeCapture, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
		ID: "capture_keep_recording", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: replacement.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{
		ID: activeCapture.ID, Status: "recording",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeChatDictation,
	}); !errors.Is(err, voicemedia.ErrCaptureConflict) {
		t.Fatalf("create over reconnecting session with active recording err=%v want ErrCaptureConflict", err)
	}
}

func TestVoiceUniversalTTLsSettleIdleClosingStartingAndSilentFinalizing(t *testing.T) {
	allowParallelIntegrationTest(t)

	t.Run("idle reconnecting session closes unconditionally after TTL", func(t *testing.T) {
		var failAll atomic.Bool
		failAll.Store(true)
		providerAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/DeleteRoom") {
				w.Header().Set("Content-Type", "application/protobuf")
				w.WriteHeader(http.StatusOK)
				return
			}
			if failAll.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/protobuf")
			w.WriteHeader(http.StatusOK)
		}))
		defer providerAPI.Close()

		env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil)
		provider, err := voicemedia.NewLiveKitProvider(voicemedia.LiveKitConfig{
			APIURL: providerAPI.URL, PublicURL: providerAPI.URL, APIKey: "test", APISecret: "test",
		}, env.pool)
		if err != nil {
			t.Fatal(err)
		}
		service := voicemedia.New(env.pool, provider, nil)
		q := store.New(env.pool)
		roomID := env.createRoom(alice, acmeTenant, "Voice idle TTL", "voice-idle-ttl")
		voice, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client: "web", ID: "voice_idle_ttl", AccountID: "account_alice",
			AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
			ProviderRoomName: "voice-idle-ttl", ParticipantIdentity: "publisher-idle-ttl",
			Purpose: voicemedia.PurposeHardwareControl,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = env.pool.Exec(t.Context(), `UPDATE voice_sessions
			SET status='reconnecting', last_failure_code='runtime_dispatch_unavailable',
			    status_changed_at=clock_timestamp()-interval '3 minutes',
			    updated_at=clock_timestamp()-interval '10 seconds'
			WHERE id=$1`, voice.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = service.RunJobStepForTest(t.Context(), voicemedia.VoiceSessionReconcileArgs{VoiceSessionID: voice.ID}); err != nil {
			t.Fatalf("reconcile expired idle session: %v", err)
		}
		var status string
		if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, voice.ID).Scan(&status); err != nil || status != "closed" {
			t.Fatalf("expired idle session status=%q err=%v want closed", status, err)
		}
	})

	t.Run("closing session force-closes after hard TTL even when DeleteRoom fails", func(t *testing.T) {
		providerAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
		}))
		defer providerAPI.Close()

		env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil)
		provider, err := voicemedia.NewLiveKitProvider(voicemedia.LiveKitConfig{
			APIURL: providerAPI.URL, PublicURL: providerAPI.URL, APIKey: "test", APISecret: "test",
		}, env.pool)
		if err != nil {
			t.Fatal(err)
		}
		service := voicemedia.New(env.pool, provider, nil)
		q := store.New(env.pool)
		roomID := env.createRoom(alice, acmeTenant, "Voice close TTL", "voice-close-ttl")
		voice, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client: "web", ID: "voice_close_ttl", AccountID: "account_alice",
			AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
			ProviderRoomName: "voice-close-ttl", ParticipantIdentity: "publisher-close-ttl",
			Purpose: voicemedia.PurposeHardwareControl,
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = env.pool.Exec(t.Context(), `UPDATE voice_sessions
			SET status='closing', status_changed_at=clock_timestamp()-interval '6 minutes',
			    updated_at=clock_timestamp()-interval '10 seconds'
			WHERE id=$1`, voice.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = service.RunJobStepForTest(t.Context(), voicemedia.VoiceSessionReconcileArgs{VoiceSessionID: voice.ID}); err != nil {
			t.Fatalf("force-close expired closing session: %v", err)
		}
		var status string
		if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, voice.ID).Scan(&status); err != nil || status != "closed" {
			t.Fatalf("expired closing session status=%q err=%v want closed", status, err)
		}
	})

	t.Run("abandoned starting capture fails after startup TTL", func(t *testing.T) {
		env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil)
		recorder := newVoiceRecorderRoom(t, env.pool)
		service := voicemedia.New(env.pool, recorder.provider(voicemedia.LiveKitConfig{}, env.pool), nil)
		q := store.New(env.pool)
		roomID := env.createRoom(alice, acmeTenant, "Voice start TTL", "voice-start-ttl")
		voice, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client: "web", ID: "voice_start_ttl", AccountID: "account_alice",
			AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
			ProviderRoomName: "voice-start-ttl", ParticipantIdentity: "publisher-start-ttl",
			Purpose: voicemedia.PurposeHardwareControl,
		})
		if err != nil {
			t.Fatal(err)
		}
		capture, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
			ID: "capture_start_ttl", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voice.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		epoch, err := q.CreateVoiceMediaEpoch(t.Context(), store.CreateVoiceMediaEpochParams{
			ID: "epoch_start_ttl", VoiceSessionID: voice.ID, CaptureSessionID: capture.ID,
			StagingPrefix: "voice-staging/capture_start_ttl/epoch-0",
		})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = env.pool.Exec(t.Context(), `UPDATE capture_sessions SET created_at=clock_timestamp()-interval '2 minutes' WHERE id=$1`, capture.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = env.pool.Exec(t.Context(), `UPDATE voice_media_epochs
			SET observed_state='unknown', last_failure_code='start_outcome_unknown',
			    created_at=clock_timestamp()-interval '2 minutes',
			    updated_at=clock_timestamp()-interval '5 seconds'
			WHERE id=$1`, epoch.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = service.RunJobStepForTest(t.Context(), voicemedia.CaptureReconcileArgs{CaptureSessionID: capture.ID}); err != nil {
			t.Fatalf("reconcile abandoned starting capture: %v", err)
		}
		gotCapture, err := q.GetCaptureSessionForAccount(t.Context(), aliceCapture(capture.ID))
		if err != nil || gotCapture.Status != "failed" {
			t.Fatalf("abandoned starting capture=%+v err=%v want status=failed", gotCapture, err)
		}
		gotEpoch, err := q.GetVoiceMediaEpoch(t.Context(), epoch.ID)
		if err != nil || gotEpoch.ObservedState != "failed" || gotEpoch.LastFailureCode.String != "start_timeout" {
			t.Fatalf("abandoned starting epoch=%+v err=%v", gotEpoch, err)
		}
		requireVoiceJobQueued(t, env.pool, voicemedia.StagingCleanupArgs{CaptureSessionID: capture.ID}, "abandoned starting capture")
	})

	t.Run("silent finalizing capture with crashed recorder fails after silent drain TTL", func(t *testing.T) {
		s := newUnsettledStop(t)
		s.recorder.report(t.Context(), s.epoch.StagingPrefix, "active", time.Now().Add(-10*time.Minute), 2_000)
		s.stop(t)
		if _, err := s.env.pool.Exec(t.Context(), `UPDATE capture_sessions SET stop_requested_at=clock_timestamp()-interval '6 minutes' WHERE id=$1`, s.capture.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := s.env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET recorder_reported_at=clock_timestamp()-interval '6 minutes' WHERE id=$1`, s.epoch.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := s.reconcile(t, true); err != nil {
			t.Fatalf("reconcile silent finalizing capture: %v", err)
		}
		if status := s.captureStatus(t); status != "failed" {
			t.Fatalf("silent finalizing capture status=%q want failed", status)
		}
		ended := s.readEpoch(t)
		if ended.ObservedState != "failed" || ended.LastFailureCode.String != "stop_unsettled" {
			t.Fatalf("silent finalizing epoch=%+v", ended)
		}
		if count := captureFailedEvents(t, s.env, s.capture.RoomID, s.capture.ID); count != 1 {
			t.Fatalf("capture failed events=%d want 1", count)
		}
		requireVoiceJobQueued(t, s.env.pool, voicemedia.StagingCleanupArgs{CaptureSessionID: s.capture.ID}, "silent finalizing capture")
	})
}

type failingLocalTestTranscriber struct {
	calls atomic.Int32
}

func (f *failingLocalTestTranscriber) TranscribeArchivePCM(context.Context, []byte) ([]voicetranscription.StreamingResult, error) {
	f.calls.Add(1)
	return nil, errors.New("should not be called while foreground local recording is active")
}

func TestLocalArchiveRecoveryYieldsToForegroundLocalRecording(t *testing.T) {
	allowParallelIntegrationTest(t)
	env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil)
	recorder := newVoiceRecorderRoom(t, env.pool)
	recorder.handle = func(path string, _ []byte) proto.Message {
		if strings.HasSuffix(path, "/DeleteRoom") {
			return &livekit.DeleteRoomResponse{}
		}
		return nil
	}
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
	roomID := env.createRoom(alice, acmeTenant, "Local recovery yield", "local-recovery-yield")
	speechCfg, err := json.Marshal(voicemedia.SpeechDispatchConfig{
		Provider:   "local",
		ComputerID: "computer_mac_yield_1",
		ModelID:    "whisper-large-v3-turbo",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Capture A: closed/detached local session waiting in background recovery.
	voiceA, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
		Client: "web", ID: "voice_yield_a", AccountID: "account_alice",
		AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
		ProviderRoomName: "voice-yield-a", ParticipantIdentity: "publisher-yield-a",
		Purpose: voicemedia.PurposeHardwareControl, SpeechConfig: speechCfg,
	})
	if err != nil {
		t.Fatal(err)
	}
	captureA, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
		ID: "capture_yield_a", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voiceA.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{
		ID: captureA.ID, Status: "finalizing",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = q.CloseVoiceSession(t.Context(), voiceA.ID); err != nil {
		t.Fatal(err)
	}
	object, err := objects.Put(t.Context(), bytes.NewReader([]byte("synthetic-source-audio")))
	if err != nil {
		t.Fatal(err)
	}
	documents := document.NewWithObjectStore(env.pool, objects)
	tx, err := env.pool.Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(t.Context()) }()
	version, err := documents.CreateStoredRoomUploadTx(t.Context(), tx, document.StoredRoomUploadInput{
		AccountID: "account_alice", RoomID: roomID, CommandID: "yield-source",
		Filename: "source.m4a", RepresentationFormat: "m4a", MediaType: "audio/mp4", Object: object,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	digest := hex.EncodeToString(object.SHA256[:])
	if _, err = q.CreateCaptureMediaOutput(t.Context(), store.CreateCaptureMediaOutputParams{
		ID: "output_yield_source_a", CaptureSessionID: captureA.ID, Purpose: "source",
		RangeDigest: digest, ObjectKey: object.Key,
		Filename: "source.m4a", DurationMs: 5_000, SizeBytes: object.Size, Sha256: digest,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = q.AttachVoiceSourceAudio(t.Context(), store.AttachVoiceSourceAudioParams{
		ID:                           captureA.ID,
		SourceAudioDocumentID:        textForVoiceTest(version.DocumentID),
		SourceAudioDocumentVersionID: textForVoiceTest(version.ID),
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = q.QueueVoiceTranscriptRecovery(t.Context(), store.QueueVoiceTranscriptRecoveryParams{
		CaptureSessionID: captureA.ID, SourceDurationMs: 5_000,
	}); err != nil {
		t.Fatal(err)
	}

	// Capture B: active foreground local recording on the SAME Computer.
	voiceB, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
		Client: "web", ID: "voice_yield_b", AccountID: "account_alice",
		AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
		ProviderRoomName: "voice-yield-b", ParticipantIdentity: "publisher-yield-b",
		Purpose: voicemedia.PurposeHardwareControl, SpeechConfig: speechCfg,
	})
	if err != nil {
		t.Fatal(err)
	}
	captureB, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
		ID: "capture_yield_b", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voiceB.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{
		ID: captureB.ID, Status: "recording",
	}); err != nil {
		t.Fatal(err)
	}

	// Running recovery step for Capture A must yield cleanly without calling
	// local ASR or spending a failure attempt.
	delay, err := service.RunJobStepForTest(t.Context(), voicemedia.TranscriptRecoveryArgs{CaptureSessionID: captureA.ID})
	if err != nil || delay != 15*time.Second {
		t.Fatalf("recovery yield step delay=%v err=%v want 15s nil", delay, err)
	}
	if localASR.calls.Load() != 0 {
		t.Fatalf("local ASR was called %d times while foreground local recording ran", localASR.calls.Load())
	}
	gotA, err := q.GetCaptureSessionForAccount(t.Context(), aliceCapture(captureA.ID))
	if err != nil {
		t.Fatal(err)
	}
	if gotA.TranscriptRecoveryStatus.String != "pending" || gotA.TranscriptRecoveryFailures != 0 || gotA.TranscriptRecoveryFailureCode.Valid {
		t.Fatalf("yielded captureA mutated failure state: status=%q failures=%d code=%v",
			gotA.TranscriptRecoveryStatus.String, gotA.TranscriptRecoveryFailures, gotA.TranscriptRecoveryFailureCode)
	}

	// Once Capture B stops recording (finalizing), the same Computer is no
	// longer busy with foreground local speech.
	if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{
		ID: captureB.ID, Status: "finalizing",
	}); err != nil {
		t.Fatal(err)
	}
	busy, err := q.HasForegroundLocalSpeechActivity(t.Context(), store.HasForegroundLocalSpeechActivityParams{
		ComputerID: "computer_mac_yield_1", ExcludeCaptureID: captureA.ID,
	})
	if err != nil || busy {
		t.Fatalf("HasForegroundLocalSpeechActivity after captureB stopped=%v err=%v want false", busy, err)
	}
}
