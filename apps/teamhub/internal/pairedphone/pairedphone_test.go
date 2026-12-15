package pairedphone

import (
	"bytes"
	"encoding/base64"
	"testing"
	"time"
)

func TestNewReviewInviteValidation(t *testing.T) {
	raw := bytes.Repeat([]byte{0x42}, 32)
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	expires := time.Date(2027, 1, 15, 0, 0, 0, 0, time.UTC)

	if _, err := NewReviewInvite("short", "review@example.com", expires); err == nil {
		t.Fatal("short token must fail")
	}
	if _, err := NewReviewInvite(encoded, "   ", expires); err == nil {
		t.Fatal("blank email must fail")
	}
	if _, err := NewReviewInvite(encoded, "review@example.com", time.Time{}); err == nil {
		t.Fatal("zero expiration must fail")
	}

	invite, err := NewReviewInvite(encoded, " review@example.com ", expires)
	if err != nil {
		t.Fatalf("NewReviewInvite() error = %v", err)
	}
	if !bytes.Equal(invite.Token, raw) || invite.AccountEmail != "review@example.com" || !invite.ExpiresAt.Equal(expires) {
		t.Fatalf("unexpected review invite: %+v", invite)
	}
}

func TestMatchesReviewInvite(t *testing.T) {
	raw := bytes.Repeat([]byte{0x2a}, 32)
	wrong := bytes.Repeat([]byte{0x2b}, 32)
	encoded := base64.RawURLEncoding.EncodeToString(raw)
	expires := time.Date(2027, 1, 15, 0, 0, 0, 0, time.UTC)

	invite, err := NewReviewInvite(encoded, "review@example.com", expires)
	if err != nil {
		t.Fatal(err)
	}

	disabled := New(nil)
	if disabled.matchesReviewInvite(raw) {
		t.Fatal("disabled service matched a review token")
	}

	service := NewWithReviewInvite(nil, invite)
	service.now = func() time.Time { return expires.Add(-time.Minute) }
	if !service.matchesReviewInvite(raw) {
		t.Fatal("active review invite failed to match its token")
	}
	if service.matchesReviewInvite(wrong) {
		t.Fatal("active review invite matched a wrong token")
	}
	if service.matchesReviewInvite(raw[:16]) {
		t.Fatal("active review invite matched a short token")
	}

	service.now = func() time.Time { return expires }
	if service.matchesReviewInvite(raw) {
		t.Fatal("expired review invite matched its token")
	}
}
