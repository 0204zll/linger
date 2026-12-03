package localtools

import (
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func newFakePooledClient(t *testing.T) (*mcpClient, func()) {
	t.Helper()
	clientEnd, serverEnd := net.Pipe()
	c := &mcpClient{
		pending:   map[uint64]chan rpcReply{},
		stdin:     clientEnd,
		stdout:    clientEnd,
		writeSlot: make(chan struct{}, 1),
		done:      make(chan struct{}),
		exited:    make(chan struct{}),
		stop: func() {
			_ = serverEnd.Close()
			_ = clientEnd.Close()
		},
	}
	go func() {
		c.read()
		close(c.exited)
	}()
	t.Cleanup(func() {
		_ = serverEnd.Close()
		_ = clientEnd.Close()
		<-c.exited
	})
	return c, func() {
		_ = serverEnd.Close()
		_ = clientEnd.Close()
		<-c.exited
	}
}

func newAgentBrowserPoolFixture(t *testing.T) (*Manager, *operation, *nativeBrowser) {
	t.Helper()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	stateDir := t.TempDir()
	workDir := t.TempDir()
	cdpUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(cdpUpstream.Close)

	m := &Manager{
		options: Options{
			StateDirectory:  stateDir,
			NodePath:        executable,
			PlaywrightEntry: fixtureEntry(t),
		},
		env:        append(os.Environ(), "LINGER_LOCAL_TOOL_FIXTURE=image"),
		operations: map[*operation]bool{},
	}
	t.Cleanup(func() { _ = m.closeAgentBrowserSessions() })

	nb := &nativeBrowser{
		endpoint: cdpUpstream.URL,
		done:     make(chan struct{}),
	}
	op := &operation{
		manager: m,
		spec:    provider.OperationSpec{AgentID: "agent-1", WorkingDirectory: workDir},
	}
	return m, op, nb
}

func waitForPoolCondition(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	if cond() {
		return
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		select {
		case <-ticker.C:
			if cond() {
				return
			}
		case <-timer.C:
			t.Fatalf("timed out after %s waiting for %s", timeout, desc)
		}
	}
}

func TestAgentBrowserSessionPoolReuseStaleTimerAndConcurrency(t *testing.T) {
	origIdle := agentBrowserIdle
	agentBrowserIdle = time.Minute
	t.Cleanup(func() { agentBrowserIdle = origIdle })

	m, op, nb := newAgentBrowserPoolFixture(t)

	// 1. Initial checkout creates a fresh session; healthy release returns it to the pool.
	first, fromPool, err := m.checkoutAgentBrowser(t.Context(), op, nb)
	if err != nil {
		t.Fatalf("initial checkoutAgentBrowser: %v", err)
	}
	if fromPool || first == nil || !first.inUse {
		t.Fatalf("first checkout: fromPool=%v session=%+v", fromPool, first)
	}
	if err := m.releaseAgentBrowser(first, true); err != nil {
		t.Fatalf("releaseAgentBrowser(healthy): %v", err)
	}
	m.mu.Lock()
	staleGen := first.idleGen
	m.mu.Unlock()

	// 2. Re-checkout returns the exact same warm session with fromPool=true and bumps idleGen.
	reused, fromPool, err := m.checkoutAgentBrowser(t.Context(), op, nb)
	if err != nil {
		t.Fatalf("second checkoutAgentBrowser: %v", err)
	}
	if !fromPool || reused != first {
		t.Fatalf("expected pooled reuse of first session: fromPool=%v same=%v", fromPool, reused == first)
	}

	// 3. Checkout stops the previous idle timer and bumps idleGen; stale or
	// in-use expiry callbacks must NOT close or evict the checked-out session.
	m.mu.Lock()
	currentGen := reused.idleGen
	activeTimer := reused.idle
	m.mu.Unlock()
	if activeTimer != nil || currentGen == staleGen {
		t.Fatalf("checkout did not clear idle timer and bump generation: timer=%v staleGen=%d currentGen=%d", activeTimer, staleGen, currentGen)
	}
	m.expireAgentBrowser(reused, staleGen)
	m.expireAgentBrowser(reused, currentGen)
	if reused.client.closed() {
		t.Fatal("stale idle timer closed an actively checked-out session")
	}
	m.mu.Lock()
	stillRegistered := m.agentBrowserSessions[reused.key] == reused && reused.inUse
	m.mu.Unlock()
	if !stillRegistered {
		t.Fatal("stale idle timer evicted an actively checked-out session")
	}

	// 4. Concurrent checkout for the same in-use key allocates an unshared session; releasing it closes it immediately without evicting the shared one.
	concurrent, fromPool, err := m.checkoutAgentBrowser(t.Context(), op, nb)
	if err != nil {
		t.Fatalf("concurrent checkoutAgentBrowser: %v", err)
	}
	if fromPool || concurrent == reused {
		t.Fatalf("concurrent checkout unexpectedly shared in-use session: fromPool=%v same=%v", fromPool, concurrent == reused)
	}
	concurrentDir := concurrent.directory
	if err := m.releaseAgentBrowser(concurrent, true); err != nil {
		t.Fatalf("release unshared concurrent session: %v", err)
	}
	if !concurrent.client.closed() {
		t.Fatal("unshared concurrent session was not closed on release")
	}
	if _, err := os.Stat(concurrentDir); !os.IsNotExist(err) {
		t.Fatalf("unshared session directory remained after close: %v", err)
	}
	if reused.client.closed() {
		t.Fatal("releasing unshared concurrent session closed the shared session")
	}

	// 5. Releasing the shared session and waiting past agentBrowserIdle expires and cleans it up.
	sharedDir := reused.directory
	sharedSocketsDir := reused.socketsDir
	agentBrowserIdle = 40 * time.Millisecond
	if err := m.releaseAgentBrowser(reused, true); err != nil {
		t.Fatalf("release shared session for expiry: %v", err)
	}
	waitForPoolCondition(t, 5*time.Second, "expired agent browser session cleanup", func() bool {
		if !reused.client.closed() {
			return false
		}
		if _, err := os.Stat(sharedDir); !os.IsNotExist(err) {
			return false
		}
		if sharedSocketsDir != "" {
			if _, err := os.Stat(sharedSocketsDir); !os.IsNotExist(err) {
				return false
			}
		}
		m.mu.Lock()
		_, present := m.agentBrowserSessions[reused.key]
		m.mu.Unlock()
		return !present
	})
}

func TestAgentBrowserSessionReleaseUnhealthyUnknownAndClose(t *testing.T) {
	origIdle := agentBrowserIdle
	agentBrowserIdle = time.Minute
	t.Cleanup(func() { agentBrowserIdle = origIdle })

	m, op, nb := newAgentBrowserPoolFixture(t)

	// Unhealthy release closes immediately instead of pooling.
	s1, _, err := m.checkoutAgentBrowser(t.Context(), op, nb)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.releaseAgentBrowser(s1, false); err != nil {
		t.Fatalf("unhealthy release: %v", err)
	}
	if !s1.client.closed() {
		t.Fatal("unhealthy release left client open")
	}

	// Unknown CDP proxy state closes and clears proxy unknown state instead of pooling.
	s2, fromPool, err := m.checkoutAgentBrowser(t.Context(), op, nb)
	if err != nil {
		t.Fatal(err)
	}
	if fromPool {
		t.Fatal("unexpected pool hit after unhealthy release")
	}
	s2.proxy.mu.Lock()
	s2.proxy.unknown = true
	s2.proxy.mu.Unlock()
	if err := m.releaseAgentBrowser(s2, true); err != nil {
		t.Fatalf("unknown-proxy release: %v", err)
	}
	if !s2.client.closed() {
		t.Fatal("session with unknown proxy was pooled instead of closed")
	}

	// Exited nativeBrowser prevents pooling.
	exitedBrowser := &nativeBrowser{endpoint: nb.endpoint, done: make(chan struct{})}
	s3, _, err := m.checkoutAgentBrowser(t.Context(), op, exitedBrowser)
	if err != nil {
		t.Fatal(err)
	}
	close(exitedBrowser.done)
	if err := m.releaseAgentBrowser(s3, true); err != nil {
		t.Fatalf("exited-browser release: %v", err)
	}
	if !s3.client.closed() {
		t.Fatal("session for exited browser was pooled instead of closed")
	}

	// closeAgentBrowserSessions closes pooled sessions and prevents future pooling.
	s4, _, err := m.checkoutAgentBrowser(t.Context(), op, nb)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.releaseAgentBrowser(s4, true); err != nil {
		t.Fatal(err)
	}
	if err := m.closeAgentBrowserSessions(); err != nil {
		t.Fatalf("closeAgentBrowserSessions: %v", err)
	}
	if !s4.client.closed() {
		t.Fatal("closeAgentBrowserSessions did not close pooled session")
	}
	s5, _, err := m.checkoutAgentBrowser(t.Context(), op, nb)
	if err != nil {
		t.Fatal(err)
	}
	if err := m.releaseAgentBrowser(s5, true); err != nil {
		t.Fatal(err)
	}
	if !s5.client.closed() {
		t.Fatal("release after closeAgentBrowserSessions pooled session instead of closing")
	}
	if _, err := os.Stat(filepath.Join(m.options.StateDirectory, "computer-tools", "agent-browser-sessions")); err != nil {
		t.Fatalf("sessions root missing: %v", err)
	}
}

func TestCuaClientPoolReuseCapacityExpiryAndShutdown(t *testing.T) {
	origIdle := cuaClientIdle
	cuaClientIdle = time.Minute
	t.Cleanup(func() { cuaClientIdle = origIdle })

	m := &Manager{}
	t.Cleanup(func() { _ = m.closeIdleCua(true) })

	// 1. Release healthy client -> checkout returns same client and permitted flag (within macOS TTL).
	now := time.Now()
	c1, _ := newFakePooledClient(t)
	if err := m.releaseIdleCua(c1, 101, true, now); err != nil {
		t.Fatalf("releaseIdleCua(c1): %v", err)
	}
	got, permitted, gotAt := m.checkoutIdleCua(101)
	if got != c1 || !permitted || !gotAt.Equal(now) {
		t.Fatalf("checkoutIdleCua(101) = (%v, %v, %v), want (c1, true, %v)", got, permitted, gotAt, now)
	}
	if runtime.GOOS == "darwin" {
		// Expired macOS permission timestamp must clear permitted on checkout.
		staleAt := time.Now().Add(-macPermissionCacheTTL - time.Second)
		if err := m.releaseIdleCua(c1, 101, true, staleAt); err != nil {
			t.Fatal(err)
		}
		gotStale, permStale, atStale := m.checkoutIdleCua(101)
		if gotStale != c1 || permStale || !atStale.IsZero() {
			t.Fatalf("stale macOS permittedAt should clear permitted on checkout, got (%v, %v, %v)", gotStale, permStale, atStale)
		}
	}

	// 2. 1-slot capacity: releasing a second client while occupied closes the newcomer and keeps the first.
	c2, _ := newFakePooledClient(t)
	if err := m.releaseIdleCua(c1, 101, true, now); err != nil {
		t.Fatal(err)
	}
	if err := m.releaseIdleCua(c2, 101, false, time.Time{}); err != nil {
		t.Fatalf("releaseIdleCua(c2 while full): %v", err)
	}
	if !c2.closed() {
		t.Fatal("second client was not closed when 1-slot Cua pool was full")
	}
	if got, _, _ := m.checkoutIdleCua(101); got != c1 {
		t.Fatal("1-slot pool did not preserve original client")
	}

	// 3. Darwin servicePID mismatch evicts and closes the stale pooled client.
	if runtime.GOOS == "darwin" {
		if err := m.releaseIdleCua(c1, 101, true, now); err != nil {
			t.Fatal(err)
		}
		if got, perm, _ := m.checkoutIdleCua(202); got != nil || perm {
			t.Fatalf("servicePID mismatch returned (%v, %v), want (nil, false)", got, perm)
		}
		if !c1.closed() {
			t.Fatal("stale servicePID client was not closed on mismatch")
		}
	} else {
		_ = c1.close()
	}

	// 4. Idle expiry evicts and closes client after cuaClientIdle.
	cuaClientIdle = 40 * time.Millisecond
	c3, _ := newFakePooledClient(t)
	if err := m.releaseIdleCua(c3, 303, true, now); err != nil {
		t.Fatal(err)
	}
	waitForPoolCondition(t, 5*time.Second, "idle Cua client expiry", func() bool {
		return c3.closed()
	})
	if got, _, _ := m.checkoutIdleCua(303); got != nil {
		t.Fatal("expired Cua client remained in pool")
	}

	// 5. Already-closed client is never pooled.
	c4, killC4 := newFakePooledClient(t)
	killC4()
	if err := m.releaseIdleCua(c4, 404, true, now); err != nil {
		t.Fatalf("releaseIdleCua(closed): %v", err)
	}
	if got, _, _ := m.checkoutIdleCua(404); got != nil {
		t.Fatal("closed Cua client was pooled")
	}

	// 6. closeIdleCua(true) closes pooled client and prevents subsequent releases from pooling.
	c5, _ := newFakePooledClient(t)
	if err := m.releaseIdleCua(c5, 505, true, now); err != nil {
		t.Fatal(err)
	}
	if err := m.closeIdleCua(true); err != nil {
		t.Fatalf("closeIdleCua(true): %v", err)
	}
	if !c5.closed() {
		t.Fatal("closeIdleCua(true) did not close pooled client")
	}
	c6, _ := newFakePooledClient(t)
	if err := m.releaseIdleCua(c6, 606, true, now); err != nil {
		t.Fatal(err)
	}
	if !c6.closed() {
		t.Fatal("releaseIdleCua after closeIdleCua(true) did not close client immediately")
	}
}
