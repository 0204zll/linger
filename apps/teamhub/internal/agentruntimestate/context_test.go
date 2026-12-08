package agentruntimestate

import (
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgtype"
)

func TestMetaContextCursorRoundTripAndValidation(t *testing.T) {
	const agentManagementID = "agent-reviewer"
	cursor := encodeMetaContextCursor(agentManagementID)
	decoded, err := decodeMetaContextCursor(cursor)
	if err != nil || decoded != agentManagementID {
		t.Fatalf("decode meta Context cursor=%q value=%q err=%v", cursor, decoded, err)
	}
	for _, invalid := range []string{"invalid!", "_w"} {
		if _, err := decodeMetaContextCursor(invalid); !errors.Is(err, ErrInvalid) {
			t.Fatalf("decode invalid meta Context cursor %q error=%v", invalid, err)
		}
	}
}

func TestContextCompactionStateValidationAndDecoding(t *testing.T) {
	ref := ContextRef{AgentID: "agent-reviewer", Kind: "meta", RoomID: "room-1"}
	key, err := EncodeContextRef(ref)
	if err != nil {
		t.Fatalf("encode ref: %v", err)
	}
	row := contextRecord{
		ContextKey:        key,
		TenantID:          "tenant-1",
		AgentActorID:      "actor-1",
		AgentManagementID: ref.AgentID,
		ContextKind:       ref.Kind,
		RoomID:            pgtype.Text{String: ref.RoomID, Valid: true},
		RoomKind:          pgtype.Text{String: "direct", Valid: true},
		TargetResidency:   "active",
		StateRevision:     1,
		NextInputSequence: 1,
		CompactionState:   []byte(`{"succeeded_runs":3,"period_started_at_ms":1000,"last_run_at_ms":2000,"notice_pending":true,"notice_message_id":"msg-1"}`),
	}
	decoded, err := contextFromRowWithTaskMetadata(row, nil, nil)
	if err != nil {
		t.Fatalf("decode valid compaction state: %v", err)
	}
	if decoded.CompactionState == nil ||
		decoded.CompactionState.SucceededRuns != 3 ||
		decoded.CompactionState.PeriodStartedAtMs == nil || *decoded.CompactionState.PeriodStartedAtMs != 1000 ||
		decoded.CompactionState.LastRunAtMs == nil || *decoded.CompactionState.LastRunAtMs != 2000 ||
		!decoded.CompactionState.NoticePending ||
		decoded.CompactionState.NoticeMessageID == nil || *decoded.CompactionState.NoticeMessageID != "msg-1" {
		t.Fatalf("unexpected decoded compaction state: %#v", decoded.CompactionState)
	}

	row.CompactionState = []byte(`{"succeeded_runs":-1,"notice_pending":false}`)
	if _, err := contextFromRowWithTaskMetadata(row, nil, nil); err == nil {
		t.Fatal("expected error for negative succeeded_runs in stored compaction state")
	}

	neg := int64(-5)
	msgID := "msg-1"
	emptyID := "   "
	tooLongID := strings.Repeat("a", 1001)
	if !validCompactionState(nil) {
		t.Fatal("expected nil compaction state to be valid")
	}
	if !validCompactionState(&CompactionState{SucceededRuns: 0, NoticePending: true, NoticeMessageID: &msgID}) {
		t.Fatal("expected compaction state with notice_message_id and notice_pending=true to be valid")
	}
	for _, invalid := range []*CompactionState{
		{SucceededRuns: -1, NoticePending: false},
		{SucceededRuns: 0, PeriodStartedAtMs: &neg, NoticePending: false},
		{SucceededRuns: 0, LastRunAtMs: &neg, NoticePending: false},
		{SucceededRuns: 0, NoticePending: false, NoticeMessageID: &msgID},
		{SucceededRuns: 0, NoticePending: true, NoticeMessageID: &emptyID},
		{SucceededRuns: 0, NoticePending: true, NoticeMessageID: &tooLongID},
	} {
		if validCompactionState(invalid) {
			t.Fatalf("validCompactionState(%#v) = true, want false", invalid)
		}
		if err := validateSetContextCompactionStateInput(SetContextCompactionStateInput{
			ContextKey:      key,
			Epoch:           "agent-epoch-v1:1:abc",
			CompactionState: invalid,
		}); !errors.Is(err, ErrInvalid) {
			t.Fatalf("validateSetContextCompactionStateInput(%#v) error = %v, want ErrInvalid", invalid, err)
		}
	}
	if err := validateSetContextCompactionStateInput(SetContextCompactionStateInput{
		ContextKey:              key,
		Epoch:                   "agent-epoch-v1:1:abc",
		ExpectedSessionRevision: &neg,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("validateSetContextCompactionStateInput negative session revision = %v, want ErrInvalid", err)
	}
	zero := int64(0)
	if err := validateSetContextCompactionStateInput(SetContextCompactionStateInput{
		ContextKey:              key,
		Epoch:                   "agent-epoch-v1:1:abc",
		ExpectedSessionRevision: &zero,
	}); err != nil {
		t.Fatalf("validateSetContextCompactionStateInput zero session revision = %v, want nil", err)
	}
}
