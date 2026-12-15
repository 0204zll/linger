package app

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"time"

	"github.com/gin-gonic/gin"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/pairedphone"
)

// Only the command and opaque request ID come from the phone. In particular,
// neither a phone nor a browser cookie can specify a Run or a connection.
type takeoverRequest struct {
	PhoneID   string                          `json:"phoneId"`
	SessionID string                          `json:"sessionId"`
	RoomID    string                          `json:"roomId"`
	Runs      []pairedphone.TakeoverRun       `json:"runs"`
	ID        string                          `json:"id,omitempty"`
	Command   *httpapi.BrowserTakeoverCommand `json:"command,omitempty"`
}

func (a *App) browserTakeover(c *gin.Context) {
	c.Header("Cache-Control", "no-store")
	ctx := c.Request.Context()
	phoneID, phone := mobilegateway.PhoneID(ctx)
	connectionID, connected := mobilegateway.ConnectionID(ctx)
	if !phone || !connected {
		a.writeError(c, http.StatusForbidden, "PHONE_ONLY", "Use a paired phone to control this page")
		return
	}
	cfg := a.cfg.Mobile
	if cfg.BrowserTakeoverSocket == "" || len(cfg.BrowserTakeoverSecret) < 32 {
		a.writeError(c, http.StatusNotFound, "NOT_FOUND", "Browser takeover is unavailable")
		return
	}
	req := takeoverRequest{PhoneID: phoneID, SessionID: connectionID, RoomID: c.Param("roomId"), ID: c.Param("id")}
	if c.Request.Method == http.MethodPost {
		var command httpapi.BrowserTakeoverCommand
		if req.ID == "" || len(req.ID) > 64 || decodeStrictJSON(http.MaxBytesReader(c.Writer, c.Request.Body, 8192), &command, "invalid command") != nil || !validTakeoverCommand(command) {
			a.writeError(c, http.StatusBadRequest, "INVALID_REQUEST", "Invalid browser command")
			return
		}
		req.Command = &command
	}
	session := currentPrincipal(c).Session
	runs, err := a.pairedPhones.BrowserTakeoverRuns(ctx, session.AccountID, session.ID, phoneID, req.RoomID)
	if err != nil {
		a.internalError(c, "authorize browser takeover", err)
		return
	}
	if len(runs) == 0 {
		if req.Command == nil {
			c.JSON(http.StatusOK, httpapi.BrowserTakeoverState{})
		} else {
			a.writeError(c, http.StatusGone, "BROWSER_TAKEOVER_GONE", "This page is no longer available")
		}
		return
	}
	req.Runs = runs
	result, status := callTakeover(ctx, cfg, req)
	switch status {
	case http.StatusOK:
		c.JSON(status, result)
	case http.StatusBadRequest:
		a.writeError(c, status, "INVALID_REQUEST", "Invalid browser command")
	case http.StatusForbidden:
		a.writeError(c, status, "BROWSER_TAKEOVER_DENIED", "Reopen the request on your paired phone")
	case http.StatusConflict:
		a.writeError(c, status, "BROWSER_TAKEOVER_CONFLICT", "Check the latest page before acting")
	case http.StatusGone, http.StatusNotFound:
		a.writeError(c, http.StatusGone, "BROWSER_TAKEOVER_GONE", "This page is no longer available")
	default:
		a.writeError(c, http.StatusServiceUnavailable, "BROWSER_TAKEOVER_UNAVAILABLE", "The browser is unavailable")
	}
}

func validTakeoverCommand(cmd httpapi.BrowserTakeoverCommand) bool {
	if !cmd.Action.Valid() || (cmd.Lease != nil && len(*cmd.Lease) > 128) || (cmd.Text != nil && len(*cmd.Text) > 1024) {
		return false
	}
	if cmd.Action == httpapi.BrowserTakeoverClaim {
		return cmd.Lease == nil
	}
	if cmd.Lease == nil || *cmd.Lease == "" {
		return false
	}
	switch cmd.Action {
	case httpapi.BrowserTakeoverFrame, httpapi.BrowserTakeoverRelease, httpapi.BrowserTakeoverReturn, httpapi.BrowserTakeoverCancel:
		return true
	}
	if cmd.Version == nil || *cmd.Version < 1 {
		return false
	}
	normalized := func(f *float64) bool { return f != nil && *f >= 0 && *f <= 1 }
	switch cmd.Action {
	case httpapi.BrowserTakeoverScroll, httpapi.BrowserTakeoverDrag:
		return normalized(cmd.X) && normalized(cmd.Y) && normalized(cmd.ToX) && normalized(cmd.ToY)
	case httpapi.BrowserTakeoverTap:
		return normalized(cmd.X) && normalized(cmd.Y)
	case httpapi.BrowserTakeoverText:
		return cmd.Text != nil && *cmd.Text != ""
	case httpapi.BrowserTakeoverEnter, httpapi.BrowserTakeoverBackspace:
		return true
	}
	return false
}

func callTakeover(ctx context.Context, cfg config.MobileConfig, req takeoverRequest) (any, int) {
	payload, err := json.Marshal(req)
	if err != nil {
		return nil, http.StatusBadRequest
	}
	var result any = &httpapi.BrowserTakeoverResult{}
	if req.Command == nil {
		result = &httpapi.BrowserTakeoverState{}
	}
	status := takeoverExchange(ctx, cfg, http.MethodPost, "/browser-takeover", bytes.NewReader(payload), result, "")
	if status != http.StatusOK {
		return nil, status
	}
	return result, status
}

// Use one round trip per command. Redirects and transport retries could
// disclose a credential or repeat a command whose acknowledgement was lost.
func takeoverExchange(ctx context.Context, cfg config.MobileConfig, method, path string, body io.Reader, result any, previous string) int {
	if len(cfg.BrowserTakeoverSecret) < 32 || !privateTakeoverSocket(cfg.BrowserTakeoverSocket) {
		return http.StatusServiceUnavailable
	}
	timeout := 8 * time.Second
	if path == takeoverWaitPath {
		timeout += time.Minute
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, method, "http://computer.invalid"+path, body)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	if previous != "" {
		request.Header.Set("X-Previous-Takeover", previous)
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", "Bearer "+cfg.BrowserTakeoverSecret)
	transport := http.Transport{
		DisableKeepAlives: true, DisableCompression: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", cfg.BrowserTakeoverSocket)
		},
	}
	response, err := transport.RoundTrip(request)
	if err != nil {
		return http.StatusServiceUnavailable
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return response.StatusCode
	}
	reader := &io.LimitedReader{R: response.Body, N: 4 << 20}
	if decodeStrictJSON(reader, result, "invalid response") != nil || reader.N == 0 {
		return http.StatusServiceUnavailable
	}
	return http.StatusOK
}
