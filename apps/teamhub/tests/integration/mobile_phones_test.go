package integration_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/flynn/noise"
	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/retention"
)

// mobilePhone is a test phone speaking the Mobile App session protocol of
// docs/mobile.md to the real Gateway over a loopback socket.
type mobilePhone struct {
	t      *testing.T
	conn   *websocket.Conn
	send   *noise.CipherState
	recv   *noise.CipherState
	hello  map[string]any
	stream uint32
}

var mobileSuite = noise.NewCipherSuite(noise.DH25519, noise.CipherChaChaPoly, noise.HashSHA256)

func dialMobilePhone(t *testing.T, lanURL string, hostKey []byte, static noise.DHKey, hello map[string]any) *mobilePhone {
	t.Helper()
	sum := sha256Prefix(hostKey)
	conn, response, err := websocket.DefaultDialer.Dial(lanURL+"/v1/connect/"+sum, nil)
	if response != nil && response.Body != nil {
		_ = response.Body.Close()
	}
	if err != nil {
		t.Fatalf("dial gateway: %v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	_ = conn.SetReadDeadline(time.Now().Add(30 * time.Second))
	prologue := append([]byte("linger-mobile/1"), hostKey...)
	state, err := noise.NewHandshakeState(noise.Config{
		CipherSuite: mobileSuite, Pattern: noise.HandshakeXK, Initiator: true,
		Prologue: prologue, StaticKeypair: static, PeerStatic: hostKey,
	})
	if err != nil {
		t.Fatal(err)
	}
	first, _, _, err := state.WriteMessage(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	writeBinary(t, conn, first)
	second := readBinary(t, conn)
	if _, _, _, err := state.ReadMessage(nil, second); err != nil {
		t.Fatalf("read handshake reply: %v", err)
	}
	payload, _ := json.Marshal(hello)
	third, send, recv, err := state.WriteMessage(nil, payload)
	if err != nil {
		t.Fatal(err)
	}
	writeBinary(t, conn, third)
	welcome, err := recv.Decrypt(nil, nil, readBinary(t, conn))
	if err != nil {
		t.Fatalf("decrypt welcome: %v", err)
	}
	phone := &mobilePhone{t: t, conn: conn, send: send, recv: recv, stream: 1}
	if err := json.Unmarshal(welcome, &phone.hello); err != nil {
		t.Fatal(err)
	}
	return phone
}

func sha256Prefix(key []byte) string {
	// Host ID: lowercase hex of the first 16 bytes of SHA-256(public key).
	sum := sha256.Sum256(key)
	return hex.EncodeToString(sum[:16])
}

func writeBinary(t *testing.T, conn *websocket.Conn, message []byte) {
	t.Helper()
	if err := conn.WriteMessage(websocket.BinaryMessage, message); err != nil {
		t.Fatalf("write: %v", err)
	}
}

func readBinary(t *testing.T, conn *websocket.Conn) []byte {
	t.Helper()
	_, message, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	return message
}

func (p *mobilePhone) frame(kind byte, stream uint32, payload []byte) {
	p.t.Helper()
	plain := make([]byte, 5+len(payload))
	plain[0] = kind
	binary.BigEndian.PutUint32(plain[1:5], stream)
	copy(plain[5:], payload)
	ciphertext, err := p.send.Encrypt(nil, nil, plain)
	if err != nil {
		p.t.Fatal(err)
	}
	writeBinary(p.t, p.conn, ciphertext)
}

type mobileFrame struct {
	kind    byte
	stream  uint32
	payload []byte
}

func (p *mobilePhone) next() (mobileFrame, error) {
	_, message, err := p.conn.ReadMessage()
	if err != nil {
		return mobileFrame{}, err
	}
	plain, err := p.recv.Decrypt(nil, nil, message)
	if err != nil {
		return mobileFrame{}, err
	}
	return mobileFrame{kind: plain[0], stream: binary.BigEndian.Uint32(plain[1:5]), payload: plain[5:]}, nil
}

// do sends one request and returns its status and body, or the reset code.
func (p *mobilePhone) do(method, path string, body any) (int, []byte, string) {
	p.t.Helper()
	stream := p.stream
	p.stream += 2
	head, _ := json.Marshal(map[string]any{"method": method, "path": path, "headers": map[string][]string{"Content-Type": {"application/json"}}})
	p.frame(1, stream, head)
	if body != nil {
		encoded, _ := json.Marshal(body)
		p.frame(2, stream, encoded)
	}
	p.frame(3, stream, nil)
	status := 0
	var out bytes.Buffer
	for {
		f, err := p.next()
		if err != nil {
			p.t.Fatalf("read frame: %v", err)
		}
		if f.stream != stream {
			continue
		}
		switch f.kind {
		case 4:
			var head struct {
				Status int `json:"status"`
			}
			_ = json.Unmarshal(f.payload, &head)
			status = head.Status
		case 2:
			out.Write(f.payload)
		case 3:
			return status, out.Bytes(), ""
		case 5:
			var reset struct {
				Code string `json:"code"`
			}
			_ = json.Unmarshal(f.payload, &reset)
			return 0, nil, reset.Code
		}
	}
}

func (p *mobilePhone) awaitControl(kind string) {
	p.t.Helper()
	for {
		f, err := p.next()
		if err != nil {
			p.t.Fatalf("waiting for %s: %v", kind, err)
		}
		if f.kind == 8 && f.stream == 0 && strings.Contains(string(f.payload), `"`+kind+`"`) {
			return
		}
	}
}

type pairingCode struct {
	Version   int      `json:"v"`
	HostKey   string   `json:"host_key"`
	Invite    string   `json:"invite"`
	LAN       []string `json:"lan"`
	ExpiresAt string   `json:"expires_at"`
}

func TestMobilePhonePairsActsAndIsRemoved(t *testing.T) {
	allowParallelIntegrationTest(t)
	settings := config.ForTest()
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	settings.Mobile = config.MobileConfig{StaticKeySecret: secret, LANAddress: "127.0.0.1:0", PushServiceURL: "https://push.example.com"}
	env := newPersistentSessionEnvWithConfig(t, settings)
	alice := env.login("alice", alicePassword)

	// The Gateway binds its listener in a worker; wait until a code lists it.
	var code pairingCode
	deadline := time.Now().Add(10 * time.Second)
	for {
		status, _, body := env.request(alice, http.MethodPost, "/v0/me/phone-pairings", nil, "")
		if status != http.StatusCreated {
			t.Fatalf("pairing code status=%d body=%s", status, body)
		}
		var response struct {
			PairingURI string `json:"pairing_uri"`
		}
		decode(t, body, &response)
		raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(response.PairingURI, "linger://pair?d="))
		if err != nil {
			t.Fatal(err)
		}
		decode(t, raw, &code)
		if len(code.LAN) > 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if code.Version != 1 || len(code.LAN) != 1 || code.Invite == "" {
		t.Fatalf("pairing code = %+v", code)
	}
	hostKey, err := base64.RawURLEncoding.DecodeString(code.HostKey)
	if err != nil {
		t.Fatal(err)
	}
	static, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	phone := dialMobilePhone(t, code.LAN[0], hostKey, static, map[string]any{"type": "pair", "invite": code.Invite, "name": "Test Pixel", "platform": "android"})
	if phone.hello["type"] != "pending" {
		t.Fatalf("pair welcome = %v", phone.hello)
	}
	confirmation, _ := phone.hello["code"].(string)
	phoneID, _ := phone.hello["phone_id"].(string)
	status, _, body := env.request(alice, http.MethodGet, "/v0/me/phones", nil, "")
	if status != 200 || !strings.Contains(string(body), `"confirmation_code":"`+confirmation+`"`) || !strings.Contains(string(body), `"status":"pending"`) {
		t.Fatalf("phones while pending = %d %s", status, body)
	}
	if _, _, reset := phone.do(http.MethodGet, "/v0/me", nil); reset != "PAIRING_PENDING" {
		t.Fatalf("pending request reset = %q", reset)
	}

	// The spent invite cannot pair a second phone.
	other, _ := noise.DH25519.GenerateKeypair(rand.Reader)
	stranger := dialMobilePhone(t, code.LAN[0], hostKey, other, map[string]any{"type": "pair", "invite": code.Invite, "name": "Other", "platform": "ios"})
	if stranger.hello["code"] != "INVITE_INVALID" {
		t.Fatalf("second pair = %v", stranger.hello)
	}

	if status, _, body := env.request(alice, http.MethodPost, "/v0/me/phones/"+phoneID+"/approve", nil, ""); status != http.StatusNoContent {
		t.Fatalf("approve = %d %s", status, body)
	}
	phone.awaitControl("approved")
	status, body, _ = phone.do(http.MethodGet, "/v0/me", nil)
	if status != 200 || !strings.Contains(string(body), "alice@example.com") {
		t.Fatalf("phone /v0/me = %d %s", status, body)
	}
	if status, _, _ := phone.do(http.MethodPost, "/v0/account/email", map[string]any{"current_password": alicePassword, "new_email": "alice-next@example.com"}); status != http.StatusNotFound {
		t.Fatalf("email change from a phone = %d", status)
	}
	if status, _, _ := phone.do(http.MethodPost, "/v0/account/password", map[string]any{"current_password": alicePassword, "new_password": "replacement-password"}); status != http.StatusNotFound {
		t.Fatalf("password change from a phone = %d", status)
	}
	if status, _, _ := phone.do(http.MethodPost, "/v0/me/phone-pairings", nil); status != http.StatusNotFound {
		t.Fatalf("pairing administration from a phone = %d", status)
	}
	// A phone may not point the computer into its own network.
	private := map[string]any{"url": "ws://127.0.0.1:7787"}
	if status, body, _ := phone.do(http.MethodPost, "/v0/mobile/relays", private); status != http.StatusForbidden || !strings.Contains(string(body), "RELAY_PRIVATE_FROM_PHONE") {
		t.Fatalf("private relay from the phone = %d %s", status, body)
	}
	// A public relay added from a phone persists public_only=true; one added
	// from the computer allows private addresses with public_only=false.
	phoneRelayURL := "ws://120.26.232.219:7787"
	if status, body, _ := phone.do(http.MethodPost, "/v0/mobile/relays", map[string]any{"url": phoneRelayURL}); status != http.StatusCreated {
		t.Fatalf("public relay from phone = %d %s", status, body)
	}
	computerRelayURL := "ws://192.168.1.50:7787"
	if status, _, body := env.request(alice, http.MethodPost, "/v0/mobile/relays", map[string]any{"url": computerRelayURL}, ""); status != http.StatusCreated {
		t.Fatalf("private relay from computer = %d %s", status, body)
	}
	var phonePublicOnly, computerPublicOnly bool
	if err := env.pool.QueryRow(context.Background(), `select public_only from mobile_relay_nodes where url = $1`, phoneRelayURL).Scan(&phonePublicOnly); err != nil || !phonePublicOnly {
		t.Fatalf("phone relay public_only = %v, err = %v; want true", phonePublicOnly, err)
	}
	if err := env.pool.QueryRow(context.Background(), `select public_only from mobile_relay_nodes where url = $1`, computerRelayURL).Scan(&computerPublicOnly); err != nil || computerPublicOnly {
		t.Fatalf("computer relay public_only = %v, err = %v; want false", computerPublicOnly, err)
	}
	// Concurrent custom relay creates cannot bypass MaxCustom (8).
	var relayWG sync.WaitGroup
	for i := 0; i < 10; i++ {
		relayWG.Add(1)
		go func(idx int) {
			defer relayWG.Done()
			_, _, _ = env.request(alice, http.MethodPost, "/v0/mobile/relays", map[string]any{
				"url": fmt.Sprintf("ws://198.51.100.%d:7787", idx+10),
			}, "")
		}(i)
	}
	relayWG.Wait()
	var customCount int
	if err := env.pool.QueryRow(context.Background(), `select count(*) from mobile_relay_nodes where kind = 'custom'`).Scan(&customCount); err != nil {
		t.Fatal(err)
	}
	if customCount != 8 {
		t.Fatalf("custom relay count after concurrent creates = %d, want 8", customCount)
	}
	if status, body, _ := phone.do(http.MethodPost, "/v0/mobile/relays", map[string]any{"url": "ws://198.51.100.99:7787"}); status != http.StatusConflict || !strings.Contains(string(body), "TOO_MANY_RELAYS") {
		t.Fatalf("9th custom relay from phone = %d %s, want 409 TOO_MANY_RELAYS", status, body)
	}
	var officialRelayID, phoneRelayID string
	if err := env.pool.QueryRow(context.Background(), `select id from mobile_relay_nodes where kind = 'official' limit 1`).Scan(&officialRelayID); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(context.Background(), `select id from mobile_relay_nodes where url = $1`, phoneRelayURL).Scan(&phoneRelayID); err != nil {
		t.Fatal(err)
	}
	if status, body, _ := phone.do(http.MethodDelete, "/v0/mobile/relays/"+officialRelayID, nil); status != http.StatusConflict || !strings.Contains(string(body), "RELAY_OFFICIAL") {
		t.Fatalf("delete official relay from phone = %d %s, want 409 RELAY_OFFICIAL", status, body)
	}
	if status, body, _ := phone.do(http.MethodDelete, "/v0/mobile/relays/"+phoneRelayID, nil); status != http.StatusNoContent {
		t.Fatalf("delete custom relay from phone = %d %s, want 204", status, body)
	}
	// Pausing and resuming the deployment-wide Relay master switch preserves both
	// active custom nodes and disabled custom nodes without mutating per-node rows.
	var computerRelayID, secondCustomID string
	if err := env.pool.QueryRow(context.Background(), `select id from mobile_relay_nodes where url = $1`, computerRelayURL).Scan(&computerRelayID); err != nil {
		t.Fatal(err)
	}
	if err := env.pool.QueryRow(context.Background(), `select id from mobile_relay_nodes where kind = 'custom' and id <> $1 limit 1`, computerRelayID).Scan(&secondCustomID); err != nil {
		t.Fatal(err)
	}
	if status, _, body := env.request(alice, http.MethodPatch, "/v0/mobile/relays/"+secondCustomID, map[string]any{"enabled": false}, ""); status != http.StatusOK {
		t.Fatalf("disable custom relay = %d %s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPatch, "/v0/mobile/relays", map[string]any{"enabled": false}, ""); status != http.StatusOK {
		t.Fatalf("pause relay master switch = %d %s", status, body)
	}
	var pausedList struct {
		Enabled *bool `json:"enabled"`
		Items   []struct {
			ID      string `json:"id"`
			Enabled bool   `json:"enabled"`
		} `json:"items"`
	}
	_, _, listBody := env.request(alice, http.MethodGet, "/v0/mobile/relays", nil, "")
	decode(t, listBody, &pausedList)
	if pausedList.Enabled == nil || *pausedList.Enabled {
		t.Fatalf("paused relay list enabled = %v, want false", pausedList.Enabled)
	}
	if status, _, body := env.request(alice, http.MethodPatch, "/v0/mobile/relays", map[string]any{"enabled": true}, ""); status != http.StatusOK {
		t.Fatalf("resume relay master switch = %d %s", status, body)
	}
	var activeEnabled, disabledEnabled bool
	if err := env.pool.QueryRow(context.Background(), `select enabled from mobile_relay_nodes where id = $1`, computerRelayID).Scan(&activeEnabled); err != nil || !activeEnabled {
		t.Fatalf("active custom relay enabled after master toggle = %v, err = %v; want true", activeEnabled, err)
	}
	if err := env.pool.QueryRow(context.Background(), `select enabled from mobile_relay_nodes where id = $1`, secondCustomID).Scan(&disabledEnabled); err != nil || disabledEnabled {
		t.Fatalf("disabled custom relay enabled after master toggle = %v, err = %v; want false", disabledEnabled, err)
	}
	elsewhere := map[string]any{"grant": "sealed-grant", "service_url": "https://push.attacker.example"}
	if status, body, _ := phone.do(http.MethodPut, "/v0/me/phone/push-grant", elsewhere); status != http.StatusBadRequest || !strings.Contains(string(body), "PUSH_SERVICE_NOT_ALLOWED") {
		t.Fatalf("push grant naming another service = %d %s", status, body)
	}
	preferences := map[string]any{"replies": false, "decisions": true, "when_active": true}
	if status, body, _ := phone.do(http.MethodPut, "/v0/me/phone/push-preferences", preferences); status != http.StatusNoContent {
		t.Fatalf("push preferences from the phone = %d %s", status, body)
	}
	if status, _, _ := env.request(alice, http.MethodPut, "/v0/me/phone/push-preferences", preferences, ""); status != http.StatusForbidden {
		t.Fatalf("push preferences from a browser = %d", status)
	}
	grant := map[string]any{"grant": "sealed-grant", "service_url": "https://push.example.com"}
	if status, body, _ := phone.do(http.MethodPut, "/v0/me/phone/push-grant", grant); status != http.StatusNoContent {
		t.Fatalf("push grant from the phone = %d %s", status, body)
	}
	if status, _, body := env.request(alice, http.MethodPut, "/v0/me/phone/push-grant", grant, ""); status != http.StatusForbidden || !strings.Contains(string(body), "PHONE_ONLY") {
		t.Fatalf("push grant from a browser = %d %s", status, body)
	}

	// A published Message enqueues one push job in its own transaction.
	roomID := env.createRoom(alice, acmeTenant, "Mobile push", "mobile-push-room")
	env.createMessage(alice, roomID, "hello", "mobile-push-message")
	var jobs int
	if err := env.pool.QueryRow(context.Background(), `select count(*) from river_job where kind = 'mobile.push' and args->>'tenant_id' = $1`, acmeTenant).Scan(&jobs); err != nil {
		t.Fatal(err)
	}
	if jobs < 1 {
		t.Fatalf("mobile.push jobs = %d", jobs)
	}

	sweep := func() {
		t.Helper()
		if err := retention.Sweep(t.Context(), env.pool, retention.Core); err != nil {
			t.Fatal(err)
		}
	}
	resume := func() *mobilePhone {
		t.Helper()
		p := dialMobilePhone(t, code.LAN[0], hostKey, static, map[string]any{"type": "resume"})
		if p.hello["type"] != "welcome" || p.hello["phone_id"] != phoneID {
			t.Fatalf("resume = %v", p.hello)
		}
		if status, body, _ := p.do(http.MethodGet, "/v0/me", nil); status != 200 || !strings.Contains(string(body), "alice@example.com") {
			t.Fatalf("resumed phone /v0/me = %d %s", status, body)
		}
		return p
	}

	// A brief disconnect must preserve the Session that owns the phone's work.
	var original string
	if err := env.pool.QueryRow(t.Context(), "SELECT session_id FROM paired_phones WHERE id=$1", phoneID).Scan(&original); err != nil {
		t.Fatal(err)
	}
	_ = phone.conn.Close()
	sweep()
	resumed := resume()
	_ = resumed.conn.Close()
	tag, err := env.pool.Exec(t.Context(), `UPDATE auth_sessions SET created_at=now()-interval '91 days', expires_at=now()-interval '1 day'
		WHERE id=$1 AND id=(SELECT session_id FROM paired_phones WHERE id=$2)`, original, phoneID)
	if err != nil || tag.RowsAffected() != 1 {
		t.Fatalf("expected the original Session after reconnect: %v %v", tag, err)
	}

	// The same key must work even after retention reclaimed the expired Session.
	sweep()
	if countRows(t, env, "SELECT count(*) FROM auth_sessions WHERE id=$1", original) != 0 {
		t.Fatal("expired phone Session survived retention")
	}
	resumed = resume()

	if status, _, body := env.request(alice, http.MethodDelete, "/v0/me/phones/"+phoneID, nil, ""); status != http.StatusNoContent {
		t.Fatalf("remove = %d %s", status, body)
	}
	if _, err := resumed.next(); err == nil {
		// Drain a frame that raced the close; the next read must fail.
		if _, err := resumed.next(); err == nil {
			t.Fatal("removed phone's session stayed open")
		}
	}
	var revoked int
	if err := env.pool.QueryRow(context.Background(), `select count(*) from auth_sessions s join paired_phones p on p.session_id = s.id where p.id = $1 and s.revoked_reason = 'phone_removed'`, phoneID).Scan(&revoked); err != nil {
		t.Fatal(err)
	}
	if revoked != 1 {
		t.Fatalf("revoked device sessions = %d", revoked)
	}
	sweep()
	again := dialMobilePhone(t, code.LAN[0], hostKey, static, map[string]any{"type": "resume"})
	if again.hello["code"] != "PHONE_REMOVED" {
		t.Fatalf("removed phone resume = %v", again.hello)
	}
}

func TestMobileWithoutSecretSeedReportsGatewayUnavailable(t *testing.T) {
	allowParallelIntegrationTest(t)
	settings := config.ForTest()
	settings.Mobile = config.MobileConfig{LANAddress: "127.0.0.1:0", PushServiceURL: "https://push.example.com"}
	env := newPersistentSessionEnvWithConfig(t, settings)
	alice := env.login("alice", alicePassword)

	status, _, body := env.request(alice, http.MethodGet, "/v0/session", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET /v0/session status=%d body=%s", status, body)
	}
	var session struct {
		MobileEnabled *bool `json:"mobile_enabled"`
	}
	decode(t, body, &session)
	if session.MobileEnabled == nil || !*session.MobileEnabled {
		t.Fatalf("session.mobile_enabled = %v, want true", session.MobileEnabled)
	}

	status, _, body = env.request(alice, http.MethodGet, "/v0/me/phones", nil, "")
	if status != http.StatusOK {
		t.Fatalf("GET /v0/me/phones status=%d body=%s", status, body)
	}

	for _, check := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/v0/me/phone-pairings"},
		{http.MethodGet, "/v0/mobile/relays"},
		{http.MethodPatch, "/v0/mobile/relays"},
	} {
		status, _, body := env.request(alice, check.method, check.path, nil, "")
		if status != http.StatusServiceUnavailable || !strings.Contains(string(body), "MOBILE_UNAVAILABLE") {
			t.Fatalf("%s %s = %d %s, want 503 MOBILE_UNAVAILABLE", check.method, check.path, status, body)
		}
	}
}

func waitForPairingCode(t *testing.T, env *testEnv, session *http.Client) pairingCode {
	t.Helper()
	var code pairingCode
	deadline := time.Now().Add(10 * time.Second)
	for {
		status, _, body := env.request(session, http.MethodPost, "/v0/me/phone-pairings", nil, "")
		if status != http.StatusCreated {
			t.Fatalf("pairing code status=%d body=%s", status, body)
		}
		var response struct {
			PairingURI string `json:"pairing_uri"`
		}
		decode(t, body, &response)
		raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(response.PairingURI, "linger://pair?d="))
		if err != nil {
			t.Fatal(err)
		}
		decode(t, raw, &code)
		if len(code.LAN) > 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if code.Version != 1 || len(code.LAN) != 1 || code.Invite == "" {
		t.Fatalf("pairing code = %+v", code)
	}
	return code
}

func TestMobileReviewInviteAutoApprovesAndReuses(t *testing.T) {
	allowParallelIntegrationTest(t)
	settings := config.ForTest()
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	reviewRaw := make([]byte, 32)
	_, _ = rand.Read(reviewRaw)
	reviewToken := base64.RawURLEncoding.EncodeToString(reviewRaw)
	expiresAt := time.Now().UTC().Add(14 * 24 * time.Hour).Truncate(time.Second)
	settings.Mobile = config.MobileConfig{
		StaticKeySecret: secret,
		LANAddress:      "127.0.0.1:0",
		PushServiceURL:  "https://push.example.com",
		ReviewInvite: config.MobileReviewInviteConfig{
			Token:        reviewToken,
			AccountEmail: "alice@example.com",
			ExpiresAt:    expiresAt,
		},
	}
	env := newPersistentSessionEnvWithConfig(t, settings)
	alice := env.login("alice", alicePassword)

	code := waitForPairingCode(t, env, alice)
	if code.Invite != reviewToken {
		t.Fatalf("review account pairing invite = %q, want configured review token", code.Invite)
	}
	if code.ExpiresAt != expiresAt.Format(time.RFC3339) {
		t.Fatalf("review account pairing expires_at = %q, want %q", code.ExpiresAt, expiresAt.Format(time.RFC3339))
	}
	hostKey, err := base64.RawURLEncoding.DecodeString(code.HostKey)
	if err != nil {
		t.Fatal(err)
	}

	// Two distinct reviewer devices pair with the same invite and immediately
	// act as the review Account without desktop approval.
	for i, platform := range []string{"ios", "android"} {
		static, err := noise.DH25519.GenerateKeypair(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		phone := dialMobilePhone(t, code.LAN[0], hostKey, static, map[string]any{
			"type": "pair", "invite": reviewToken, "name": fmt.Sprintf("Review Device %d", i+1), "platform": platform,
		})
		if phone.hello["type"] != "welcome" {
			t.Fatalf("review device %d hello = %v, want immediate welcome", i+1, phone.hello)
		}
		if status, body, _ := phone.do(http.MethodGet, "/v0/me", nil); status != http.StatusOK || !strings.Contains(string(body), "alice@example.com") {
			t.Fatalf("review device %d /v0/me = %d %s", i+1, status, body)
		}
	}
}

func TestMobileReviewInviteExpiredFallsBackToStandardInvite(t *testing.T) {
	allowParallelIntegrationTest(t)
	settings := config.ForTest()
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	reviewRaw := make([]byte, 32)
	_, _ = rand.Read(reviewRaw)
	reviewToken := base64.RawURLEncoding.EncodeToString(reviewRaw)
	settings.Mobile = config.MobileConfig{
		StaticKeySecret: secret,
		LANAddress:      "127.0.0.1:0",
		PushServiceURL:  "https://push.example.com",
		ReviewInvite: config.MobileReviewInviteConfig{
			Token:        reviewToken,
			AccountEmail: "alice@example.com",
			ExpiresAt:    time.Now().UTC().Add(-time.Minute),
		},
	}
	env := newPersistentSessionEnvWithConfig(t, settings)
	alice := env.login("alice", alicePassword)

	code := waitForPairingCode(t, env, alice)
	if code.Invite == reviewToken {
		t.Fatal("expired review invite must not be returned by /v0/me/phone-pairings")
	}
	hostKey, err := base64.RawURLEncoding.DecodeString(code.HostKey)
	if err != nil {
		t.Fatal(err)
	}
	static, err := noise.DH25519.GenerateKeypair(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	refused := dialMobilePhone(t, code.LAN[0], hostKey, static, map[string]any{
		"type": "pair", "invite": reviewToken, "name": "Late Reviewer", "platform": "ios",
	})
	if refused.hello["code"] != "INVITE_INVALID" {
		t.Fatalf("expired review token hello = %v, want INVITE_INVALID", refused.hello)
	}
}
