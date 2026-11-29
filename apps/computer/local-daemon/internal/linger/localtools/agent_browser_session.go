package localtools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/mcpproxy"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// agentBrowserIdle is how long an idle Playwright MCP + CDP proxy pair for an
// Agent's dedicated browser outlives the Operation that used it. Reusing the
// warm child avoids Node + @playwright/mcp cold starts on subsequent tasks of
// the same Agent and workspace.
var agentBrowserIdle = 10 * time.Minute

type agentBrowserSession struct {
	key        string
	agentID    string
	browser    *nativeBrowser
	proxy      *nativeCDPProxy
	client     *mcpClient
	directory  string
	socketsDir string
	output     string
	inUse      bool
	idle       *time.Timer
	idleGen    uint64
}

func agentBrowserKey(agentID, workingDir string, nb *nativeBrowser) string {
	sum := sha256.Sum256([]byte(fmt.Sprintf("%s\x00%s\x00%p", agentID, workingDir, nb)))
	return hex.EncodeToString(sum[:16])
}

// checkoutAgentBrowser returns a Playwright MCP + CDP proxy session for this
// Operation's Agent Chrome, reusing a healthy idle one when available.
func (m *Manager) checkoutAgentBrowser(ctx context.Context, op *operation, nb *nativeBrowser) (*agentBrowserSession, bool, error) {
	key := agentBrowserKey(op.spec.AgentID, op.spec.WorkingDirectory, nb)
	m.mu.Lock()
	if m.agentBrowserSessions == nil {
		m.agentBrowserSessions = map[string]*agentBrowserSession{}
	}
	existing := m.agentBrowserSessions[key]
	if existing != nil && !existing.inUse && existing.browser == nb && !existing.client.closed() && !existing.proxy.isUnknown() {
		existing.inUse = true
		existing.idleGen++
		if existing.idle != nil {
			existing.idle.Stop()
			existing.idle = nil
		}
		m.mu.Unlock()
		return existing, true, nil
	}
	if existing != nil && !existing.inUse {
		existing.idleGen++
		delete(m.agentBrowserSessions, key)
	} else {
		existing = nil
	}
	m.mu.Unlock()
	if existing != nil {
		if existing.idle != nil {
			existing.idle.Stop()
		}
		m.closeStrayAgentBrowser(existing)
	}
	proxy, err := openNativeCDPProxy(nb.endpoint)
	if err != nil {
		return nil, false, err
	}
	proxy.resume()
	sessionsRoot := filepath.Join(m.options.StateDirectory, "computer-tools", "agent-browser-sessions")
	if err := privatefs.EnsureDir(sessionsRoot); err != nil {
		_ = proxy.close()
		return nil, false, err
	}
	directory, err := os.MkdirTemp(sessionsRoot, key+"-*")
	if err != nil {
		_ = proxy.close()
		return nil, false, err
	}
	socketsDir, err := playwrightSocketsDir()
	if err != nil {
		_ = proxy.close()
		_ = os.RemoveAll(directory)
		return nil, false, err
	}
	output := filepath.Join(op.spec.WorkingDirectory, ".linger", "browser-output", "agent-"+key)
	config := map[string]any{"browser": map[string]any{"cdpEndpoint": proxy.endpoint, "cdpTimeout": 30000}}
	client, err := m.startPlaywright(ctx, playwrightLaunch{
		config:     config,
		configPath: filepath.Join(directory, "browser-active.json"),
		socketsDir: socketsDir,
		output:     output,
		cwd:        op.spec.WorkingDirectory,
		run:        process.Run,
	})
	session := &agentBrowserSession{
		key:        key,
		agentID:    op.spec.AgentID,
		browser:    nb,
		proxy:      proxy,
		client:     client,
		directory:  directory,
		socketsDir: socketsDir,
		output:     output,
		inUse:      true,
	}
	if err != nil {
		if !errors.Is(err, mcpproxy.ErrCleanupUnconfirmed) {
			_ = proxy.close()
			_ = os.RemoveAll(socketsDir)
			_ = os.RemoveAll(directory)
		}
		if client != nil {
			return session, false, err
		}
		return nil, false, err
	}
	m.mu.Lock()
	if !m.closingAgentBrowser && m.agentBrowserSessions[key] == nil {
		m.agentBrowserSessions[key] = session
	}
	m.mu.Unlock()
	return session, false, nil
}

// releaseAgentBrowser returns a healthy session to the idle pool, or closes it
// immediately when unhealthy or unshared.
func (m *Manager) releaseAgentBrowser(session *agentBrowserSession, healthy bool) error {
	if session == nil {
		return nil
	}
	// Verify browser process has not exited before pooling.
	if healthy && session.browser != nil {
		select {
		case <-session.browser.done:
			healthy = false
		default:
		}
	}
	if healthy && (session.client == nil || session.client.closed() || session.proxy.isUnknown()) {
		healthy = false
	}
	m.mu.Lock()
	session.inUse = false
	shared := m.agentBrowserSessions[session.key] == session
	if healthy && shared && !m.closingAgentBrowser {
		session.idleGen++
		gen := session.idleGen
		session.idle = time.AfterFunc(agentBrowserIdle, func() { m.expireAgentBrowser(session, gen) })
		m.mu.Unlock()
		return nil
	}
	if shared {
		session.idleGen++
		if session.idle != nil {
			session.idle.Stop()
			session.idle = nil
		}
		delete(m.agentBrowserSessions, session.key)
	}
	m.mu.Unlock()
	return session.close()
}

func (m *Manager) expireAgentBrowser(session *agentBrowserSession, gen uint64) {
	m.mu.Lock()
	if session.inUse || session.idleGen != gen || m.agentBrowserSessions[session.key] != session {
		m.mu.Unlock()
		return
	}
	delete(m.agentBrowserSessions, session.key)
	m.mu.Unlock()
	m.closeStrayAgentBrowser(session)
}

func (m *Manager) closeStrayAgentBrowser(session *agentBrowserSession) {
	if session.close() != nil {
		m.mu.Lock()
		m.agentBrowserStray = append(m.agentBrowserStray, session)
		m.mu.Unlock()
	}
}

func (m *Manager) retryStrayAgentBrowser() error {
	m.mu.Lock()
	stray := m.agentBrowserStray
	m.agentBrowserStray = nil
	m.mu.Unlock()
	var errs []error
	for _, session := range stray {
		if err := session.close(); err != nil {
			errs = append(errs, err)
			m.mu.Lock()
			m.agentBrowserStray = append(m.agentBrowserStray, session)
			m.mu.Unlock()
		}
	}
	return errors.Join(errs...)
}

func (m *Manager) closeAgentBrowserSessions() error {
	m.mu.Lock()
	m.closingAgentBrowser = true
	sessions := make([]*agentBrowserSession, 0, len(m.agentBrowserSessions))
	for key, session := range m.agentBrowserSessions {
		if session.idle != nil {
			session.idle.Stop()
		}
		sessions = append(sessions, session)
		delete(m.agentBrowserSessions, key)
	}
	m.mu.Unlock()
	var errs []error
	for _, session := range sessions {
		errs = append(errs, session.close())
	}
	return errors.Join(append(errs, m.retryStrayAgentBrowser())...)
}

func (s *agentBrowserSession) close() error {
	clientErr := s.client.close()
	var proxyErr error
	if s.proxy != nil {
		if clientErr == nil {
			proxyErr = s.proxy.closeAndConfirmStopped()
		} else {
			proxyErr = s.proxy.close()
		}
	}
	err := errors.Join(clientErr, proxyErr)
	if err != nil {
		return err
	}
	_ = os.RemoveAll(s.socketsDir)
	_ = os.RemoveAll(s.directory)
	return nil
}
