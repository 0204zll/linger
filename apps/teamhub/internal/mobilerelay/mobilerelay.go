// Package mobilerelay owns the list of Relay nodes this computer keeps a link
// to. Every enabled node gets its own link, so a paired phone reaches the
// computer through whichever node is fastest where the phone is. The official
// nodes ship with Linger and can be turned off but not removed; the Human adds
// custom ones. A node only forwards end-to-end encrypted bytes, so adding one
// never exposes content.
package mobilerelay

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	idgen "github.com/simplexai-labs/linger/apps/teamhub/internal/ids"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// Kinds of node.
const (
	KindOfficial = "official"
	KindCustom   = "custom"
)

// Official is one Relay node Linger runs.
type Official struct {
	ID, URL, Label string
}

// Officials are the nodes every computer links to unless the Human turns
// them off: one abroad and one in mainland China, where the overseas path is
// slow. The mainland node serves plain ws on an IP address, which needs no
// domain filing; the Noise session through it stays end-to-end encrypted.
var Officials = []Official{
	{ID: "relay_official_global", URL: "wss://relay.heylinger.com", Label: "Linger Global"},
	{ID: "relay_official_mainland", URL: "ws://120.26.232.218:7787", Label: "Linger Mainland China"},
}

const maxLabelLength = 60

// Errors the API maps to codes.
var (
	ErrInvalidURL = errors.New("relay URL must be a ws or wss origin")
	ErrExists     = errors.New("relay node is already listed")
	ErrNotFound   = errors.New("relay node not found")
	ErrOfficial   = errors.New("official relay nodes cannot be removed")
	ErrTooMany    = errors.New("too many custom relay nodes")
	ErrPrivate    = errors.New("relay node is on a private network")
)

// MaxCustom bounds the custom nodes: the computer keeps a link open to each,
// and a phone ranks every one.
const MaxCustom = 8

// relayNodesLockKey serializes custom Relay node mutations in PostgreSQL so
// concurrent creates cannot bypass MaxCustom.
const relayNodesLockKey int64 = 0x6d6f6272656c6179

// Node is one listed Relay node.
type Node struct {
	ID, URL, Label, Kind string
	Enabled              bool
	// PublicOnly is true for custom nodes added from a phone; the Gateway
	// enforces public-only addresses on every dial so DNS rebinding cannot
	// redirect the computer to a private network.
	PublicOnly bool
}

// Service stores the node list.
type Service struct {
	pool    *pgxpool.Pool
	queries *store.Queries
}

// New builds the Service.
func New(pool *pgxpool.Pool) *Service {
	return &Service{pool: pool, queries: store.New(pool)}
}

// NormalizeURL returns the canonical origin of a node URL: ws or wss, a host,
// and nothing after it, so the Gateway's fixed Relay paths are all it dials.
func NormalizeURL(raw string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || (parsed.Scheme != "ws" && parsed.Scheme != "wss") || parsed.Hostname() == "" ||
		parsed.User != nil || strings.Trim(parsed.Path, "/") != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", ErrInvalidURL
	}
	return parsed.Scheme + "://" + strings.ToLower(parsed.Host), nil
}

// sharedAddressSpace is RFC 6598's 100.64.0.0/10, which carrier NAT and
// Tailscale use for private networks that net.IP.IsPrivate does not cover.
var sharedAddressSpace = &net.IPNet{IP: net.IPv4(100, 64, 0, 0).To4(), Mask: net.CIDRMask(10, 32)}

// CheckPublic refuses a node URL whose host is, or resolves to, a loopback,
// private, link-local or unspecified address. Only the computer itself may
// add such a node; a phone may not point the computer into its network.
func CheckPublic(ctx context.Context, rawURL string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return ErrInvalidURL
	}
	host := parsed.Hostname()
	addresses := []net.IP{net.ParseIP(host)}
	if addresses[0] == nil {
		resolved, err := net.DefaultResolver.LookupIPAddr(ctx, host)
		if err != nil || len(resolved) == 0 {
			return ErrInvalidURL
		}
		addresses = addresses[:0]
		for _, address := range resolved {
			addresses = append(addresses, address.IP)
		}
	}
	for _, ip := range addresses {
		if ip.IsLoopback() || ip.IsPrivate() || sharedAddressSpace.Contains(ip) || ip.IsLinkLocalUnicast() ||
			ip.IsUnspecified() || ip.IsMulticast() || ip.IsLinkLocalMulticast() {
			return ErrPrivate
		}
	}
	return nil
}

// Prepare adds the official nodes and the node the environment names, once
// each. A custom node with an official node's URL gives way to it and hands
// on whether the Human had turned it off. The official nodes are committed
// before the environment's node is read, so a bad environment URL cannot
// undo them.
func (s *Service) Prepare(ctx context.Context, environmentURL string) error {
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, relayNodesLockKey); err != nil {
			return err
		}
		queries := s.queries.WithTx(tx)
		rows, err := queries.ListMobileRelayNodes(ctx)
		if err != nil {
			return err
		}
		for index, official := range Officials {
			turnedOff := false
			for _, row := range rows {
				if row.Url == official.URL && row.Kind != KindOfficial && !row.Enabled {
					turnedOff = true
				}
			}
			if err := queries.DeleteCustomMobileRelayNodeByURL(ctx, official.URL); err != nil {
				return err
			}
			if err := queries.EnsureOfficialMobileRelayNode(ctx, store.EnsureOfficialMobileRelayNodeParams{
				ID: official.ID, Url: official.URL, Label: official.Label, Position: int32(index + 1),
			}); err != nil {
				return err
			}
			if turnedOff {
				if _, err := queries.SetMobileRelayNodeEnabled(ctx, store.SetMobileRelayNodeEnabledParams{ID: official.ID}); err != nil {
					return err
				}
			}
		}
		return nil
	})
	if err != nil || environmentURL == "" {
		return err
	}
	normalized, err := NormalizeURL(environmentURL)
	if err != nil {
		return fmt.Errorf("TEAMHUB_MOBILE_RELAY_URL: %w", err)
	}
	_, err = s.queries.CreateMobileRelayNode(ctx, store.CreateMobileRelayNodeParams{
		ID: idgen.New("relay"), Url: normalized, Label: labelFor("", normalized),
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	return err
}

// List returns every node, official ones first.
func (s *Service) List(ctx context.Context) ([]Node, error) {
	rows, err := s.queries.ListMobileRelayNodes(ctx)
	if err != nil {
		return nil, err
	}
	nodes := make([]Node, 0, len(rows))
	for _, row := range rows {
		nodes = append(nodes, fromRow(row))
	}
	return nodes, nil
}

// Create adds an enabled custom node. Serialized with a transaction-scoped
// advisory lock so concurrent requests cannot exceed MaxCustom.
func (s *Service) Create(ctx context.Context, rawURL, label string, publicOnly bool) (Node, error) {
	normalized, err := NormalizeURL(rawURL)
	if err != nil {
		return Node{}, err
	}
	var created store.MobileRelayNode
	err = pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, relayNodesLockKey); err != nil {
			return err
		}
		queries := s.queries.WithTx(tx)
		rows, err := queries.ListMobileRelayNodes(ctx)
		if err != nil {
			return err
		}
		custom := 0
		for _, row := range rows {
			if row.Url == normalized {
				return ErrExists
			}
			if row.Kind != KindOfficial {
				custom++
			}
		}
		if custom >= MaxCustom {
			return ErrTooMany
		}
		row, err := queries.CreateMobileRelayNode(ctx, store.CreateMobileRelayNodeParams{
			ID: idgen.New("relay"), Url: normalized, Label: labelFor(label, normalized), PublicOnly: publicOnly,
		})
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrExists
		}
		if err != nil {
			return err
		}
		created = row
		return nil
	})
	if err != nil {
		return Node{}, err
	}
	return fromRow(created), nil
}

// Enabled reports whether outbound Relay links are enabled deployment-wide.
func (s *Service) Enabled(ctx context.Context) (bool, error) {
	return s.queries.GetMobileRelaysEnabled(ctx)
}

// SetAllEnabled pauses or resumes outbound Relay links deployment-wide without
// mutating individual node rows; if every listed node was previously disabled
// when turning Relay on, official nodes (or all listed nodes if none are
// official) are re-enabled so turning Relay on leaves an active route.
func (s *Service) SetAllEnabled(ctx context.Context, enabled bool) (bool, error) {
	var updated bool
	err := pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock($1)`, relayNodesLockKey); err != nil {
			return err
		}
		queries := s.queries.WithTx(tx)
		var err error
		updated, err = queries.SetMobileRelaysEnabled(ctx, enabled)
		if err != nil || !enabled {
			return err
		}
		rows, err := queries.ListMobileRelayNodes(ctx)
		if err != nil || len(rows) == 0 {
			return err
		}
		for _, row := range rows {
			if row.Enabled {
				return nil
			}
		}
		hasOfficial := false
		for _, row := range rows {
			if row.Kind == KindOfficial {
				hasOfficial = true
				break
			}
		}
		for _, row := range rows {
			if hasOfficial && row.Kind != KindOfficial {
				continue
			}
			if _, err := queries.SetMobileRelayNodeEnabled(ctx, store.SetMobileRelayNodeEnabledParams{
				ID:      row.ID,
				Enabled: true,
			}); err != nil {
				return err
			}
		}
		return nil
	})
	return updated, err
}

// SetEnabled turns a node on or off.
func (s *Service) SetEnabled(ctx context.Context, id string, enabled bool) (Node, error) {
	row, err := s.queries.SetMobileRelayNodeEnabled(ctx, store.SetMobileRelayNodeEnabledParams{ID: id, Enabled: enabled})
	if errors.Is(err, pgx.ErrNoRows) {
		return Node{}, ErrNotFound
	}
	if err != nil {
		return Node{}, err
	}
	return fromRow(row), nil
}

// Remove deletes a custom node; a missing one is already gone.
func (s *Service) Remove(ctx context.Context, id string) error {
	deleted, err := s.queries.DeleteCustomMobileRelayNode(ctx, id)
	if err != nil || deleted > 0 {
		return err
	}
	kind, err := s.queries.GetMobileRelayNodeKind(ctx, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if kind == KindOfficial {
		return ErrOfficial
	}
	return nil
}

func fromRow(row store.MobileRelayNode) Node {
	return Node{ID: row.ID, URL: row.Url, Label: row.Label, Kind: row.Kind, Enabled: row.Enabled, PublicOnly: row.PublicOnly}
}

// labelFor is the Human's label, or the node's host when they gave none.
func labelFor(label, normalized string) string {
	label = strings.TrimSpace(label)
	if label == "" {
		label = strings.SplitN(normalized, "://", 2)[1]
	}
	if utf8.RuneCountInString(label) > maxLabelLength {
		label = string([]rune(label)[:maxLabelLength])
	}
	return label
}
