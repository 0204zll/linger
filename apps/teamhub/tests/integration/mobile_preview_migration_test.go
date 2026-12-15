//go:build integration_migration_history

package integration_test

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"testing"

	"github.com/pressly/goose/v3"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/platform/migrations"
)

// Databases that recorded the mobile migrations under other versions upgrade
// cleanly: the mobile preview desktop build put them at 00894 to 00896, and
// earlier builds of the mobile branch at 00895 to 00899, 00897 to 00901,
// 00898 to 00902, 00899 to 00903 or 00901 to 00905.
// Goose then skips the main-line migrations that took those numbers, so the
// repair must do what they do, and the renumbered mobile migrations must run
// again harmlessly.
func TestMobileMigrationsUpgradeEarlierVersionHistories(t *testing.T) {
	for _, history := range []struct {
		name string
		// The last main-line version the build ran before its own migrations.
		base int64
		// Its mobile migrations, by current file version, in the order and
		// under the versions it recorded them.
		recorded map[int64]int64
	}{
		{"preview build", 893, map[int64]int64{894: 903, 895: 904, 896: 905}},
		{"earlier branch", 894, map[int64]int64{895: 903, 896: 904, 897: 905, 898: 907, 899: 906}},
		{"branch before templates were dropped", 896, map[int64]int64{897: 903, 898: 904, 899: 905, 900: 907, 901: 906}},
		{"branch before voice settings", 897, map[int64]int64{898: 903, 899: 904, 900: 905, 901: 906, 902: 907}},
		{"branch before app grants", 898, map[int64]int64{899: 903, 900: 904, 901: 905, 902: 906, 903: 907}},
		{"branch before run status visibility", 900, map[int64]int64{901: 903, 902: 904, 903: 905, 904: 906, 905: 907}},
	} {
		t.Run(history.name, func(t *testing.T) {
			ctx := context.Background()
			databaseURL := newEmptyDatabase(t, "mobile_history")
			db := openMigrationTestDatabase(t, databaseURL)
			directory := teamHubMigrationDirectory(t)
			provider, err := goose.NewProvider(goose.DialectPostgres, db, os.DirFS(directory))
			if err != nil {
				t.Fatal(err)
			}
			if _, err := provider.UpTo(ctx, history.base); err != nil {
				t.Fatal(err)
			}
			for version := history.base + 1; version <= history.base+int64(len(history.recorded)); version++ {
				source := history.recorded[version]
				up := upSection(t, directory, source)
				if source == mobileRepairVersion {
					up = repairAsRecorded(up, history.base)
				}
				if _, err := db.ExecContext(ctx, up); err != nil {
					t.Fatalf("apply %d as %d: %v", source, version, err)
				}
				if _, err := db.ExecContext(ctx,
					`INSERT INTO goose_db_version (version_id, is_applied) VALUES ($1, true)`, version); err != nil {
					t.Fatal(err)
				}
			}

			if _, err := db.ExecContext(ctx,
				`INSERT INTO mobile_relay_nodes (id, url, label, kind, enabled, position) VALUES
				 ('relay_legacy_domain', 'wss://legacy-phone-relay.example.com', 'Legacy Domain', 'custom', true, 10),
				 ('relay_legacy_lan', 'ws://192.168.1.44:7787', 'Legacy LAN', 'custom', true, 11)
				 ON CONFLICT (id) DO NOTHING`); err != nil {
				t.Fatalf("seed pre-00908 custom relay nodes: %v", err)
			}

			if _, err := db.ExecContext(ctx, `
				INSERT INTO accounts(id, password_hash, email) VALUES ('owner', 'unused', 'owner@example.com');
				INSERT INTO auth_sessions(id, account_id, token_hash, expires_at)
				VALUES ('device', 'owner', sha256('session'), now()+interval '1 day');
				INSERT INTO paired_phones(id, account_id, public_key, name, platform, confirmation_code, approved_at, session_id)
				VALUES ('phone', 'owner', sha256('key'), 'Phone', 'ios', '123456', now(), 'device')`); err != nil {
				t.Fatal(err)
			}
			if err := migrations.UpFrom(ctx, databaseURL, directory); err != nil {
				t.Fatal(err)
			}
			var approved bool
			if err := db.QueryRowContext(ctx, `UPDATE paired_phones SET session_id=NULL
				WHERE id='phone' AND session_id='device' RETURNING approved_at IS NOT NULL`).Scan(&approved); err != nil || !approved {
				t.Fatalf("detach upgraded phone Session: approved=%v err=%v", approved, err)
			}
			var domainPublicOnly, lanPublicOnly bool
			if err := db.QueryRowContext(ctx, `SELECT public_only FROM mobile_relay_nodes WHERE id = 'relay_legacy_domain'`).Scan(&domainPublicOnly); err != nil || !domainPublicOnly {
				t.Errorf("legacy domain relay public_only = %v, err = %v; want true", domainPublicOnly, err)
			}
			if err := db.QueryRowContext(ctx, `SELECT public_only FROM mobile_relay_nodes WHERE id = 'relay_legacy_lan'`).Scan(&lanPublicOnly); err != nil || lanPublicOnly {
				t.Errorf("legacy LAN relay public_only = %v, err = %v; want false", lanPublicOnly, err)
			}
			for _, check := range []string{
				`SELECT count(*) FROM runtime_local_computers`,
				`SELECT count(*) FROM messages WHERE continues`,
				`SELECT count(*) FROM room_handoff_reports`,
				`SELECT count(*) FROM paired_phones WHERE push_replies`,
				`SELECT count(*) FROM voice_sessions WHERE client = 'mobile'`,
				`SELECT count(*) FROM mobile_relay_nodes WHERE public_only`,
				`SELECT count(*) FROM voice_settings`,
				`SELECT count(*) FROM local_computer_speech_snapshots`,
				`SELECT count(*) FROM voice_sessions WHERE speech_config IS NOT NULL`,
				`SELECT count(*) FROM external_connection_agent_grants WHERE write_policy = 'auto'`,
				`SELECT count(*) FROM local_computer_app_grants`,
				`SELECT count(*) FROM agent_local_runs WHERE visibility_kind = 'starting' AND queue_ahead >= 0`,
				`SELECT agent_local_run_visibility_rank('foreground')`,
			} {
				var count int
				if err := db.QueryRowContext(ctx, check).Scan(&count); err != nil {
					t.Errorf("%s: %v", check, err)
				}
			}
			var templates bool
			if err := db.QueryRowContext(ctx,
				`SELECT to_regclass('agent_templates') IS NOT NULL`).Scan(&templates); err != nil || templates {
				t.Errorf("agent_templates left behind: %v %v", templates, err)
			}
		})
	}
}

// mobileRepairVersion is the migration that redoes the main-line migrations a
// database with an earlier mobile version history skipped.
const mobileRepairVersion = 907

var repairSection = regexp.MustCompile(`(?m)^-- (\d{5})_[a-z_]+\.$`)

// repairAsRecorded is the repair as a build whose last main-line migration
// was base ran it: without the sections for main-line migrations above base,
// which did not exist yet.
func repairAsRecorded(up string, base int64) string {
	for _, match := range repairSection.FindAllStringSubmatchIndex(up, -1) {
		section, err := strconv.ParseInt(up[match[2]:match[3]], 10, 64)
		if err == nil && section > base {
			return up[:match[0]]
		}
	}
	return up
}

// upSection is the SQL a migration file runs on the way up.
func upSection(t *testing.T, directory string, version int64) string {
	t.Helper()
	matches, err := filepath.Glob(filepath.Join(directory, fmt.Sprintf("%05d_*.sql", version)))
	if err != nil || len(matches) != 1 {
		t.Fatalf("migration %d: %v %v", version, matches, err)
	}
	body, err := os.ReadFile(matches[0])
	if err != nil {
		t.Fatal(err)
	}
	up, _, _ := strings.Cut(string(body), "-- +goose Down")
	return up
}
