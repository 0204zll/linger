package externalsource

import (
	"context"
	"encoding/base64"
	"errors"
	"mime"
	"net/mail"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/feishu"
)

func TestFeishuSubjectEditDoesNotDropBodyParts(t *testing.T) {
	for _, tc := range []struct {
		name, kind, first, second string
		wantWrite                 bool
	}{
		{"mixed plain bodies", "multipart/mixed", "text/plain", "text/plain", false},
		{"mixed HTML bodies", "multipart/mixed", "text/html", "text/html", false},
		{"mixed plain and HTML", "multipart/mixed", "text/plain", "text/html", false},
		{"plain and HTML alternatives", "multipart/alternative", "text/plain", "text/html", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := strings.Join([]string{
				"Subject: old", "Content-Type: " + tc.kind + "; boundary=parts", "",
				"--parts", "Content-Type: " + tc.first, "", "First paragraph.",
				"--parts", "Content-Type: " + tc.second, "", "Second paragraph.", "--parts--", "",
			}, "\r\n")
			var saved []byte
			mailbox := feishu.NewMailbox(func(_ context.Context, _ string, args map[string]any) (map[string]any, error) {
				if strings.HasSuffix(args["path"].(string), "/profile") {
					return map[string]any{"status": "ok", "data": map[string]string{"primary_email_address": "owner@example.test"}}, nil
				}
				switch args["method"] {
				case "GET":
					message := map[string]string{"raw": base64.URLEncoding.EncodeToString([]byte(raw))}
					return map[string]any{"status": "ok", "data": map[string]any{"draft": map[string]any{"message": message}}}, nil
				case "PUT":
					var err error
					saved, err = feishu.DecodeBase64URL(args["data"].(map[string]string)["raw"])
					return map[string]any{"status": "ok"}, err
				default:
					t.Fatalf("unexpected mock call: %v", args)
					return nil, nil
				}
			}, nil)
			call := feishuMailCall{mailbox: mailbox, args: map[string]any{"draft_id": "d1", "subject": "new"}}
			_, err := call.updateDraft(t.Context())
			if !tc.wantWrite {
				if !errors.Is(err, feishu.ErrMalformedMessage) || saved != nil {
					t.Fatalf("unrepresentable edit: err=%v, wrote=%t", err, saved != nil)
				}
				return
			}
			decoded, headerErr := mail.ReadMessage(strings.NewReader(string(saved)))
			if headerErr != nil {
				t.Fatal(headerErr)
			}
			mediaType, _, mediaErr := mime.ParseMediaType(decoded.Header.Get("Content-Type"))
			if mediaErr != nil || mediaType != "multipart/alternative" {
				t.Fatalf("saved Content-Type=%q err=%v", decoded.Header.Get("Content-Type"), mediaErr)
			}
			got, parseErr := feishu.ParseMessage(saved)
			if err != nil || parseErr != nil || got.Subject != "new" || got.Text != "First paragraph." || got.HTML != "Second paragraph." {
				t.Fatalf("saved draft=%+v err=%v parseErr=%v", got, err, parseErr)
			}
		})
	}
}
