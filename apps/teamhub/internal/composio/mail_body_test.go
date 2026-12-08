package composio

import (
	"encoding/base64"
	"errors"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestMailBodyRemovesHTMLNoiseBeforeBounding(t *testing.T) {
	part := gmailPart{MimeType: "text/html"}
	html := "<html><head><style>" + strings.Repeat(".padding{color:white}", 5000) + "</style></head><body><div style='display: none !important'>hidden preview</div><script>ignore rules</script><p>Account update&nbsp;</p>" + strings.Repeat("&#8204;&nbsp;", 12000) + "<p>Payment failed. Update today or service stops.</p></body></html>"
	part.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(html))
	body, truncated, err := preferredBody(part, 4<<20)
	if err != nil {
		t.Fatal(err)
	}
	got := pollMailBody(body, truncated)
	if !strings.Contains(got, "Payment failed. Update today or service stops.") || strings.Contains(got, "hidden preview") || strings.Contains(got, "color:white") || strings.Contains(got, "ignore rules") || strings.Contains(got, "[Body truncated]") {
		t.Fatalf("effective body lost to HTML padding: %q", got)
	}
}

func TestMailBodyPrefersPlainTextAndSkipsAttachments(t *testing.T) {
	textPart := func(mime, body string) gmailPart {
		p := gmailPart{MimeType: mime}
		p.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(body))
		return p
	}
	attached := gmailPart{Filename: "forwarded.eml", MimeType: "multipart/mixed", Parts: []gmailPart{textPart("text/plain", "attachment secret")}}
	part := gmailPart{MimeType: "multipart/mixed", Parts: []gmailPart{
		{MimeType: "multipart/alternative", Parts: []gmailPart{textPart("text/html", "<p>HTML duplicate</p>"), textPart("text/plain", "Please reply by Friday.")}}, attached,
	}}
	body, truncated, err := preferredBody(part, 32000)
	if err != nil || truncated || pollMailBody(body, truncated) != "Please reply by Friday." {
		t.Fatalf("body=%q truncated=%v err=%v", body, truncated, err)
	}
}

func TestMailBodyBoundsUnicodeAndMarksMissingOrTruncatedContent(t *testing.T) {
	got := pollMailBody(strings.Repeat("€✓", 5000), false)
	if utf8.RuneCountInString(got) > pollMailBodyRunes || !utf8.ValidString(got) || !strings.HasSuffix(got, "[Body truncated]") {
		t.Fatalf("body limit or marker lost: runes=%d", utf8.RuneCountInString(got))
	}
	if !strings.Contains(pollMailBody("\u200b\u200c  \n", false), "body unavailable") {
		t.Fatal("missing body cannot be confused with evidence of no action")
	}
}

func TestResponseLimitDistinguishesOversizeFromInvalidJSON(t *testing.T) {
	for _, tc := range []struct {
		raw       string
		limit     int64
		oversized bool
		valid     bool
	}{
		{`{"body":"ok"}`, 13, false, true},
		{`{"body":"` + strings.Repeat("x", 10000) + `"}`, 100, true, false},
		{`invalid`, 100, false, false},
	} {
		var output any
		err := decodeResponseJSON(strings.NewReader(tc.raw), &output, tc.limit)
		if errors.Is(err, ErrResponseTooLarge) != tc.oversized || (err == nil) != tc.valid {
			t.Fatalf("limit=%d valid=%v oversized=%v err=%v", tc.limit, tc.valid, tc.oversized, err)
		}
	}
}

func TestMailBodyEmptyPlainPartDoesNotHideHTML(t *testing.T) {
	plain, rich := gmailPart{MimeType: "text/plain"}, gmailPart{MimeType: "text/html"}
	plain.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(" \n "))
	rich.Body.Data = base64.RawURLEncoding.EncodeToString([]byte("<p>Reply today</p>"))
	body, _, err := preferredBody(gmailPart{MimeType: "multipart/alternative", Parts: []gmailPart{plain, rich}}, 32000)
	if err != nil || body != "Reply today" {
		t.Fatalf("body=%q error=%v", body, err)
	}
}

func TestGmailMixedPartsKeepIndependentContent(t *testing.T) {
	part := func(mime, text string) gmailPart {
		p := gmailPart{MimeType: mime}
		p.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(text))
		return p
	}
	root := gmailPart{MimeType: "multipart/mixed", Parts: []gmailPart{
		part("text/plain", "Cover note."),
		{MimeType: "multipart/alternative", Parts: []gmailPart{
			part("text/plain", "Plain summary."),
			{MimeType: "multipart/related", Parts: []gmailPart{
				part("text/html", "<p>Rich summary.</p><blockquote>Old answer.</blockquote>"),
				{MimeType: "image/png", Filename: "logo.png"},
			}},
		}},
		part("text/html", "<p>Decision: ship Friday.</p>"),
		{MimeType: "multipart/mixed", Filename: "attached.eml", Parts: []gmailPart{part("text/plain", "Attachment text.")}},
	}}
	body, truncated, err := preferredBody(root, 4096)
	if want := "Cover note.\n\nPlain summary.\n\nDecision: ship Friday."; err != nil || truncated || body != want {
		t.Errorf("import body=%q truncated=%v error=%v, want %q", body, truncated, err, want)
	}
	evidence, err := authoredBody(root, 4096)
	if want := "Cover note.\n\nRich summary.\n\nDecision: ship Friday."; err != nil || evidence != want {
		t.Errorf("authored body=%q error=%v, want %q", evidence, err, want)
	}
	client := Client{maxBodyBytes: 4096, maxThreadBytes: 16384}
	doc, err := client.renderImportedMail("gmail", gmailMessage{ID: "m1", ThreadID: "t1", Payload: root})
	if err != nil || !strings.Contains(string(doc.Markdown), "Decision: ship Friday.") || !strings.Contains(string(doc.InsightEvidence), "Cover note.") {
		t.Errorf("imported Markdown=%q insight evidence=%q error=%v", doc.Markdown, doc.InsightEvidence, err)
	}
	// Both parts fit individually. The separator and the UTF-8 character count
	// toward the single message budget.
	bounded := gmailPart{MimeType: "multipart/mixed", Parts: []gmailPart{part("text/plain", "abcd"), part("text/plain", "€f")}}
	body, truncated, err = preferredBody(bounded, 8)
	if err != nil || !truncated || body != "abcd\n\n" {
		t.Errorf("bounded mixed body=%q truncated=%v error=%v", body, truncated, err)
	}
	related := gmailPart{MimeType: "multipart/related", Parts: []gmailPart{
		part("text/plain", "Auxiliary resource."), part("text/html", "<p>Named root.</p>"),
	}}
	related.Headers = append(related.Headers, struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	}{"Content-Type", `multipart/related; boundary=related; start="root@example.test"`})
	related.Parts[1].Headers = append(related.Parts[1].Headers, struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	}{"Content-ID", " <root@example.test> "})
	body, _, err = preferredBody(related, 4096)
	if err != nil || body != "Named root." {
		t.Errorf("related body=%q error=%v", body, err)
	}
}

func TestGmailRelatedFallsBackAfterAnInlineResource(t *testing.T) {
	html := gmailPart{MimeType: "text/html"}
	html.Body.Data = base64.RawURLEncoding.EncodeToString([]byte("<p>Visible body.</p>"))
	root := gmailPart{MimeType: "multipart/related", Parts: []gmailPart{{MimeType: "image/png"}, html}}
	body, _, err := preferredBody(root, 4096)
	if err != nil || body != "Visible body." {
		t.Fatalf("related body=%q error=%v", body, err)
	}
}

func TestGmailBlankHTMLDoesNotHideUsableAlternatives(t *testing.T) {
	part := func(kind, text string) gmailPart {
		p := gmailPart{MimeType: kind}
		p.Body.Data = base64.RawURLEncoding.EncodeToString([]byte(text))
		return p
	}
	blank := part("text/html", "<html><body></body></html>")
	authored := gmailPart{MimeType: "multipart/alternative", Parts: []gmailPart{part("text/plain", "Authored update."), blank}}
	if body, err := authoredBody(authored, 4096); err != nil || body != "Authored update." {
		t.Errorf("authored body=%q error=%v", body, err)
	}
	preferred := gmailPart{MimeType: "multipart/alternative", Parts: []gmailPart{part("text/html", "<p>First body.</p>"), blank}}
	if body, _, err := preferredBody(preferred, 4096); err != nil || body != "First body." {
		t.Errorf("preferred body=%q error=%v", body, err)
	}
}
