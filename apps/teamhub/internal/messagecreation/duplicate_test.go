package messagecreation

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestNormalizeVisibleTextFoldsFormattingAndPreservesMeaning(t *testing.T) {
	equivalentPairs := []struct {
		name string
		a, b string
	}{
		{
			name: "exact text",
			a:    "Got it, I will start working on the animation now.",
			b:    "Got it, I will start working on the animation now.",
		},
		{
			name: "whitespace and line breaks",
			a:    "Got it,\n\n  I will   start working\tnow.  ",
			b:    "Got it, I will start working now.",
		},
		{
			name: "case and punctuation variants",
			a:    "GOT IT — I will start working now!",
			b:    "got it, I will start working now...",
		},
		{
			name: "markdown emphasis code and blockquote",
			a:    "> **Got it**, I will `build` the file now!",
			b:    "Got it, I will build the file now.",
		},
		{
			name: "markdown headings and bullet markers",
			a:    "## Plan\n- First step\n- Second step",
			b:    "Plan:\n* First step\n* Second step",
		},
		{
			name: "strikethrough and zero-width characters",
			a:    "~~Got it~~, working on it.\u200b",
			b:    "Got it, working on it.",
		},
		{
			name: "unspaced script fullwidth and halfwidth punctuation",
			a:    "\u6536\u5230\uff0c\u6211\u6765\u505a\u2026\u2026\u5148\u786e\u8ba4\u4e00\u4e0b\u65b9\u5411\uff0c\u518d\u52a8\u624b\u3002",
			b:    "\u6536\u5230, \u6211\u6765\u505a... \u5148\u786e\u8ba4\u4e00\u4e0b\u65b9\u5411, \u518d\u52a8\u624b!",
		},
		{
			name: "fullwidth ASCII letters and digits",
			a:    "\uff33\uff54\uff45\uff50 \uff11: ready",
			b:    "Step 1: ready.",
		},
		{
			name: "ellipsis punctuation only",
			a:    "...",
			b:    "\u2026",
		},
		{
			name: "bullet before digit is still a list marker",
			a:    "- 1 item remaining",
			b:    "1 item remaining.",
		},
	}

	for _, tc := range equivalentPairs {
		t.Run("equal_"+tc.name, func(t *testing.T) {
			gotA := NormalizeVisibleText(tc.a)
			gotB := NormalizeVisibleText(tc.b)
			if gotA != gotB {
				t.Fatalf("NormalizeVisibleText mismatch:\n  a=%q -> %q\n  b=%q -> %q", tc.a, gotA, tc.b, gotB)
			}
		})
	}

	distinctPairs := []struct {
		name string
		a, b string
	}{
		{
			name: "different step numbers",
			a:    "Step 1 complete.",
			b:    "Step 2 complete.",
		},
		{
			name: "different counts in tool output",
			a:    "Found 3 errors in build.",
			b:    "Found 0 errors in build.",
		},
		{
			name: "decimal versus integer",
			a:    "Version 1.5 ready",
			b:    "Version 15 ready",
		},
		{
			name: "negative versus positive number",
			a:    "Delta: -5%",
			b:    "Delta: 5%",
		},
		{
			name: "standalone negative versus positive",
			a:    "-1",
			b:    "1",
		},
		{
			name: "different semantic emoji",
			a:    "\u2705 Build finished",
			b:    "\u274c Build finished",
		},
		{
			name: "different comparison operators",
			a:    "x > y",
			b:    "x < y",
		},
		{
			name: "different currency symbols",
			a:    "$100",
			b:    "\u20ac100",
		},
		{
			name: "different punctuation-only messages",
			a:    "...",
			b:    "???",
		},
		{
			name: "greater-than without space is not a blockquote",
			a:    ">5 items",
			b:    "5 items",
		},
	}

	for _, tc := range distinctPairs {
		t.Run("distinct_"+tc.name, func(t *testing.T) {
			gotA := NormalizeVisibleText(tc.a)
			gotB := NormalizeVisibleText(tc.b)
			if gotA == gotB {
				t.Fatalf("NormalizeVisibleText falsely collided:\n  a=%q\n  b=%q\n  both -> %q", tc.a, tc.b, gotA)
			}
		})
	}
}

func TestMatchesDuplicateDifferentiatesResourcesCardsMentionsAndReplyTargets(t *testing.T) {
	fileHashA := sha256Hex("file-v1")
	fileHashB := sha256Hex("file-v2")
	htmlHashA := sha256Hex("<div>v1</div>")
	htmlHashB := sha256Hex("<div>v2</div>")

	mustRow := func(segments []Segment, versions []storedResourceVersion, cardTitle, cardKind, replyTo string) VisibleMessageFingerprint {
		t.Helper()
		segJSON, err := json.Marshal(segments)
		if err != nil {
			t.Fatal(err)
		}
		verJSON, err := json.Marshal(versions)
		if err != nil {
			t.Fatal(err)
		}
		return FingerprintFromStoredRow(store.ListRunVisibleMessagesForDedupRow{
			ID:               "message_existing",
			Segments:         segJSON,
			ResourceVersions: verJSON,
			CardTitle:        cardTitle,
			CardKind:         cardKind,
			ReplyToMessageID: replyTo,
		})
	}

	t.Run("text only does not match text plus attachment", func(t *testing.T) {
		existing := mustRow([]Segment{{Type: "text", Content: "Here is the file."}}, nil, "", "", "")
		incoming := VisibleMessageFingerprint{
			NormalizedText: NormalizeVisibleText("Here is the file."),
			Resources: []ResourceFingerprint{{
				Kind: ResourceKindUploadFile, Filename: "app.html", MediaType: "text/html",
				SHA256: fileHashA, SizeBytes: 7, Label: NormalizeVisibleText("app.html"),
			}},
		}
		if MatchesDuplicate(incoming, existing) {
			t.Fatal("attachment-bearing message falsely matched text-only message")
		}
	})

	t.Run("different attachment bytes do not match", func(t *testing.T) {
		existing := mustRow(
			[]Segment{
				{Type: "text", Content: "Updated build."},
				{Type: "file", Content: "app.html", DocumentID: "doc_1", DocumentVersionID: "ver_1", Filename: "app.html", MediaType: "text/html"},
			},
			[]storedResourceVersion{{DocumentID: "doc_1", VersionID: "ver_1", Filename: "app.html", MediaType: "text/html", SHA256: fileHashA, SizeBytes: 7}},
			"", "", "",
		)
		incoming := VisibleMessageFingerprint{
			NormalizedText: NormalizeVisibleText("Updated build."),
			Resources: []ResourceFingerprint{{
				Kind: ResourceKindUploadFile, Filename: "app.html", MediaType: "text/html",
				SHA256: fileHashB, SizeBytes: 7, Label: NormalizeVisibleText("app.html"),
			}},
		}
		if MatchesDuplicate(incoming, existing) {
			t.Fatal("different attachment SHA256 falsely matched")
		}
	})

	t.Run("identical text and identical file upload matches", func(t *testing.T) {
		existing := mustRow(
			[]Segment{
				{Type: "text", Content: "Updated build."},
				{Type: "file", Content: "app.html", DocumentID: "doc_1", DocumentVersionID: "ver_1", Filename: "app.html", MediaType: "text/html"},
			},
			[]storedResourceVersion{{DocumentID: "doc_1", VersionID: "ver_1", Filename: "app.html", MediaType: "text/html", SHA256: fileHashA, SizeBytes: 7}},
			"", "", "",
		)
		incoming := VisibleMessageFingerprint{
			NormalizedText: NormalizeVisibleText("Updated build!"),
			Resources: []ResourceFingerprint{{
				Kind: ResourceKindUploadFile, Filename: "app.html", MediaType: "text/html",
				SHA256: fileHashA, SizeBytes: 7, Label: NormalizeVisibleText("app.html"),
			}},
		}
		if !MatchesDuplicate(incoming, existing) {
			t.Fatal("identical file upload and normalized text should match")
		}
	})

	t.Run("different document references do not match", func(t *testing.T) {
		existing := mustRow(
			[]Segment{
				{Type: "text", Content: "Review "},
				{Type: "document", Content: "Report", DocumentID: "doc_1", Presentation: "card"},
			},
			nil, "", "", "",
		)
		incoming := VisibleMessageFingerprint{
			NormalizedText: NormalizeVisibleText("Review "),
			Resources: []ResourceFingerprint{{
				Kind: ResourceKindDocumentRef, DocumentID: "doc_2", Presentation: "card", Label: NormalizeVisibleText("Report"),
			}},
		}
		if MatchesDuplicate(incoming, existing) {
			t.Fatal("different document IDs falsely matched")
		}
	})

	t.Run("different HTML fragments do not match while identical fragments match", func(t *testing.T) {
		existing := mustRow(
			[]Segment{{Type: "html_fragment", Content: "Chart", Html: "<div>v1</div>"}},
			nil, "", "", "",
		)
		different := VisibleMessageFingerprint{
			Resources: []ResourceFingerprint{{
				Kind: ResourceKindFragment, SHA256: htmlHashB, Label: NormalizeVisibleText("Chart"),
			}},
		}
		if MatchesDuplicate(different, existing) {
			t.Fatal("different fragment HTML falsely matched")
		}
		same := VisibleMessageFingerprint{
			Resources: []ResourceFingerprint{{
				Kind: ResourceKindFragment, SHA256: htmlHashA, Label: NormalizeVisibleText("Chart!"),
			}},
		}
		if !MatchesDuplicate(same, existing) {
			t.Fatal("identical fragment HTML and title should match")
		}
	})

	t.Run("different mentions and cards do not match", func(t *testing.T) {
		existing := mustRow(
			[]Segment{
				{Type: "reference", Content: "@Alice", Target: "actor_alice", TargetType: "user"},
				{Type: "text", Content: " please review"},
			},
			nil, "", "", "",
		)
		otherMention := VisibleMessageFingerprint{
			NormalizedText: NormalizeVisibleText("@Alice please review"),
			Mentions:       []string{"user:actor_bob"},
		}
		if MatchesDuplicate(otherMention, existing) {
			t.Fatal("different mention target falsely matched")
		}
		cardMsg := VisibleMessageFingerprint{
			NormalizedText: NormalizeVisibleText("Done."),
			HasCard:        true,
			CardTitle:      NormalizeVisibleText("Summary"),
		}
		plainMsg := PlainTextFingerprint("Done.", "")
		if MatchesDuplicate(cardMsg, plainMsg) {
			t.Fatal("card message falsely matched plain message")
		}
	})

	t.Run("different non-empty reply targets do not match while omitted reply target still matches", func(t *testing.T) {
		existing := PlainTextFingerprint("Confirmed.", "msg_1")
		if MatchesDuplicate(PlainTextFingerprint("Confirmed.", "msg_2"), existing) {
			t.Fatal("replies to different source messages falsely matched")
		}
		if !MatchesDuplicate(PlainTextFingerprint("Confirmed!", ""), existing) {
			t.Fatal("same text with omitted reply target should still match")
		}
	})

	t.Run("duplicate error unwraps to sentinel", func(t *testing.T) {
		err := &DuplicateMessageError{ExistingMessageID: "message_1"}
		if !errors.Is(err, ErrDuplicateMessage) {
			t.Fatalf("errors.Is(%v, ErrDuplicateMessage) = false", err)
		}
	})
}

func sha256Hex(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}
