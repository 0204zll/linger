package feishu

import (
	"bytes"
	"slices"
	"testing"
)

func TestMessageRoundTripKeepsBodiesAttachmentsAndThreading(t *testing.T) {
	original := Message{
		To: []string{"alice@example.com"}, Cc: []string{"bob@example.com"}, Bcc: []string{"carol@example.com"},
		Subject: "Re: Q3 plan été \U0001F680", Text: "Plain body\nsecond line", HTML: "<p>Plain body</p>",
		InReplyTo: "<orig@example.com>", References: []string{"<root@example.com>", "<orig@example.com>"},
		Attachments: []Attachment{
			{Name: "report.pdf", ContentType: "application/pdf", Data: bytes.Repeat([]byte{0, 1, 2, 250}, 100)},
			{Name: "logo.png", ContentType: "image/png", ContentID: "logo", Inline: true, Data: []byte("png")},
		},
	}
	raw, err := BuildMessage(original)
	if err != nil {
		t.Fatal(err)
	}
	parsed, err := ParseMessage(raw)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(parsed.To, original.To) || !slices.Equal(parsed.Cc, original.Cc) || !slices.Equal(parsed.Bcc, original.Bcc) {
		t.Fatalf("addresses = %v %v %v", parsed.To, parsed.Cc, parsed.Bcc)
	}
	if parsed.Subject != original.Subject || parsed.Text != original.Text || parsed.HTML != original.HTML {
		t.Fatalf("subject=%q text=%q html=%q", parsed.Subject, parsed.Text, parsed.HTML)
	}
	if parsed.InReplyTo != original.InReplyTo || !slices.Equal(parsed.References, original.References) {
		t.Fatalf("threading = %q %v", parsed.InReplyTo, parsed.References)
	}
	if len(parsed.Attachments) != 2 || !bytes.Equal(parsed.Attachments[0].Data, original.Attachments[0].Data) ||
		parsed.Attachments[0].Name != "report.pdf" || !parsed.Attachments[1].Inline || parsed.Attachments[1].ContentID != "logo" {
		t.Fatalf("attachments = %+v", parsed.Attachments)
	}
}

func TestPlainMessageHasOneTextPart(t *testing.T) {
	raw, err := BuildMessage(Message{To: []string{"alice@example.com"}, Subject: "Hi", Text: "Hello"})
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte("multipart")) {
		t.Fatalf("a plain message became multipart:\n%s", raw)
	}
	parsed, err := ParseMessage(raw)
	if err != nil || parsed.Text != "Hello" || len(parsed.Attachments) != 0 {
		t.Fatalf("parsed = %+v err = %v", parsed, err)
	}
}

func TestAttachmentContentTypeHandlesParametersAndInvalidValues(t *testing.T) {
	cases := []struct {
		name     string
		rawType  string
		wantType string
		data     []byte
	}{
		{name: "report.csv", rawType: "text/csv; charset=utf-8", wantType: "text/csv", data: []byte("a,b\n1,2\n")},
		{name: "payload.json", rawType: " application/json; charset=utf-8 ", wantType: "application/json", data: []byte(`{"ok":true}`)},
		{name: "notes.txt", rawType: "text/plain; charset=utf-8; name=stale.txt", wantType: "text/plain", data: []byte("note")},
		{name: "case-param.txt", rawType: "text/plain; NAME=stale.txt", wantType: "text/plain", data: []byte("case")},
		{name: "r\u00e9sum\u00e9.csv", rawType: "text/csv; charset=utf-8", wantType: "text/csv", data: []byte("col\nval\n")},
		{name: "blob.bin", rawType: "not a valid/media/type", wantType: "application/octet-stream", data: []byte{1, 2, 3}},
		{name: "empty.bin", rawType: "", wantType: "application/octet-stream", data: []byte{4, 5}},
		{name: "no-type.bin", rawType: "/plain", wantType: "application/octet-stream", data: []byte{6}},
		{name: "no-subtype.bin", rawType: "text/", wantType: "application/octet-stream", data: []byte{7}},
		{name: "bad-param.bin", rawType: "text/plain; invalid-param", wantType: "application/octet-stream", data: []byte{8}},
		{name: "bad-attr.bin", rawType: "text/plain; *0=bad", wantType: "application/octet-stream", data: []byte{9}},
		{name: "injected.txt", rawType: "text/plain\r\nX-Injected: true", wantType: "application/octet-stream", data: []byte("safe")},
		{name: "table.csv", rawType: "csv", wantType: "application/octet-stream", data: []byte("x,y\n")},
		{name: "doc.pdf", rawType: "pdf", wantType: "application/octet-stream", data: []byte("%PDF-1.4")},
		{name: "export.csv", rawType: "csv; charset=utf-8", wantType: "application/octet-stream", data: []byte("z\n")},
		{name: "", rawType: "csv", wantType: "application/octet-stream", data: []byte("anon")},
		{name: "", rawType: "text/plain; charset=utf-8; name=stale.txt", wantType: "text/plain", data: []byte("anon-text")},
		{name: "mixed.dat", rawType: "multipart/mixed; boundary=foo", wantType: "application/octet-stream", data: []byte("raw-mixed")},
		{name: "upper-mixed.dat", rawType: "MULTIPART/MIXED; boundary=foo", wantType: "application/octet-stream", data: []byte("raw-upper")},
		{name: "alt.dat", rawType: "Multipart/Alternative; boundary=bar", wantType: "application/octet-stream", data: []byte("raw-alt")},
		{name: "form.dat", rawType: "multipart/form-data; boundary=baz", wantType: "application/octet-stream", data: []byte{}},
	}
	attachments := make([]Attachment, 0, len(cases))
	for _, tc := range cases {
		attachments = append(attachments, Attachment{Name: tc.name, ContentType: tc.rawType, Data: tc.data})
	}
	original := Message{
		To:          []string{"alice@example.com"},
		Subject:     "Attachments",
		Text:        "See attached",
		Attachments: attachments,
	}
	raw, err := BuildMessage(original)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, []byte("Content-Type: \r\n")) || bytes.Contains(raw, []byte("Content-Type:\r\n")) {
		t.Fatalf("attachment emitted empty Content-Type header:\n%s", raw)
	}
	if !bytes.Contains(raw, []byte("text/csv; charset=utf-8; name=report.csv")) {
		t.Fatalf("parameterized attachment Content-Type lost parameters:\n%s", raw)
	}
	if !bytes.Contains(raw, []byte("text/plain; charset=utf-8; name=notes.txt")) || bytes.Contains(raw, []byte("stale.txt")) {
		t.Fatalf("attachment Content-Type did not override stale name parameter:\n%s", raw)
	}
	for _, forbidden := range [][]byte{
		[]byte("Content-Type: csv"),
		[]byte("Content-Type: pdf"),
		[]byte("boundary=foo"),
		[]byte("boundary=bar"),
		[]byte("boundary=baz"),
		[]byte("multipart/alternative"),
		[]byte("multipart/form-data"),
		[]byte("X-Injected"),
	} {
		if bytes.Contains(bytes.ToLower(raw), bytes.ToLower(forbidden)) {
			t.Fatalf("attachment emitted forbidden Content-Type fragment %q:\n%s", forbidden, raw)
		}
	}
	parsed, err := ParseMessage(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(parsed.Attachments) != len(cases) {
		t.Fatalf("got %d attachments, want %d: %+v", len(parsed.Attachments), len(cases), parsed.Attachments)
	}
	for i, tc := range cases {
		got := parsed.Attachments[i]
		if got.ContentType != tc.wantType || got.Name != tc.name || !bytes.Equal(got.Data, tc.data) {
			t.Fatalf("attachment[%d] = {Name:%q ContentType:%q Data:%q}, want {Name:%q ContentType:%q Data:%q}",
				i, got.Name, got.ContentType, got.Data, tc.name, tc.wantType, tc.data)
		}
	}
}
