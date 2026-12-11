package native

import (
	"bufio"
	"errors"
	"io"
	"os"
	"strings"
	"testing"
)

// Write the newline and next frame together so the discard cannot rely on
// the pipe's read boundaries lining up with JSONL frames.
func TestPiFrameScannerDiscardsOversizedSummary(t *testing.T) {
	const compact = `{"type":"agent_end"}`
	const settled = `{"type":"agent_settled"}`
	for _, tc := range []struct {
		name             string
		suffix           string
		followedBySettle bool
	}{
		{"CRLF and settled", "\"}]}\r\n" + settled + "\n", true},
		{"EOF", "\"}]}", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r, w, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			done := make(chan error, 1)
			go func() {
				defer w.Close()
				done <- writeOversizedPiFrame(w, `{"meta":{"type":"response"}, "type":"agent_end","messages":[{"text":"`, tc.suffix)
			}()
			scanner := newFrameScanner(r)
			scanner.oversized = piOversizedSummary
			if !scanner.Scan() || string(scanner.Bytes()) != compact {
				t.Fatalf("missing summary: %v", scanner.Err())
			}
			if tc.followedBySettle && (!scanner.Scan() || string(scanner.Bytes()) != settled) {
				t.Fatalf("missing settled: %v", scanner.Err())
			}
			if scanner.Scan() || scanner.Err() != nil {
				t.Fatalf("expected EOF: %v", scanner.Err())
			}
			if err := <-done; err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestPiFrameScannerRejectsOversizedRequiredFrames(t *testing.T) {
	for _, prefix := range []string{
		`{"type":"response","data":"`,
		`{"type":"agent_settled","data":"`,
		`{"nested":{"type":"agent_end"},"type":"unknown","data":"`,
		`{"items":[{"type":"agent_end"}],"data":"`,
		`[{"type":"agent_end","data":"`,
		`{"TYPE":"agent_end","data":"`,
	} {
		scanner := newFrameScanner(strings.NewReader(prefix + strings.Repeat("x", 256) + "\n"))
		scanner.limit = 128
		scanner.oversized = piOversizedSummary
		if scanner.Scan() || !errors.Is(scanner.Err(), bufio.ErrTooLong) {
			t.Fatalf("expected frame limit error for %s: %v", prefix, scanner.Err())
		}
	}
}

func writeOversizedPiFrame(w io.Writer, prefix, suffix string) error {
	if _, err := io.WriteString(w, prefix); err != nil {
		return err
	}
	chunk := strings.Repeat("x", frameInitialBuffer)
	for size := 0; size <= frameLimit; size += len(chunk) {
		if _, err := io.WriteString(w, chunk); err != nil {
			return err
		}
	}
	_, err := io.WriteString(w, suffix)
	return err
}

func TestPiProcessReadsPastOversizedSummaryOnly(t *testing.T) {
	for _, tc := range []struct {
		name, prefix string
		settles      bool
	}{
		{"turn summary", `{"type":"agent_end","data":"`, true},
		{"response", `{"type":"response","data":"`, false},
		{"nested summary", `{"meta":{"type":"agent_end"},"type":"response","data":"`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			turn := newTestPiTurn(t)
			proc := turn.proc
			r, w, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			defer r.Close()
			proc.stdout, proc.closed, proc.turn = r, make(chan struct{}), turn
			done := make(chan error, 1)
			go func() {
				defer w.Close()
				done <- writeOversizedPiFrame(w, tc.prefix, "\"}\r\n"+`{"type":"agent_settled"}`+"\n")
			}()
			proc.read()
			_ = r.Close()
			writeErr := <-done
			if tc.settles {
				if !turn.settledClosed || turn.failure != "" || writeErr != nil {
					t.Fatalf("settled=%v, failure=%q, write=%v", turn.settledClosed, turn.failure, writeErr)
				}
			} else if turn.settledClosed || !errors.Is(proc.closedError(), bufio.ErrTooLong) {
				t.Fatalf("expected oversized frame failure, got %v", proc.closedError())
			}
		})
	}
}
