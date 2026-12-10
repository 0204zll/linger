package runtimehistory

import (
	"context"
	"os"
	"path/filepath"
	"testing"
)

func TestRecordAndInspectAntigravityTurnsCorrelatesNoToolIDLessAndSuccessiveRuns(t *testing.T) {
	storeRoot := t.TempDir()
	sessionID := "agy-session-1"
	logsDir := filepath.Join(storeRoot, "brain", sessionID, ".system_generated", "logs")
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcriptPath := filepath.Join(logsDir, "transcript.jsonl")

	// Turn 1: ID-less Antigravity tool call and result.
	turn1Data := `{"step_index":0,"type":"USER_INPUT","created_at":"2026-04-01T10:00:00Z","content":"check status"}` + "\n" +
		`{"step_index":1,"type":"PLANNER_RESPONSE","created_at":"2026-04-01T10:00:01Z","tool_calls":[{"name":"run_command","args":{"CommandLine":"\"git status\""}}]}` + "\n" +
		`{"step_index":2,"type":"GENERIC","created_at":"2026-04-01T10:00:02Z","content":"clean"}` + "\n" +
		`{"step_index":3,"type":"PLANNER_RESPONSE","created_at":"2026-04-01T10:00:03Z","content":"All clean."}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(turn1Data), 0o600); err != nil {
		t.Fatal(err)
	}
	recorded, err := RecordAntigravityTurn(storeRoot, sessionID, "antigravity-turn-1", 0)
	if err != nil || !recorded {
		t.Fatalf("RecordAntigravityTurn(turn1) = (%t, %v), want (true, nil)", recorded, err)
	}

	// Turn 2: No-tool reply appended to the same session.
	turn2Offset := int64(len(turn1Data))
	turn2Data := `{"step_index":4,"type":"USER_INPUT","created_at":"2026-04-01T10:01:00Z","content":"thanks"}` + "\n" +
		`{"step_index":5,"type":"PLANNER_RESPONSE","created_at":"2026-04-01T10:01:01Z","content":"You are welcome."}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(turn1Data+turn2Data), 0o600); err != nil {
		t.Fatal(err)
	}
	recorded, err = RecordAntigravityTurn(storeRoot, sessionID, "antigravity-turn-2", turn2Offset)
	if err != nil || !recorded {
		t.Fatalf("RecordAntigravityTurn(turn2) = (%t, %v), want (true, nil)", recorded, err)
	}

	page := InspectAntigravity(context.Background(), Request{CodexHome: storeRoot, ThreadID: sessionID})
	if page.Status != "available" || len(page.Records) != 6 {
		t.Fatalf("page = %+v, want 6 available records", page)
	}
	for i := 0; i < 4; i++ {
		if page.Records[i].TurnID != "antigravity-turn-1" {
			t.Fatalf("record %d turn_id = %q, want antigravity-turn-1", i, page.Records[i].TurnID)
		}
	}
	for i := 4; i < 6; i++ {
		if page.Records[i].TurnID != "antigravity-turn-2" {
			t.Fatalf("record %d turn_id = %q, want antigravity-turn-2", i, page.Records[i].TurnID)
		}
	}
}

func TestRecordAndInspectPiTurnsCorrelatesInFlightToolCallsAndSuccessiveRuns(t *testing.T) {
	home := t.TempDir()
	sessionID := "pi-session-1"
	sessionDir := filepath.Join(home, "sessions", sessionID)
	if err := os.MkdirAll(sessionDir, 0o700); err != nil {
		t.Fatal(err)
	}
	transcriptPath := filepath.Join(sessionDir, "2026-04-01T10-00-00_"+sessionID+".jsonl")

	// Turn 1: in-flight toolCall on assistant message (before toolResult exists).
	turn1Data := `{"type":"session","id":"` + sessionID + `","cwd":"/work"}` + "\n" +
		`{"type":"message","id":"u1","parentId":null,"message":{"role":"user","content":"inspect repo"}}` + "\n" +
		`{"type":"message","id":"a1","parentId":"u1","message":{"role":"assistant","content":[{"type":"toolCall","id":"call_pi_inflight","name":"read","arguments":{"path":"README.md"}}]}}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(turn1Data), 0o600); err != nil {
		t.Fatal(err)
	}
	recorded, err := RecordPiTurn(sessionDir, sessionID, "pi-turn-1", 0)
	if err != nil || !recorded {
		t.Fatalf("RecordPiTurn(turn1) = (%t, %v), want (true, nil)", recorded, err)
	}

	page := InspectPi(context.Background(), Request{CodexHome: home, ThreadID: sessionID})
	if page.Status != "available" || len(page.Records) != 3 {
		t.Fatalf("in-flight page = %+v, want 3 records", page)
	}
	if page.Records[1].TurnID != "pi-turn-1" || page.Records[2].TurnID != "pi-turn-1" {
		t.Fatalf("turn IDs = [%q, %q], want pi-turn-1", page.Records[1].TurnID, page.Records[2].TurnID)
	}
	if page.Records[2].ToolCallID != "call_pi_inflight" || page.Records[2].ToolName != "read" {
		t.Fatalf("in-flight assistant record = %+v, want ToolCallID=call_pi_inflight ToolName=read", page.Records[2])
	}

	// Turn 2: toolResult settles turn 1, then a no-tool turn 2 runs.
	turn1Settled := turn1Data +
		`{"type":"message","id":"r1","parentId":"a1","message":{"role":"toolResult","toolCallId":"call_pi_inflight","toolName":"read","content":[{"type":"text","text":"readme"}]}}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(turn1Settled), 0o600); err != nil {
		t.Fatal(err)
	}
	turn2Offset := PiTranscriptOffset(sessionDir, sessionID)
	if turn2Offset != int64(len(turn1Settled)) {
		t.Fatalf("PiTranscriptOffset = %d, want %d", turn2Offset, len(turn1Settled))
	}
	turn2Data := `{"type":"message","id":"u2","parentId":"r1","message":{"role":"user","content":"say hi"}}` + "\n" +
		`{"type":"message","id":"a2","parentId":"u2","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}` + "\n"
	if err := os.WriteFile(transcriptPath, []byte(turn1Settled+turn2Data), 0o600); err != nil {
		t.Fatal(err)
	}
	recorded, err = RecordPiTurn(sessionDir, sessionID, "pi-turn-2", turn2Offset)
	if err != nil || !recorded {
		t.Fatalf("RecordPiTurn(turn2) = (%t, %v), want (true, nil)", recorded, err)
	}

	page = InspectPi(context.Background(), Request{CodexHome: home, ThreadID: sessionID})
	if page.Status != "available" || len(page.Records) != 6 {
		t.Fatalf("two-turn page = %+v, want 6 records", page)
	}
	for i := 1; i <= 3; i++ {
		if page.Records[i].TurnID != "pi-turn-1" {
			t.Fatalf("record %d turn_id = %q, want pi-turn-1", i, page.Records[i].TurnID)
		}
	}
	for i := 4; i <= 5; i++ {
		if page.Records[i].TurnID != "pi-turn-2" {
			t.Fatalf("record %d turn_id = %q, want pi-turn-2", i, page.Records[i].TurnID)
		}
	}
}
