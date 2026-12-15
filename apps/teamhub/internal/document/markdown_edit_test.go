package document

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestReplaceMarkdownValidation(t *testing.T) {
	emptyTitle := "   "
	oversizedTitle := strings.Repeat("t", 256)
	validTitle := "  Updated Spec  "

	if got, err := validateReplaceMarkdownInput(ReplaceMarkdownInput{
		AccountID: "acct_1", DocumentID: "doc_1", Markdown: "# Hello", Title: &validTitle,
	}); err != nil || got != "Updated Spec" {
		t.Fatalf("valid input: title=%q err=%v", got, err)
	}

	for name, input := range map[string]ReplaceMarkdownInput{
		"missing account":  {DocumentID: "doc_1", Markdown: "ok"},
		"missing document": {AccountID: "acct_1", Markdown: "ok"},
		"oversized":        {AccountID: "acct_1", DocumentID: "doc_1", Markdown: strings.Repeat("a", maxReplaceMarkdownBytes+1)},
		"invalid utf-8":    {AccountID: "acct_1", DocumentID: "doc_1", Markdown: string([]byte{0xff, 0xfe})},
		"blank title":      {AccountID: "acct_1", DocumentID: "doc_1", Markdown: "ok", Title: &emptyTitle},
		"oversized title":  {AccountID: "acct_1", DocumentID: "doc_1", Markdown: "ok", Title: &oversizedTitle},
	} {
		if _, err := validateReplaceMarkdownInput(input); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("%s: err=%v want ErrInvalidInput", name, err)
		}
	}

	var nilSvc *Service
	if _, err := nilSvc.ReplaceMarkdown(context.Background(), ReplaceMarkdownInput{
		AccountID: "acct_1", DocumentID: "doc_1", Markdown: "ok",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil service: err=%v want ErrInvalidInput", err)
	}

	noPool := &Service{}
	if _, err := noPool.ReplaceMarkdown(context.Background(), ReplaceMarkdownInput{
		AccountID: "acct_1", DocumentID: "doc_1", Markdown: "ok",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("nil pool: err=%v want ErrInvalidInput", err)
	}

	// Non-nil pool with nil runtime reaches ErrRuntimeUnavailable only after input validation passes.
	noRuntime := &Service{pool: &pgxpool.Pool{}}
	if _, err := noRuntime.ReplaceMarkdown(context.Background(), ReplaceMarkdownInput{
		AccountID: "acct_1", DocumentID: "doc_1", Markdown: strings.Repeat("a", maxReplaceMarkdownBytes+1),
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized with nil runtime: err=%v want ErrInvalidInput", err)
	}
	if _, err := noRuntime.ReplaceMarkdown(context.Background(), ReplaceMarkdownInput{
		AccountID: "acct_1", DocumentID: "doc_1", Markdown: "ok",
	}); !errors.Is(err, ErrRuntimeUnavailable) {
		t.Fatalf("nil runtime: err=%v want ErrRuntimeUnavailable", err)
	}
}
