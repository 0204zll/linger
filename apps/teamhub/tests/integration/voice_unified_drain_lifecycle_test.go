package integration_test

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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

func TestVoiceConnectedFinalizingSessionDetachesOnNewRecordingAndLive(t *testing.T) {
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
	roomID := env.createRoom(alice, acmeTenant, "Voice connected finalizing", "voice-connected-finalizing")
	if _, err = env.pool.Exec(t.Context(), `UPDATE agent_registrations SET agent_type='anotherme',receives_all_messages=true,represented_human_actor_id='actor_acme_alice' WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add AnotherMe=%d %s", code, body)
	}
	authSession := loginSessionOf(t, env, "account_alice").String

	sessionA, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeHardwareControl,
	})
	if err != nil {
		t.Fatalf("create sessionA: %v", err)
	}
	captureA, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
		ID: "capture_conn_fin_a", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: sessionA.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.CreateVoiceMediaEpoch(t.Context(), store.CreateVoiceMediaEpochParams{
		ID: "epoch_conn_fin_a", VoiceSessionID: sessionA.ID, CaptureSessionID: captureA.ID,
		StagingPrefix: "voice-staging/capture_conn_fin_a/epoch-0",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{
		ID: captureA.ID, Status: "recording",
	}); err != nil {
		t.Fatal(err)
	}
	// Stop Capture A without calling CloseVoiceSession (simulating a lost
	// DELETE /voice-sessions/{id} after Stop). sessionA remains connected.
	if stopped, stopErr := service.EndCapture(t.Context(), voicemedia.EndCaptureRequest{
		AccountID: "account_alice", CaptureSessionID: captureA.ID,
	}); stopErr != nil || stopped.Status != "finalizing" {
		t.Fatalf("stop captureA=%+v err=%v", stopped, stopErr)
	}

	// Recording lookup and policy must NOT return sessionA while Capture A is finalizing.
	if _, err = service.GetActiveVoiceSession(t.Context(), "account_alice", authSession, roomID); !errors.Is(err, pgx.ErrNoRows) {
		t.Fatalf("GetActiveVoiceSession with finalizing capture err=%v want ErrNoRows", err)
	}
	policyRow, err := q.GetVoiceMediaPolicyForAccount(t.Context(), store.GetVoiceMediaPolicyForAccountParams{
		TenantID: acmeTenant, AccountID: "account_alice", AuthSessionID: authSession,
	})
	if err != nil || policyRow.LivekitRoomID != "" {
		t.Fatalf("GetVoiceMediaPolicyForAccount with finalizing capture=%q err=%v want empty", policyRow.LivekitRoomID, err)
	}

	// Starting a new recording session detaches sessionA into closing (kicking
	// only its publisher) and opens sessionB immediately.
	sessionB, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeHardwareControl,
	})
	if err != nil || sessionB.Status != "connected" || sessionB.ID == sessionA.ID {
		t.Fatalf("create sessionB over connected finalizing sessionA=%+v err=%v", sessionB, err)
	}
	var statusA string
	if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, sessionA.ID).Scan(&statusA); err != nil || statusA != "closing" {
		t.Fatalf("detached sessionA status=%q err=%v want closing", statusA, err)
	}
	if removedPublishers.Load() != 1 || deletedRooms.Load() != 0 {
		t.Fatalf("detached sessionA removed=%d deleted=%d want removed=1 deleted=0", removedPublishers.Load(), deletedRooms.Load())
	}

	// Capture B starts cleanly on sessionB, stops to finalizing without closing
	// sessionB, and switching to chat_live detaches sessionB and succeeds.
	captureB, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
		ID: "capture_conn_fin_b", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: sessionB.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.CreateVoiceMediaEpoch(t.Context(), store.CreateVoiceMediaEpochParams{
		ID: "epoch_conn_fin_b", VoiceSessionID: sessionB.ID, CaptureSessionID: captureB.ID,
		StagingPrefix: "voice-staging/capture_conn_fin_b/epoch-0",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = q.TransitionLiveKitCaptureStatus(t.Context(), store.TransitionLiveKitCaptureStatusParams{
		ID: captureB.ID, Status: "recording",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err = service.EndCapture(t.Context(), voicemedia.EndCaptureRequest{
		AccountID: "account_alice", CaptureSessionID: captureB.ID,
	}); err != nil {
		t.Fatal(err)
	}
	sessionLive, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession, RoomID: roomID, Purpose: voicemedia.PurposeChatLive,
	})
	if err != nil || sessionLive.Status != "connected" || sessionLive.Purpose != voicemedia.PurposeChatLive {
		t.Fatalf("create chat_live over connected finalizing sessionB=%+v err=%v", sessionLive, err)
	}
	var statusB string
	if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, sessionB.ID).Scan(&statusB); err != nil || statusB != "closing" {
		t.Fatalf("detached sessionB status=%q err=%v want closing", statusB, err)
	}
	if removedPublishers.Load() != 2 || deletedRooms.Load() != 0 {
		t.Fatalf("detached sessionB removed=%d deleted=%d want removed=2 deleted=0", removedPublishers.Load(), deletedRooms.Load())
	}
}

func TestVoiceLiveCreateSessionSelfHealsStaleReconnectingInSameRoom(t *testing.T) {
	allowParallelIntegrationTest(t)
	var removedPublishers atomic.Int32
	providerAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/RemoveParticipant") {
			removedPublishers.Add(1)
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
	roomID := env.createRoom(alice, acmeTenant, "Voice live self-heal", "voice-live-self-heal")
	if _, err = env.pool.Exec(t.Context(), `UPDATE agent_registrations SET agent_type='anotherme',receives_all_messages=true,represented_human_actor_id='actor_acme_alice' WHERE actor_id='actor_acme_official'`); err != nil {
		t.Fatal(err)
	}
	if code, body := putRoomMember(t, env, alice, roomID, "actor_acme_official", "member"); code != http.StatusOK {
		t.Fatalf("add AnotherMe=%d %s", code, body)
	}
	authSession1 := loginSessionOf(t, env, "account_alice").String
	_ = env.login("alice", alicePassword)
	var authSession2 string
	if err = env.pool.QueryRow(t.Context(), `SELECT id FROM auth_sessions
		WHERE account_id='account_alice' AND revoked_at IS NULL AND id<>$1
		ORDER BY created_at DESC, id DESC LIMIT 1`, authSession1).Scan(&authSession2); err != nil {
		t.Fatalf("second login session: %v", err)
	}

	liveA, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession1, RoomID: roomID, Purpose: voicemedia.PurposeChatLive,
	})
	if err != nil || liveA.Status != "connected" {
		t.Fatalf("create liveA=%+v err=%v", liveA, err)
	}
	if _, err = q.MarkVoiceSessionReconnecting(t.Context(), store.MarkVoiceSessionReconnectingParams{
		ID: liveA.ID, LastFailureCode: pgtype.Text{String: "runtime_dispatch_unavailable", Valid: true},
	}); err != nil {
		t.Fatal(err)
	}

	// A different login session must still receive ErrLiveSessionActive and leave liveA intact.
	if _, err = service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession2, RoomID: roomID, Purpose: voicemedia.PurposeChatLive,
	}); !errors.Is(err, voicemedia.ErrLiveSessionActive) {
		t.Fatalf("other login session chat_live err=%v want ErrLiveSessionActive", err)
	}
	var statusAfterOther string
	if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, liveA.ID).Scan(&statusAfterOther); err != nil || statusAfterOther != "reconnecting" {
		t.Fatalf("liveA status after other login session=%q err=%v want reconnecting", statusAfterOther, err)
	}

	// Retrying chat_live from the same login session detaches its stale reconnecting Live session.
	liveB, err := service.CreateVoiceSession(t.Context(), voicemedia.CreateVoiceSessionRequest{
		AccountID: "account_alice", AuthSessionID: authSession1, RoomID: roomID, Purpose: voicemedia.PurposeChatLive,
	})
	if err != nil || liveB.Status != "connected" || liveB.ID == liveA.ID {
		t.Fatalf("same login session retry chat_live=%+v err=%v", liveB, err)
	}
	var statusA string
	if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, liveA.ID).Scan(&statusA); err != nil || statusA != "closing" {
		t.Fatalf("detached liveA status=%q err=%v want closing", statusA, err)
	}
	if removedPublishers.Load() != 1 {
		t.Fatalf("detached liveA removedPublishers=%d want 1", removedPublishers.Load())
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

	t.Run("idle reconnecting session retires to closing even when EnsureSession times out", func(t *testing.T) {
		release := make(chan struct{})
		providerAPI := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasSuffix(r.URL.Path, "/DeleteRoom") {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
			// Simulate a TCP-blackholed LiveKit server so EnsureSession consumes
			// the entire reconcileCtx deadline before retireIdleSession runs.
			select {
			case <-r.Context().Done():
			case <-release:
			}
		}))
		defer func() {
			close(release)
			providerAPI.Close()
		}()

		env, alice, _ := newHardwareVoiceCaptureEnvWithStorageAndLimitsAndConfig(t, 1<<20, 1<<30, nil)
		provider, err := voicemedia.NewLiveKitProvider(voicemedia.LiveKitConfig{
			APIURL: providerAPI.URL, PublicURL: providerAPI.URL, APIKey: "test", APISecret: "test",
		}, env.pool)
		if err != nil {
			t.Fatal(err)
		}
		service := voicemedia.New(env.pool, provider, nil)
		q := store.New(env.pool)
		roomID := env.createRoom(alice, acmeTenant, "Voice idle timeout", "voice-idle-timeout")
		voice, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client: "web", ID: "voice_idle_timeout", AccountID: "account_alice",
			AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
			ProviderRoomName: "voice-idle-timeout", ParticipantIdentity: "publisher-idle-timeout",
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
		_, _ = service.RunJobStepForTest(t.Context(), voicemedia.VoiceSessionReconcileArgs{VoiceSessionID: voice.ID})
		var status string
		if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, voice.ID).Scan(&status); err != nil || status != "closing" {
			t.Fatalf("timed-out idle session status=%q err=%v want closing", status, err)
		}
	})

	t.Run("closing session keeps full retry window after long finalizing drain exits", func(t *testing.T) {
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
		roomID := env.createRoom(alice, acmeTenant, "Voice close post-drain", "voice-close-post-drain")
		voice, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
			Client: "web", ID: "voice_close_post_drain", AccountID: "account_alice",
			AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
			ProviderRoomName: "voice-close-post-drain", ParticipantIdentity: "publisher-close-post-drain",
			Purpose: voicemedia.PurposeHardwareControl,
		})
		if err != nil {
			t.Fatal(err)
		}
		capture, err := q.CreateLiveKitCaptureSession(t.Context(), store.CreateLiveKitCaptureSessionParams{
			ID: "capture_close_post_drain", AccountID: "account_alice", RoomID: roomID, VoiceSessionID: voice.ID,
		})
		if err != nil {
			t.Fatal(err)
		}
		// Session entered closing 10m ago, but its finalizing Capture exited only
		// 10s ago: a transient DeleteRoom error must retry instead of force-closing.
		if _, err = env.pool.Exec(t.Context(), `UPDATE capture_sessions
			SET status='failed', updated_at=clock_timestamp()-interval '10 seconds'
			WHERE id=$1`, capture.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = env.pool.Exec(t.Context(), `UPDATE voice_sessions
			SET status='closing', status_changed_at=clock_timestamp()-interval '10 minutes',
			    updated_at=clock_timestamp()-interval '10 seconds'
			WHERE id=$1`, voice.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = service.RunJobStepForTest(t.Context(), voicemedia.VoiceSessionReconcileArgs{VoiceSessionID: voice.ID}); err == nil {
			t.Fatal("expected transient DeleteRoom retry error immediately after finalizing exit")
		}
		var status string
		if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, voice.ID).Scan(&status); err != nil || status != "closing" {
			t.Fatalf("closing session force-closed too early after drain exit: status=%q err=%v want closing", status, err)
		}

		// Once 5m have elapsed AFTER finalizing exited, persistent DeleteRoom errors force-close.
		if _, err = env.pool.Exec(t.Context(), `UPDATE capture_sessions SET updated_at=clock_timestamp()-interval '6 minutes' WHERE id=$1`, capture.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = env.pool.Exec(t.Context(), `UPDATE voice_sessions SET updated_at=clock_timestamp()-interval '10 seconds' WHERE id=$1`, voice.ID); err != nil {
			t.Fatal(err)
		}
		if _, err = service.RunJobStepForTest(t.Context(), voicemedia.VoiceSessionReconcileArgs{VoiceSessionID: voice.ID}); err != nil {
			t.Fatalf("force-close after post-drain TTL: %v", err)
		}
		if err = env.pool.QueryRow(t.Context(), `SELECT status FROM voice_sessions WHERE id=$1`, voice.ID).Scan(&status); err != nil || status != "closed" {
			t.Fatalf("post-drain expired closing session status=%q err=%v want closed", status, err)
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
		if err != nil || gotEpoch.ObservedState != "failed" || gotEpoch.RecorderState.String != "failed" || gotEpoch.LastFailureCode.String != "start_timeout" {
			t.Fatalf("abandoned starting epoch=%+v err=%v", gotEpoch, err)
		}
		requireVoiceJobQueued(t, env.pool, voicemedia.StagingCleanupArgs{CaptureSessionID: capture.ID}, "abandoned starting capture")

		// Late recorder uploads after TTL failure must be rejected without
		// recreating the deleted staging directory.
		stagingRoot := t.TempDir()
		staging := voicemedia.NewLocalStagingStore(env.pool, stagingRoot)
		if putErr := staging.Put(t.Context(), epoch.StagingPrefix+"_00000.ts", []byte("late-segment")); !errors.Is(putErr, voicemedia.ErrRecordingClosed) {
			t.Fatalf("late upload after start TTL failure err=%v want ErrRecordingClosed", putErr)
		}
		if _, statErr := os.Stat(filepath.Join(stagingRoot, "voice-staging", capture.ID)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("late upload recreated staging dir: statErr=%v", statErr)
		}
	})

	t.Run("sealed available recorder older than silent TTL still completes stop", func(t *testing.T) {
		s := newUnsettledStop(t)
		s.service = voicemedia.New(s.env.pool, s.recorder.provider(voicemedia.LiveKitConfig{}, s.env.pool), stubVoiceMaterializer{})
		startedAt := time.Now().Add(-11 * time.Minute)
		s.stop(t)
		s.recorder.report(t.Context(), s.epoch.StagingPrefix, "available", startedAt, 5_000)
		if _, err := s.env.pool.Exec(t.Context(), `UPDATE capture_sessions SET created_at=clock_timestamp()-interval '11 minutes', stop_requested_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.capture.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := s.env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET created_at=clock_timestamp()-interval '11 minutes', recorder_reported_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.epoch.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := s.reconcile(t, true); err != nil {
			t.Fatalf("reconcile sealed available recorder after outage: %v", err)
		}
		gotCapture, err := s.q.GetCaptureSessionForAccount(t.Context(), aliceCapture(s.capture.ID))
		if err != nil || gotCapture.Status != "finalizing" || !gotCapture.MaterializeRequestedAt.Valid {
			t.Fatalf("sealed available capture after >5m=%+v err=%v want finalizing with materialize_requested_at", gotCapture, err)
		}
		gotEpoch := s.readEpoch(t)
		if gotEpoch.ObservedState != "available" {
			t.Fatalf("sealed available epoch observed_state=%q want available", gotEpoch.ObservedState)
		}
		requireVoiceJobQueued(t, s.env.pool, voicemedia.CaptureMaterializeArgs{CaptureSessionID: s.capture.ID}, "sealed available recorder after outage")
	})

	t.Run("silent active recorder older than silent TTL with staged segments still salvages", func(t *testing.T) {
		s := newUnsettledStop(t)
		s.service = voicemedia.New(s.env.pool, s.recorder.provider(voicemedia.LiveKitConfig{}, s.env.pool), salvageableTestMaterializer{durationMS: 4_000})
		startedAt := time.Now().Add(-11 * time.Minute)
		s.recorder.report(t.Context(), s.epoch.StagingPrefix, "active", startedAt, 0)
		s.stop(t)
		if _, err := s.env.pool.Exec(t.Context(), `UPDATE capture_sessions SET created_at=clock_timestamp()-interval '11 minutes', stop_requested_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.capture.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := s.env.pool.Exec(t.Context(), `UPDATE voice_media_epochs SET created_at=clock_timestamp()-interval '11 minutes', recorder_reported_at=clock_timestamp()-interval '10 minutes' WHERE id=$1`, s.epoch.ID); err != nil {
			t.Fatal(err)
		}
		if _, err := s.reconcile(t, true); err != nil {
			t.Fatalf("reconcile salvageable silent active recorder: %v", err)
		}
		gotCapture, err := s.q.GetCaptureSessionForAccount(t.Context(), aliceCapture(s.capture.ID))
		if err != nil || gotCapture.Status != "finalizing" || !gotCapture.MaterializeRequestedAt.Valid {
			t.Fatalf("salvaged silent active capture=%+v err=%v want finalizing with materialize_requested_at", gotCapture, err)
		}
		gotEpoch := s.readEpoch(t)
		if gotEpoch.ObservedState != "available" || !strings.HasSuffix(gotEpoch.PlaylistObjectKey.String, "#salvaged") {
			t.Fatalf("salvaged epoch=%+v want available with salvage playlist", gotEpoch)
		}
		requireVoiceJobQueued(t, s.env.pool, voicemedia.CaptureMaterializeArgs{CaptureSessionID: s.capture.ID}, "salvaged silent active recorder")
	})

	t.Run("silent finalizing capture with unreadable staging fails after silent drain TTL and rejects late uploads", func(t *testing.T) {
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
			t.Fatalf("reconcile silent finalizing capture: %v", err)
		}
		if status := s.captureStatus(t); status != "failed" {
			t.Fatalf("silent finalizing capture status=%q want failed", status)
		}
		ended := s.readEpoch(t)
		if ended.ObservedState != "failed" || ended.RecorderState.String != "failed" || ended.LastFailureCode.String != "stop_unsettled" {
			t.Fatalf("silent finalizing epoch=%+v", ended)
		}
		if count := captureFailedEvents(t, s.env, s.capture.RoomID, s.capture.ID); count != 1 {
			t.Fatalf("capture failed events=%d want 1", count)
		}
		requireVoiceJobQueued(t, s.env.pool, voicemedia.StagingCleanupArgs{CaptureSessionID: s.capture.ID}, "silent finalizing capture")

		stagingRoot := t.TempDir()
		staging := voicemedia.NewLocalStagingStore(s.env.pool, stagingRoot)
		if putErr := staging.Put(t.Context(), s.epoch.StagingPrefix+"_00001.ts", []byte("late-segment")); !errors.Is(putErr, voicemedia.ErrRecordingClosed) {
			t.Fatalf("late upload after silent finalizing TTL err=%v want ErrRecordingClosed", putErr)
		}
		if _, statErr := os.Stat(filepath.Join(stagingRoot, "voice-staging", s.capture.ID)); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("late upload recreated staging dir: statErr=%v", statErr)
		}
	})
}

type salvageableTestMaterializer struct {
	stubVoiceMaterializer
	durationMS int64
}

func (m salvageableTestMaterializer) InspectSalvagePrefix(context.Context, string) (int64, error) {
	return m.durationMS, nil
}

func (salvageableTestMaterializer) SegmentCount(context.Context, string, int64) (int64, error) {
	return 1, nil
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

	// An active connected local chat_dictation session on the same Computer
	// also marks the Computer busy until closed.
	if _, err = q.CloseVoiceSession(t.Context(), voiceB.ID); err != nil {
		t.Fatal(err)
	}
	dictation, err := q.CreateVoiceSession(t.Context(), store.CreateVoiceSessionParams{
		Client: "web", ID: "voice_yield_dictation", AccountID: "account_alice",
		AuthSessionID: loginSessionOf(t, env, "account_alice"), RoomID: roomID,
		ProviderRoomName: "voice-yield-dictation", ParticipantIdentity: "publisher-yield-dictation",
		Purpose: voicemedia.PurposeChatDictation, SpeechConfig: speechCfg,
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = q.ActivateVoiceSession(t.Context(), dictation.ID); err != nil {
		t.Fatal(err)
	}
	busy, err = q.HasForegroundLocalSpeechActivity(t.Context(), store.HasForegroundLocalSpeechActivityParams{
		ComputerID: "computer_mac_yield_1", ExcludeCaptureID: captureA.ID,
	})
	if err != nil || !busy {
		t.Fatalf("HasForegroundLocalSpeechActivity during local dictation=%v err=%v want true", busy, err)
	}
	if _, err = q.CloseVoiceSession(t.Context(), dictation.ID); err != nil {
		t.Fatal(err)
	}
	busy, err = q.HasForegroundLocalSpeechActivity(t.Context(), store.HasForegroundLocalSpeechActivityParams{
		ComputerID: "computer_mac_yield_1", ExcludeCaptureID: captureA.ID,
	})
	if err != nil || busy {
		t.Fatalf("HasForegroundLocalSpeechActivity after dictation closed=%v err=%v want false", busy, err)
	}
}
