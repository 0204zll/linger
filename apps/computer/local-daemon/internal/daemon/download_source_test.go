package daemon

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
)

type downloadSourceStream struct {
	mu     sync.Mutex
	events []protocol.Event
}

func (s *downloadSourceStream) Receive(context.Context) (protocol.Command, error) {
	return protocol.Command{}, context.Canceled
}

func (s *downloadSourceStream) Send(_ context.Context, event protocol.Event) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.events = append(s.events, event)
	return nil
}

func (s *downloadSourceStream) Close() error { return nil }

func (s *downloadSourceStream) len() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return len(s.events)
}

func downloadSourceCommand(t *testing.T, action, preference string, expires time.Time) protocol.Command {
	t.Helper()
	payload, err := json.Marshal(wire.CapabilityDownloadSource{
		ProtocolVersion: protocol.Version,
		CommandID:       "cmd-" + action,
		RunnerID:        "comp-1",
		TenantID:        "tenant-1",
		OwnerActorID:    "owner-1",
		ConnectionEpoch: 1,
		ExpiresAt:       expires.UTC().Format(time.RFC3339Nano),
		Type:            wire.TypeExecute,
		Kind:            wire.KindDownloadSource,
		Action:          action,
		Preference:      preference,
	})
	if err != nil {
		t.Fatal(err)
	}
	return protocol.Command{
		Type:            protocol.CommandCapabilityDownloadSource,
		CommandID:       "cmd-" + action,
		RunnerID:        "comp-1",
		ConnectionEpoch: 1,
		Payload:         payload,
	}
}

func TestDownloadSourceCommandIgnoresAnExpiredRequest(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	regionPath := localmodels.InstallerRegionFile(stateDir)
	legacyPath := localmodels.LegacyRuntimeRegionFile(stateDir)
	daemon := &Daemon{downloadSourceFile: regionPath, legacyDownloadSourceFile: legacyPath}
	stream := &downloadSourceStream{}
	err := daemon.handleDownloadSourceCommand(context.Background(), stream, downloadSourceCommand(t, "set", "cn", time.Now().Add(-time.Second)))
	if err != nil {
		t.Fatal(err)
	}
	if stream.len() != 0 {
		t.Fatalf("expired command sent %d events", stream.len())
	}
	if _, statErr := os.Stat(regionPath); !os.IsNotExist(statErr) {
		t.Fatalf("expired set wrote region.json: %v", statErr)
	}
}

func TestDownloadSourceMutationsDoNotOverlap(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "runtime", "localmodels", "state")
	regionPath := localmodels.InstallerRegionFile(stateDir)
	legacyPath := localmodels.LegacyRuntimeRegionFile(stateDir)
	daemon := &Daemon{downloadSourceFile: regionPath, legacyDownloadSourceFile: legacyPath}
	stream := &downloadSourceStream{}
	expires := time.Now().Add(time.Minute)
	var group sync.WaitGroup
	for i := 0; i < 16; i++ {
		group.Add(2)
		go func() {
			defer group.Done()
			if err := daemon.handleDownloadSourceCommand(context.Background(), stream, downloadSourceCommand(t, "set", "cn", expires)); err != nil {
				t.Errorf("set: %v", err)
			}
		}()
		go func() {
			defer group.Done()
			if err := daemon.handleDownloadSourceCommand(context.Background(), stream, downloadSourceCommand(t, "redetect", "", expires)); err != nil {
				t.Errorf("redetect: %v", err)
			}
		}()
	}
	group.Wait()
	raw, err := os.ReadFile(regionPath)
	if os.IsNotExist(err) {
		return
	}
	if err != nil {
		t.Fatal(err)
	}
	var record map[string]any
	if err := json.Unmarshal(raw, &record); err != nil {
		t.Fatalf("region.json is not one record: %s", raw)
	}
	if record["method"] != "user" || record["region"] != "cn" {
		t.Fatalf("region.json = %s", raw)
	}
}
