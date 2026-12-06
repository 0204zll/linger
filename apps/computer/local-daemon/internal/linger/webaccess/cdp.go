package webaccess

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

// cdpClient is a lightweight per-request DevTools Protocol client over a
// dedicated browser WebSocket connection. Each caller creates an isolated
// BrowserContext with disposeOnDetach=true so cookies and storage never leak
// across requests.
type cdpClient struct {
	conn   *websocket.Conn
	nextID atomic.Uint64

	writeMu sync.Mutex

	mu        sync.Mutex
	closed    bool
	closeErr  error
	pending   map[uint64]chan cdpReply
	events    chan cdpEvent
	closeOnce sync.Once
	done      chan struct{}
}

type cdpReply struct {
	result json.RawMessage
	err    error
}

type cdpEvent struct {
	SessionID string
	Method    string
	Params    json.RawMessage
}

func dialCDP(ctx context.Context, wsURL string) (*cdpClient, error) {
	dialer := websocket.Dialer{
		HandshakeTimeout: 5 * time.Second,
	}
	conn, _, err := dialer.DialContext(ctx, wsURL, nil) //nolint:bodyclose // gorilla/websocket handshake body does not need Close
	if err != nil {
		return nil, err
	}
	conn.SetReadLimit(16 * 1024 * 1024)
	c := &cdpClient{
		conn:    conn,
		pending: make(map[uint64]chan cdpReply),
		events:  make(chan cdpEvent, 1024),
		done:    make(chan struct{}),
	}
	go c.readLoop()
	return c, nil
}

func (c *cdpClient) readLoop() {
	defer func() {
		c.failAll(errors.New("cdp connection closed"))
		close(c.done)
	}()
	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			c.failAll(err)
			return
		}
		var msg struct {
			ID        uint64          `json:"id"`
			SessionID string          `json:"sessionId"`
			Method    string          `json:"method"`
			Params    json.RawMessage `json:"params"`
			Result    json.RawMessage `json:"result"`
			Error     *struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			} `json:"error"`
		}
		if json.Unmarshal(data, &msg) != nil {
			continue
		}
		if msg.ID != 0 {
			c.mu.Lock()
			ch, ok := c.pending[msg.ID]
			if ok {
				delete(c.pending, msg.ID)
			}
			c.mu.Unlock()
			if ok {
				if msg.Error != nil {
					ch <- cdpReply{err: fmt.Errorf("cdp error %d: %s", msg.Error.Code, msg.Error.Message)}
				} else {
					ch <- cdpReply{result: msg.Result}
				}
			}
			continue
		}
		if msg.Method != "" {
			select {
			case c.events <- cdpEvent{SessionID: msg.SessionID, Method: msg.Method, Params: msg.Params}:
			default:
				// Drop overflow non-critical events rather than deadlocking the reader.
			}
		}
	}
}

func (c *cdpClient) failAll(err error) {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.closeErr = err
	pending := c.pending
	c.pending = make(map[uint64]chan cdpReply)
	c.mu.Unlock()
	for _, ch := range pending {
		ch <- cdpReply{err: err}
	}
}

func (c *cdpClient) close() {
	c.closeOnce.Do(func() {
		c.failAll(errors.New("cdp client closed"))
		_ = c.conn.Close()
		<-c.done
	})
}

func (c *cdpClient) call(ctx context.Context, sessionID, method string, params any) (json.RawMessage, error) {
	id := c.nextID.Add(1)
	payload := map[string]any{
		"id":     id,
		"method": method,
	}
	if sessionID != "" {
		payload["sessionId"] = sessionID
	}
	if params != nil {
		payload["params"] = params
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	ch := make(chan cdpReply, 1)
	c.mu.Lock()
	if c.closed {
		closeErr := c.closeErr
		c.mu.Unlock()
		return nil, closeErr
	}
	c.pending[id] = ch
	c.mu.Unlock()

	c.writeMu.Lock()
	if deadline, ok := ctx.Deadline(); ok {
		_ = c.conn.SetWriteDeadline(deadline)
	} else {
		_ = c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	}
	writeErr := c.conn.WriteMessage(websocket.TextMessage, encoded)
	c.writeMu.Unlock()
	if writeErr != nil {
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, writeErr
	}

	select {
	case reply := <-ch:
		return reply.result, reply.err
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.pending, id)
		c.mu.Unlock()
		return nil, ctx.Err()
	}
}

// cdpPageGuard validates intercepted CDP Fetch requests so redirects and
// subresources inside headless Chromium can never reach intranet, loopback,
// link-local, or cloud metadata addresses.
type cdpPageGuard struct {
	mu         sync.Mutex
	blockedErr error
}

func newCDPPageGuard() *cdpPageGuard {
	return &cdpPageGuard{}
}

func (g *cdpPageGuard) checkURL(ctx context.Context, rawURL string, isMainDocument bool) error {
	trimmed := strings.TrimSpace(rawURL)
	lower := strings.ToLower(trimmed)
	if trimmed == "" || lower == "about:blank" || strings.HasPrefix(lower, "data:") || strings.HasPrefix(lower, "blob:") {
		return nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidURL, err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return fmt.Errorf("%w: blocked scheme %q", ErrIntranetAddress, scheme)
	}
	if parsed.User != nil {
		return fmt.Errorf("%w: URL credentials are not allowed", ErrInvalidURL)
	}
	host := strings.ToLower(strings.TrimSuffix(parsed.Hostname(), "."))
	if host == "" {
		return fmt.Errorf("%w: empty host", ErrInvalidURL)
	}
	if err := validatePublicHost(ctx, host); err != nil {
		if isMainDocument {
			g.mu.Lock()
			if g.blockedErr == nil {
				g.blockedErr = err
			}
			g.mu.Unlock()
		}
		return err
	}
	return nil
}

func (g *cdpPageGuard) documentBlockError() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.blockedErr
}

type cdpDocResponse struct {
	mu                   sync.Mutex
	mainFrameID          string
	httpStatus           int
	wwwAuthenticate      bool
	cfMitigatedChallenge bool
	proxyBlocked         bool
	finalURL             string
	loadFired            chan struct{}
	loadOnce             sync.Once
}

func newCDPDocResponse(mainFrameID string) *cdpDocResponse {
	return &cdpDocResponse{
		mainFrameID: mainFrameID,
		loadFired:   make(chan struct{}),
	}
}

func (r *cdpDocResponse) markLoaded() {
	r.loadOnce.Do(func() { close(r.loadFired) })
}

func (r *cdpDocResponse) recordResponse(frameID, resourceType, respURL string, status int, headers map[string]any) {
	if resourceType != "Document" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.mainFrameID != "" && frameID != "" && frameID != r.mainFrameID {
		return
	}
	r.httpStatus = status
	r.finalURL = respURL
	r.wwwAuthenticate = false
	r.cfMitigatedChallenge = false
	r.proxyBlocked = false
	for key, val := range headers {
		lowerKey := strings.ToLower(strings.TrimSpace(key))
		strVal := strings.ToLower(strings.TrimSpace(fmt.Sprint(val)))
		if lowerKey == "www-authenticate" && strVal != "" {
			r.wwwAuthenticate = true
		}
		if lowerKey == "cf-mitigated" && strings.Contains(strVal, "challenge") {
			r.cfMitigatedChallenge = true
		}
		if lowerKey == "x-linger-blocked" && strings.Contains(strVal, "intranet_not_allowed") {
			r.proxyBlocked = true
		}
	}
}

func (r *cdpDocResponse) snapshot() (status int, wwwAuth, cfChallenge, proxyBlocked bool, finalURL string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.httpStatus, r.wwwAuthenticate, r.cfMitigatedChallenge, r.proxyBlocked, r.finalURL
}
