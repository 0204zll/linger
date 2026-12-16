package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomevent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"golang.org/x/net/publicsuffix"
)

const (
	// webSiteAuthDecisionTTL bounds how long a pending web_site_auth card waits
	// for the Human; after 30 minutes it expires and is treated as denied.
	webSiteAuthDecisionTTL = 30 * time.Minute
	// webSiteAuthOnceGrantTTL is the validity window for a "once" site grant.
	webSiteAuthOnceGrantTTL = time.Hour
)

// WebSiteAuthDecision asks the Human to authorize signed-in local browser
// reads on SiteDomain for the requesting Agent.
type WebSiteAuthDecision struct {
	Prompt     string
	SiteDomain string
	URL        string
}

type webSiteAuthView struct {
	Prompt     string `json:"prompt"`
	SiteDomain string `json:"site_domain"`
	URL        string `json:"url"`
}

// WebSiteAuthorization represents one active per-site signed-in reading grant
// scoped to (Tenant, Human, Agent, registrable domain).
type WebSiteAuthorization struct {
	ID               string
	TenantID         string
	HumanActorID     string
	AgentActorID     string
	AgentDisplayName string
	SiteDomain       string
	Scope            string
	ExpiresAt        *time.Time
	CreatedAt        time.Time
}

// WebSiteAccessReceiptResult describes the Room receipt persisted for a
// signed-in local browser read.
type WebSiteAccessReceiptResult struct {
	MessageID  string
	SiteDomain string
	PageCount  int
}

// NormalizeSiteDomain extracts the canonical lowercase registrable domain
// (eTLD+1) from an absolute http(s) URL or bare domain name. IP literals,
// localhost, and bare intranet labels without a public suffix are rejected.
func NormalizeSiteDomain(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || len(trimmed) > 2048 || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", ErrInvalid
	}
	host := trimmed
	if strings.Contains(trimmed, "://") {
		parsed, err := url.Parse(trimmed)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" {
			return "", ErrInvalid
		}
		if parsed.User != nil {
			return "", ErrInvalid
		}
		host = parsed.Hostname()
	} else {
		if strings.ContainsAny(trimmed, "/?#@") {
			return "", ErrInvalid
		}
		if h, _, err := net.SplitHostPort(trimmed); err == nil {
			host = h
		}
	}
	host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if host == "" || len(host) > 253 || host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") ||
		net.ParseIP(host) != nil {
		return "", ErrInvalid
	}
	domain, err := publicsuffix.EffectiveTLDPlusOne(host)
	if err != nil || domain == "" || len(domain) > 253 {
		return "", ErrInvalid
	}
	return strings.ToLower(domain), nil
}

func (command WebSiteAuthDecision) draft() (decisionDraft, error) {
	prompt, err := normalizeConnectionPrompt(command.Prompt)
	if err != nil {
		return decisionDraft{}, err
	}
	siteDomain, err := NormalizeSiteDomain(command.SiteDomain)
	if err != nil {
		return decisionDraft{}, ErrInvalid
	}
	rawURL := strings.TrimSpace(command.URL)
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Host == "" || parsed.User != nil || len(rawURL) > 2048 {
		return decisionDraft{}, ErrInvalid
	}
	urlDomain, err := NormalizeSiteDomain(rawURL)
	if err != nil || urlDomain != siteDomain {
		return decisionDraft{}, ErrInvalid
	}
	return decisionDraft{
		kind:       DecisionKindWebSiteAuth,
		text:       prompt,
		request:    struct{}{},
		view:       webSiteAuthView{Prompt: prompt, SiteDomain: siteDomain, URL: rawURL},
		lifetime:   webSiteAuthDecisionTTL,
		connection: true,
	}, nil
}

func reusePendingWebSiteAuth(
	ctx context.Context, tx pgx.Tx, tenantID, roomID, agentID, humanID, siteDomain, alterEgoTaskID string,
) (CreateResult, bool, error) {
	eligible, err := connectionAuthParticipants(ctx, tx, tenantID, roomID, humanID, agentID)
	if err != nil {
		return CreateResult{}, false, err
	}
	if !eligible {
		return CreateResult{}, false, ErrForbidden
	}
	return pendingConnectionCard(ctx, tx, `SELECT message_id,id FROM decisions
 WHERE tenant_id=$1 AND room_id=$2 AND requested_by_actor_id=$3 AND decider_actor_id=$4
 AND kind='web_site_auth' AND lower(view->>'site_domain')=lower($5)
 AND status='pending' AND expires_at>clock_timestamp()
 AND alter_ego_task_id IS NOT DISTINCT FROM $6
 ORDER BY created_at DESC LIMIT 1`, tenantID, roomID, agentID, humanID, siteDomain, optionalText(alterEgoTaskID))
}

func upsertWebSiteAuthorizationInTx(
	ctx context.Context, tx pgx.Tx, tenantID, humanActorID, agentActorID, siteDomain, scope string,
) error {
	normalized, err := NormalizeSiteDomain(siteDomain)
	if err != nil {
		return ErrInvalid
	}
	if scope != "once" && scope != "always" {
		return ErrInvalid
	}
	var expiresAt pgtype.Timestamptz
	if scope == "once" {
		expiresAt = pgtype.Timestamptz{Time: time.Now().UTC().Add(webSiteAuthOnceGrantTTL), Valid: true}
	}
	_, err = tx.Exec(ctx, `INSERT INTO web_site_authorizations(
		id, tenant_id, human_actor_id, agent_actor_id, site_domain, scope, status, expires_at
	) VALUES($1,$2,$3,$4,$5,$6,'active',$7)
	ON CONFLICT (tenant_id, human_actor_id, agent_actor_id, lower(site_domain)) WHERE status='active'
	DO UPDATE SET scope=EXCLUDED.scope, expires_at=EXCLUDED.expires_at, updated_at=clock_timestamp()`,
		idgen.New("web_site_auth"), tenantID, humanActorID, agentActorID, normalized, scope, expiresAt)
	return err
}

func webSiteAuthCardView(view webSiteAuthView) (json.RawMessage, error) {
	return json.Marshal(struct {
		SiteDomain string `json:"site_domain"`
		URL        string `json:"url"`
	}{view.SiteDomain, view.URL})
}

func webSiteAuthNoticeText(decisionID string, view webSiteAuthView, status string, answer decisionAnswer, alterEgo bool) string {
	who, prefix := "The user", "Human interaction "+decisionID+" resolved: "
	if alterEgo {
		who, prefix = "The Sponsor", ""
	}
	switch status {
	case "answered":
		scopeText := "for 1 hour"
		if answer.ApprovalScope == "always" {
			scopeText = "until revoked"
		}
		return fmt.Sprintf("%s%s authorized signed-in local browser access to %s (%s). Run `teamhub web open %s` again now.",
			prefix, who, view.SiteDomain, scopeText, view.URL)
	case "denied":
		return prefix + deniedNotice(fmt.Sprintf("%s denied signed-in browser access to %s.", who, view.SiteDomain), answer.Comment)
	default:
		return fmt.Sprintf("%sThe signed-in browser authorization request for %s timed out after 30 minutes and was treated as denied. Do not retry or bypass it; tell the user.",
			prefix, view.SiteDomain)
	}
}

// CheckWebSiteAuthorization returns the active, unexpired signed-in browsing
// grant for (tenantID, humanActorID, agentActorID, siteDomain), if any.
func (s *Service) CheckWebSiteAuthorization(
	ctx context.Context, tenantID, humanActorID, agentActorID, siteDomain string,
) (WebSiteAuthorization, bool, error) {
	normalized, err := NormalizeSiteDomain(siteDomain)
	if err != nil {
		return WebSiteAuthorization{}, false, ErrInvalid
	}
	var grant WebSiteAuthorization
	var expiresAt pgtype.Timestamptz
	err = s.pool.QueryRow(ctx, `SELECT id, tenant_id, human_actor_id, agent_actor_id, site_domain, scope, expires_at, created_at
	FROM web_site_authorizations
	WHERE tenant_id=$1 AND human_actor_id=$2 AND agent_actor_id=$3
	  AND lower(site_domain)=lower($4) AND status='active'
	  AND (expires_at IS NULL OR expires_at > clock_timestamp())
	LIMIT 1`, tenantID, humanActorID, agentActorID, normalized).Scan(
		&grant.ID, &grant.TenantID, &grant.HumanActorID, &grant.AgentActorID,
		&grant.SiteDomain, &grant.Scope, &expiresAt, &grant.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return WebSiteAuthorization{}, false, nil
	}
	if err != nil {
		return WebSiteAuthorization{}, false, err
	}
	grant.CreatedAt = grant.CreatedAt.UTC()
	if expiresAt.Valid {
		t := expiresAt.Time.UTC()
		grant.ExpiresAt = &t
	}
	return grant, true, nil
}

// ListWebSiteAuthorizationsByAccount returns every active, unexpired signed-in
// site grant owned by the signed-in Human account across its tenants.
func (s *Service) ListWebSiteAuthorizationsByAccount(ctx context.Context, accountID string) ([]WebSiteAuthorization, error) {
	rows, err := s.pool.Query(ctx, `SELECT g.id, g.tenant_id, g.human_actor_id, g.agent_actor_id,
		coalesce(agent.display_name, ''), g.site_domain, g.scope, g.expires_at, g.created_at
	FROM web_site_authorizations g
	JOIN actors human ON human.id=g.human_actor_id AND human.tenant_id=g.tenant_id AND human.kind='human'
	LEFT JOIN actors agent ON agent.id=g.agent_actor_id AND agent.tenant_id=g.tenant_id
	WHERE human.account_id=$1 AND g.status='active'
	  AND (g.expires_at IS NULL OR g.expires_at > clock_timestamp())
	ORDER BY g.created_at DESC, g.id ASC`, accountID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []WebSiteAuthorization{}
	for rows.Next() {
		var grant WebSiteAuthorization
		var expiresAt pgtype.Timestamptz
		if err := rows.Scan(&grant.ID, &grant.TenantID, &grant.HumanActorID, &grant.AgentActorID,
			&grant.AgentDisplayName, &grant.SiteDomain, &grant.Scope, &expiresAt, &grant.CreatedAt); err != nil {
			return nil, err
		}
		grant.CreatedAt = grant.CreatedAt.UTC()
		if expiresAt.Valid {
			t := expiresAt.Time.UTC()
			grant.ExpiresAt = &t
		}
		items = append(items, grant)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return items, nil
}

// RevokeWebSiteAuthorizationByAccount revokes one active signed-in site grant
// owned by the signed-in Human account.
func (s *Service) RevokeWebSiteAuthorizationByAccount(ctx context.Context, accountID, grantID string) error {
	tag, err := s.pool.Exec(ctx, `UPDATE web_site_authorizations g
	SET status='revoked', revoked_at=clock_timestamp(), updated_at=clock_timestamp()
	FROM actors human
	WHERE g.id=$1 AND g.status='active'
	  AND human.id=g.human_actor_id AND human.tenant_id=g.tenant_id
	  AND human.kind='human' AND human.account_id=$2`, grantID, accountID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// RecordWebSiteAccessReceipt records a non-waking Room receipt for one or more
// signed-in local browser reads on siteDomain during runKey. Repeated calls for
// the same (room, agent, run, site) increment page_count and update the
// existing room_notice row so a Run produces one clean receipt per site.
func (s *Service) RecordWebSiteAccessReceipt(
	ctx context.Context, tenantID, roomID, agentActorID, runKey, siteDomain string, increment int,
) (WebSiteAccessReceiptResult, error) {
	normalized, err := NormalizeSiteDomain(siteDomain)
	if err != nil {
		return WebSiteAccessReceiptResult{}, ErrInvalid
	}
	if increment < 1 || increment > 20 || strings.TrimSpace(roomID) == "" || strings.TrimSpace(agentActorID) == "" {
		return WebSiteAccessReceiptResult{}, ErrInvalid
	}
	runKey = strings.TrimSpace(runKey)
	if runKey == "" || utf8.RuneCountInString(runKey) > 128 {
		runKey = "adhoc:" + idgen.New("receipt")
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return WebSiteAccessReceiptResult{}, err
	}
	defer tx.Rollback(ctx)

	queries := store.New(tx)
	if err := queries.AcquireAdvisoryTransactionLock(ctx, "web-site-receipt|"+roomID+"|"+agentActorID+"|"+runKey+"|"+normalized); err != nil {
		return WebSiteAccessReceiptResult{}, err
	}
	author, err := queries.GetActor(ctx, store.GetActorParams{ID: agentActorID, TenantID: tenantID})
	if errors.Is(err, pgx.ErrNoRows) {
		return WebSiteAccessReceiptResult{}, ErrForbidden
	}
	if err != nil {
		return WebSiteAccessReceiptResult{}, err
	}

	var existingMessageID string
	var existingCount int
	err = tx.QueryRow(ctx, `SELECT message_id, page_count FROM web_site_access_receipts
	WHERE tenant_id=$1 AND room_id=$2 AND agent_actor_id=$3 AND run_key=$4 AND lower(site_domain)=lower($5)
	FOR UPDATE`, tenantID, roomID, agentActorID, runKey, normalized).Scan(&existingMessageID, &existingCount)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return WebSiteAccessReceiptResult{}, err
	}

	if errors.Is(err, pgx.ErrNoRows) {
		notice := messagecreation.WebSiteAccess(normalized, increment)
		created, err := messagecreation.CreateNotice(ctx, queries, tenantID, roomID, author, notice)
		if err != nil {
			return WebSiteAccessReceiptResult{}, err
		}
		if created.Message.ID == "" {
			return WebSiteAccessReceiptResult{SiteDomain: normalized, PageCount: increment}, tx.Commit(ctx)
		}
		if _, err := tx.Exec(ctx, `INSERT INTO web_site_access_receipts(
			id, tenant_id, room_id, agent_actor_id, run_key, site_domain, page_count, message_id
		) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
			idgen.New("web_receipt"), tenantID, roomID, agentActorID, runKey, normalized, increment, created.Message.ID); err != nil {
			return WebSiteAccessReceiptResult{}, err
		}
		if err := tx.Commit(ctx); err != nil {
			return WebSiteAccessReceiptResult{}, err
		}
		return WebSiteAccessReceiptResult{MessageID: created.Message.ID, SiteDomain: normalized, PageCount: increment}, nil
	}

	newCount := existingCount + increment
	notice := messagecreation.WebSiteAccess(normalized, newCount)
	encodedNotice, err := json.Marshal(notice)
	if err != nil {
		return WebSiteAccessReceiptResult{}, err
	}
	text := notice.Text(author)
	noticeSegments := []messagecreation.Segment{{Type: "text", Content: text}}
	segments, err := json.Marshal(noticeSegments)
	if err != nil {
		return WebSiteAccessReceiptResult{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE web_site_access_receipts
	SET page_count=$1, updated_at=clock_timestamp()
	WHERE tenant_id=$2 AND room_id=$3 AND agent_actor_id=$4 AND run_key=$5 AND lower(site_domain)=lower($6)`,
		newCount, tenantID, roomID, agentActorID, runKey, normalized); err != nil {
		return WebSiteAccessReceiptResult{}, err
	}
	if _, err := tx.Exec(ctx, `UPDATE messages
	SET body=$1, segments=$2::jsonb, notice=$3::jsonb
	WHERE id=$4 AND tenant_id=$5 AND room_id=$6 AND message_kind='room_notice'`,
		text, segments, encodedNotice, existingMessageID, tenantID, roomID); err != nil {
		return WebSiteAccessReceiptResult{}, err
	}
	if _, err := roomevent.Append(ctx, queries, roomevent.Input{
		TenantID:   tenantID,
		RoomID:     roomID,
		EventType:  "message.notice.updated",
		ActorID:    agentActorID,
		ResourceID: existingMessageID,
		Payload: map[string]any{
			"kind":        "message.notice.updated",
			"message_id":  existingMessageID,
			"raw_message": text,
			"segments":    noticeSegments,
			"notice":      notice,
		},
	}); err != nil {
		return WebSiteAccessReceiptResult{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return WebSiteAccessReceiptResult{}, err
	}
	return WebSiteAccessReceiptResult{MessageID: existingMessageID, SiteDomain: normalized, PageCount: newCount}, nil
}
