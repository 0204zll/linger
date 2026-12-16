package typedcard

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

func TestNormalizeSiteDomain(t *testing.T) {
	cases := []struct {
		raw     string
		want    string
		wantErr bool
	}{
		{raw: "https://sub.docs.github.com/org/repo?tab=1", want: "github.com"},
		{raw: "https://WWW.BBC.CO.UK/news", want: "bbc.co.uk"},
		{raw: "portal.example.org:8443", want: "example.org"},
		{raw: "example.com.", want: "example.com"},
		{raw: "http://127.0.0.1:8080/login", wantErr: true},
		{raw: "http://192.168.1.10/admin", wantErr: true},
		{raw: "http://[::1]/login", wantErr: true},
		{raw: "http://localhost:3000/app", wantErr: true},
		{raw: "https://wiki.internal/doc", wantErr: true},
		{raw: "https://printer.local/status", wantErr: true},
		{raw: "https://user:pass@github.com/private", wantErr: true},
		{raw: "ftp://github.com/file", wantErr: true},
		{raw: "", wantErr: true},
	}
	for _, tc := range cases {
		got, err := NormalizeSiteDomain(tc.raw)
		if tc.wantErr {
			if err == nil {
				t.Errorf("NormalizeSiteDomain(%q) = %q, want error", tc.raw, got)
			}
			continue
		}
		if err != nil || got != tc.want {
			t.Errorf("NormalizeSiteDomain(%q) = (%q, %v), want (%q, nil)", tc.raw, got, err, tc.want)
		}
	}
}

func TestWebSiteAuthDraftAndAnswers(t *testing.T) {
	draft, err := DecisionCommand{
		WebSiteAuth: &WebSiteAuthDecision{
			Prompt:     "Allow me to read github.com using your signed-in local browser?",
			SiteDomain: "api.github.com",
			URL:        "https://github.com/org/private-repo",
		},
	}.draft()
	if err != nil {
		t.Fatalf("draft() err = %v", err)
	}
	if draft.kind != DecisionKindWebSiteAuth || !draft.connection || draft.lifetime != 30*time.Minute {
		t.Fatalf("unexpected draft: %+v", draft)
	}
	view, ok := draft.view.(webSiteAuthView)
	if !ok || view.SiteDomain != "github.com" {
		t.Fatalf("unexpected draft view: %+v", draft.view)
	}

	// Mismatched URL and SiteDomain must be rejected.
	if _, err := (WebSiteAuthDecision{
		Prompt:     "Allow",
		SiteDomain: "github.com",
		URL:        "https://gitlab.com/org/repo",
	}).draft(); err == nil {
		t.Fatal("expected error for mismatched URL and site_domain")
	}

	rawView, _ := json.Marshal(view)

	// Approve once (default scope when omitted).
	ans, status, err := normalizeDecisionAnswer(DecisionKindWebSiteAuth, rawView, DecisionAnswerCommand{Decision: "approve"})
	if err != nil || status != "answered" || ans.Decision != "approve" || ans.ApprovalScope != "once" {
		t.Fatalf("approve default = (%+v, %q, %v)", ans, status, err)
	}

	// Approve always.
	ans, status, err = normalizeDecisionAnswer(DecisionKindWebSiteAuth, rawView, DecisionAnswerCommand{Decision: "approve", ApprovalScope: "always"})
	if err != nil || status != "answered" || ans.ApprovalScope != "always" {
		t.Fatalf("approve always = (%+v, %q, %v)", ans, status, err)
	}

	// Reject task scope on web_site_auth.
	if _, _, err := normalizeDecisionAnswer(DecisionKindWebSiteAuth, rawView, DecisionAnswerCommand{Decision: "approve", ApprovalScope: "task"}); err == nil {
		t.Fatal("expected error for task scope on web_site_auth")
	}

	// Deny.
	ans, status, err = normalizeDecisionAnswer(DecisionKindWebSiteAuth, rawView, DecisionAnswerCommand{Decision: "deny", Comment: "No thanks"})
	if err != nil || status != "denied" || ans.Decision != "deny" || ans.Comment != "No thanks" {
		t.Fatalf("deny = (%+v, %q, %v)", ans, status, err)
	}
}

func TestWebSiteAuthNoticeAndProjection(t *testing.T) {
	viewJSON, _ := json.Marshal(webSiteAuthView{
		Prompt:     "Allow me to read github.com using your signed-in local browser?",
		SiteDomain: "github.com",
		URL:        "https://github.com/org/private-repo",
	})
	ansJSON, _ := json.Marshal(decisionAnswer{Decision: "approve", ApprovalScope: "always"})

	notice, err := decisionNoticeText("decision_site_1", decisionRecord{
		Kind:   DecisionKindWebSiteAuth,
		Status: "answered",
		View:   viewJSON,
		Answer: ansJSON,
	})
	if err != nil {
		t.Fatalf("decisionNoticeText err = %v", err)
	}
	if !strings.Contains(notice, "github.com") || !strings.Contains(notice, "until revoked") || !strings.Contains(notice, "teamhub web open https://github.com/org/private-repo") {
		t.Fatalf("unexpected approved notice: %s", notice)
	}

	expiredNotice, err := decisionNoticeText("decision_site_2", decisionRecord{
		Kind:   DecisionKindWebSiteAuth,
		Status: "expired",
		View:   viewJSON,
	})
	if err != nil {
		t.Fatalf("expired notice err = %v", err)
	}
	if !strings.Contains(expiredNotice, "30 minutes") || !strings.Contains(expiredNotice, "denied") {
		t.Fatalf("unexpected expired notice: %s", expiredNotice)
	}

	actor := store.Actor{ID: "actor_1", TenantID: "tenant_1", Kind: "human", DisplayName: "Alice"}
	agent := store.Actor{ID: "actor_2", TenantID: "tenant_1", Kind: "agent", DisplayName: "Helper"}
	projected, err := encodeDecisionCard(
		store.MessageCard{CardType: "personal_notice", Intent: "decision_requested", Version: 2},
		actor, agent, &actor,
		decisionRecord{ID: "decision_site_1", Kind: DecisionKindWebSiteAuth, Status: "answered", View: viewJSON, Answer: ansJSON},
	)
	if err != nil {
		t.Fatalf("encodeDecisionCard err = %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(projected, &decoded); err != nil {
		t.Fatalf("unmarshal card: %v", err)
	}
	if decoded["kind"] != DecisionKindWebSiteAuth {
		t.Fatalf("kind = %v", decoded["kind"])
	}
	siteView := decoded["web_site_auth"].(map[string]any)
	if siteView["site_domain"] != "github.com" || siteView["url"] != "https://github.com/org/private-repo" {
		t.Fatalf("unexpected web_site_auth view: %+v", siteView)
	}
}
