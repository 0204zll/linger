package localtools

import (
	"strings"
	"testing"
)

func TestUIStateLedgerSanitizesURLsAndBoundsMemos(t *testing.T) {
	if got := SanitizeLedgerPageURL("https://user:secret@example.com:8443/app/order?token=abc123#frag"); got != "https://example.com:8443/app/order" {
		t.Fatalf("SanitizeLedgerPageURL leaked credentials or query: %q", got)
	}
	if got := SanitizeLedgerPageURL("javascript:alert(1)"); got != "" {
		t.Fatalf("javascript URL must be rejected, got %q", got)
	}

	var l uiStateLedger
	// Empty ledger emits nothing (keeps ordinary turns clean).
	if block := l.FormatBlock(nil); block != "" {
		t.Fatalf("empty ledger should emit empty string, got %q", block)
	}

	l.RecordPageURL("https://shop.example.com/cart?session=secret")
	l.RecordDesktopWindow(42, 700, "TextEdit")
	if err := l.SetMemo("total", "5192"); err != nil {
		t.Fatalf("SetMemo failed: %v", err)
	}
	if err := l.SetMemo("bad key!", "x"); err == nil {
		t.Fatal("expected invalid memo key error")
	}

	block := l.FormatBlock(&verifiedFileReceipt{Verified: true, Path: "/tmp/out.txt", SizeBytes: 42})
	if !strings.HasPrefix(block, "<ui_state_ledger>\n") || !strings.HasSuffix(block, "\n</ui_state_ledger>") {
		t.Fatalf("malformed ledger block: %q", block)
	}
	if strings.Contains(block, "session=secret") {
		t.Fatalf("ledger leaked query string: %q", block)
	}
	for _, want := range []string{
		"desktop: app=TextEdit pid=42 window_id=700",
		"page: https://shop.example.com/cart",
		"file_receipt: path=/tmp/out.txt verified=true size_bytes=42",
		"memo.total=5192",
	} {
		if !strings.Contains(block, want) {
			t.Fatalf("ledger missing %q in:\n%s", want, block)
		}
	}

	l.Reset()
	if block := l.FormatBlock(nil); block != "" {
		t.Fatalf("Reset did not clear ledger: %q", block)
	}
}
