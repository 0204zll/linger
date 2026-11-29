package localtools

import (
	"cmp"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

// domainRouteHumanlike marks a registrable domain that should bypass CDP
// browser tools and open directly in the zero-CDP humanlike-browse channel.
const domainRouteHumanlike = "humanlike_browse"

// domainRouteTTL bounds how long a remembered domain route stays active before
// expiring and allowing CDP browsing to be tried again.
const domainRouteTTL = 14 * 24 * time.Hour

// maxDomainRoutes caps persisted entries per owner so each domain-routes JSON
// file remains bounded well under 256 KiB and never silently resets on reload.
const maxDomainRoutes = 256

// domainRouteNow returns the current wall-clock time; replaced in tests.
var domainRouteNow = time.Now

type domainRouteRecord struct {
	Route     string    `json:"route"`
	Reason    string    `json:"reason,omitempty"`
	UpdatedAt time.Time `json:"updated_at"`
}

type domainRoutesFile struct {
	Routes map[string]domainRouteRecord `json:"routes"`
}

func isDomainRouteExpired(rec domainRouteRecord, now time.Time) bool {
	if rec.Route == "" || rec.UpdatedAt.IsZero() {
		return true
	}
	return now.Sub(rec.UpdatedAt) > domainRouteTTL
}

// isForceHumanlikeReason reports whether a remembered route originated from a
// bot-wall detection or an explicit post-bot-wall user-authorized upgrade.
func isForceHumanlikeReason(reason string) bool {
	return strings.HasPrefix(reason, "bot_wall:") || reason == "user_authorized"
}

// domainRouteShouldShortCircuit reports whether a remembered humanlike route
// should short-circuit browser_navigate before touching CDP. Only bot-wall
// detections and explicit post-bot-wall upgrades short-circuit; ordinary
// launch_app records remain hints so opening one subdomain never blocks
// unrelated subdomains on built-in CDP, skipped Chrome, or Linux Computers.
func domainRouteShouldShortCircuit(rec domainRouteRecord) bool {
	return rec.Route == domainRouteHumanlike && isForceHumanlikeReason(rec.Reason)
}

// domainRouteShouldShortCircuitForChannel scopes short-circuiting to the active
// browser channel. Connected user Chrome never auto-persists bot_wall:* routes
// and must not be blocked by an earlier local CDP bot_wall:* record; only an
// explicit post-bot-wall user_authorized upgrade short-circuits connected
// Chrome.
func domainRouteShouldShortCircuitForChannel(rec domainRouteRecord, userChrome bool) bool {
	if userChrome {
		return rec.Route == domainRouteHumanlike && rec.Reason == "user_authorized"
	}
	return domainRouteShouldShortCircuit(rec)
}

// isRecordableDomainRoute reports whether rawURL names a public web domain
// suitable for Domain Route Memory. Loopback hosts, .local domains, raw IP
// literals, and single-label hostnames are never persisted.
func isRecordableDomainRoute(rawURL string) bool {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !webAddress(parsed) {
		return false
	}
	host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
	if host == "" || host == "localhost" || strings.HasSuffix(host, ".localhost") || strings.HasSuffix(host, ".local") {
		return false
	}
	if net.ParseIP(host) != nil || !strings.Contains(host, ".") {
		return false
	}
	return siteOf(rawURL) != ""
}

func domainRoutesOwnerKey(tenantID, ownerActorID string) string {
	if tenantID == "" && ownerActorID == "" {
		return "default"
	}
	sum := sha256.Sum256([]byte(tenantID + "\x00" + ownerActorID))
	return hex.EncodeToString(sum[:])
}

func (m *Manager) domainRoutesPath(tenantID, ownerActorID string) string {
	if tenantID == "" && ownerActorID == "" {
		return filepath.Join(m.options.StateDirectory, "computer-tools", "domain-routes.json")
	}
	return filepath.Join(m.options.StateDirectory, "computer-tools", "domain-routes-"+domainRoutesOwnerKey(tenantID, ownerActorID)+".json")
}

// loadDomainRoutesLocked reads persisted route memory once per owner, skipping
// expired or non-recordable entries. Callers hold m.routeMu.
func (m *Manager) loadDomainRoutesLocked(tenantID, ownerActorID string) map[string]domainRouteRecord {
	if m.domainRoutes == nil {
		m.domainRoutes = map[string]map[string]domainRouteRecord{}
	}
	ownerKey := domainRoutesOwnerKey(tenantID, ownerActorID)
	if existing, loaded := m.domainRoutes[ownerKey]; loaded {
		return existing
	}
	routes := map[string]domainRouteRecord{}
	m.domainRoutes[ownerKey] = routes
	if m.options.StateDirectory == "" {
		return routes
	}
	data, err := privatefs.ReadFile(m.domainRoutesPath(tenantID, ownerActorID), 256*1024)
	if err != nil {
		return routes
	}
	var stored domainRoutesFile
	if json.Unmarshal(data, &stored) != nil || stored.Routes == nil {
		return routes
	}
	now := domainRouteNow().UTC()
	for site, rec := range stored.Routes {
		if !isDomainRouteExpired(rec, now) && isRecordableDomainRoute("https://"+site+"/") {
			routes[site] = rec
		}
	}
	trimDomainRoutes(routes)
	return routes
}

func trimDomainRoutes(routes map[string]domainRouteRecord) {
	if len(routes) <= maxDomainRoutes {
		return
	}
	type entry struct {
		site      string
		updatedAt time.Time
	}
	entries := make([]entry, 0, len(routes))
	for site, rec := range routes {
		entries = append(entries, entry{site: site, updatedAt: rec.UpdatedAt})
	}
	slices.SortFunc(entries, func(a, b entry) int {
		if c := a.updatedAt.Compare(b.updatedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.site, b.site)
	})
	for _, item := range entries[:len(routes)-maxDomainRoutes] {
		delete(routes, item.site)
	}
}

func (m *Manager) domainRouteRecordFor(tenantID, ownerActorID, rawURL string) (domainRouteRecord, bool) {
	if !isRecordableDomainRoute(rawURL) {
		return domainRouteRecord{}, false
	}
	site := siteOf(rawURL)
	if site == "" {
		return domainRouteRecord{}, false
	}
	m.routeMu.Lock()
	defer m.routeMu.Unlock()
	routes := m.loadDomainRoutesLocked(tenantID, ownerActorID)
	rec, ok := routes[site]
	if !ok || isDomainRouteExpired(rec, domainRouteNow().UTC()) {
		delete(routes, site)
		return domainRouteRecord{}, false
	}
	return rec, true
}

// DomainRoute returns the remembered channel for rawURL's registrable domain
// scoped to (tenantID, ownerActorID), or "" when none is recorded or expired.
func (m *Manager) DomainRoute(tenantID, ownerActorID, rawURL string) string {
	rec, ok := m.domainRouteRecordFor(tenantID, ownerActorID, rawURL)
	if !ok {
		return ""
	}
	return rec.Route
}

// RecordDomainRoute persists a route preference for rawURL's registrable
// domain scoped to (tenantID, ownerActorID) so future navigations choose the
// right channel immediately without cross-tenant leakage.
func (m *Manager) RecordDomainRoute(tenantID, ownerActorID, rawURL, route, reason string) error {
	if route == "" || !isRecordableDomainRoute(rawURL) {
		return nil
	}
	site := siteOf(rawURL)
	if site == "" {
		return nil
	}
	m.routeMu.Lock()
	defer m.routeMu.Unlock()
	routes := m.loadDomainRoutesLocked(tenantID, ownerActorID)
	now := domainRouteNow().UTC()
	for existing, rec := range routes {
		if isDomainRouteExpired(rec, now) {
			delete(routes, existing)
		}
	}
	if prev, ok := routes[site]; ok && prev.Route == route && isForceHumanlikeReason(prev.Reason) && !isForceHumanlikeReason(reason) {
		reason = prev.Reason
	}
	routes[site] = domainRouteRecord{
		Route:     route,
		Reason:    reason,
		UpdatedAt: now,
	}
	trimDomainRoutes(routes)
	if m.options.StateDirectory == "" {
		return nil
	}
	data, err := json.Marshal(domainRoutesFile{Routes: routes})
	if err != nil {
		return err
	}
	return privatefs.WriteFile(m.domainRoutesPath(tenantID, ownerActorID), data, false)
}

func (op *operation) recordBotWallSite(rawURL string) {
	if op == nil {
		return
	}
	site := siteOf(rawURL)
	if site == "" {
		return
	}
	op.mu.Lock()
	if op.botWallSites == nil {
		op.botWallSites = map[string]bool{}
	}
	op.botWallSites[site] = true
	op.mu.Unlock()
}

func (op *operation) hasBotWallSite(site string) bool {
	if op == nil || site == "" {
		return false
	}
	op.mu.Lock()
	defer op.mu.Unlock()
	return op.botWallSites[site]
}

func (op *operation) recordLaunchDomainRoute(rawURL string) {
	if op == nil || op.manager == nil {
		return
	}
	reason := "launch_app"
	if site := siteOf(rawURL); site != "" && op.hasBotWallSite(site) {
		reason = "user_authorized"
	}
	_ = op.manager.RecordDomainRoute(op.spec.TenantID, op.spec.OwnerActorID, rawURL, domainRouteHumanlike, reason)
}

func homeURLFor(rawURL string) string {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || !webAddress(parsed) {
		return strings.TrimSpace(rawURL)
	}
	return strings.ToLower(parsed.Scheme) + "://" + strings.ToLower(parsed.Host) + "/"
}
