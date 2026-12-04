package voice

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/voicelive"
)

type fakeLiveBrowser struct {
	calls   []roomagent.LocalBrowserToolCall
	answers map[string]string
	results []roomagent.LocalBrowserToolResult
}

func (b *fakeLiveBrowser) CallLocalBrowserTool(_ context.Context, call roomagent.LocalBrowserToolCall) (roomagent.LocalBrowserToolResult, error) {
	b.calls = append(b.calls, call)
	if len(b.results) > 0 {
		next := b.results[0]
		b.results = b.results[1:]
		return next, nil
	}
	return roomagent.LocalBrowserToolResult{Text: b.answers[call.ToolName]}, nil
}

const (
	searchPage  = "### Page\n- Page URL: https://www.bing.com/search?q=xai\n"
	clickedPage = "### Open tabs\n- 0: (current) [xai - Search](https://www.bing.com/search?q=xai)\n- 1: [xAI News](https://x.ai/news)\n### Page\n- Page URL: https://www.bing.com/search?q=xai\n"
	articlePage = "### Open tabs\n- 0: [xai - Search](https://www.bing.com/search?q=xai)\n- 1: (current) [xAI News](https://x.ai/news)\n### Page\n- Page URL: https://x.ai/news\n"
)

func TestLiveBrowserFollowsTheTabAClickOpens(t *testing.T) {
	service := &Service{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	browser := &fakeLiveBrowser{answers: map[string]string{"browser_snapshot": articlePage}}
	result, cameFrom := service.followLiveBrowserTab(t.Context(), voicelive.Session{}, browser,
		roomagent.LocalBrowserToolCall{ToolName: "browser_click"}, "click", searchPage, -1,
		roomagent.LocalBrowserToolResult{Text: clickedPage})
	if result.Text != articlePage || cameFrom != 0 {
		t.Fatalf("page=%q came_from=%d", result.Text, cameFrom)
	}
	if len(browser.calls) != 2 || browser.calls[0].Arguments["action"] != "select" || browser.calls[0].Arguments["index"] != 1 {
		t.Fatalf("calls=%+v", browser.calls)
	}

	// A look on that tab keeps where it came from.
	_, cameFrom = service.followLiveBrowserTab(t.Context(), voicelive.Session{}, browser,
		roomagent.LocalBrowserToolCall{}, "look", articlePage, 0, roomagent.LocalBrowserToolResult{Text: articlePage})
	if cameFrom != 0 {
		t.Fatalf("look lost the tab it came from: %d", cameFrom)
	}

}

func TestLiveBrowserStaysOnATabWithoutANewOne(t *testing.T) {
	service := &Service{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	browser := &fakeLiveBrowser{}
	result, cameFrom := service.followLiveBrowserTab(t.Context(), voicelive.Session{}, browser,
		roomagent.LocalBrowserToolCall{}, "click", searchPage, -1, roomagent.LocalBrowserToolResult{Text: searchPage})
	if result.Text != searchPage || cameFrom != -1 || len(browser.calls) != 0 {
		t.Fatalf("page=%q came_from=%d calls=%d", result.Text, cameFrom, len(browser.calls))
	}
	// Back on a tab that has its own history is an ordinary back.
	moved := "### Page\n- Page URL: https://x.ai/\n"
	result, _ = service.followLiveBrowserTab(t.Context(), voicelive.Session{}, browser,
		roomagent.LocalBrowserToolCall{}, "back", articlePage, 0, roomagent.LocalBrowserToolResult{Text: moved})
	if result.Text != moved || len(browser.calls) != 0 {
		t.Fatalf("page=%q calls=%d", result.Text, len(browser.calls))
	}
}

func TestLiveBrowserStopsInsteadOfFollowingNewTabOnBotWall(t *testing.T) {
	service := &Service{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	browser := &fakeLiveBrowser{answers: map[string]string{"browser_snapshot": articlePage}}
	blocked := roomagent.LocalBrowserToolResult{
		Text: clickedPage,
		BotWall: &roomagent.LocalBrowserBotWall{
			Detected: true,
			Family:   "cloudflare",
			Channel:  "user_chrome_extension",
		},
	}
	result, cameFrom := service.followLiveBrowserTab(t.Context(), voicelive.Session{}, browser,
		roomagent.LocalBrowserToolCall{ToolName: "browser_click"}, "click", searchPage, -1, blocked)
	if len(browser.calls) != 0 {
		t.Fatalf("expected 0 follow-up calls on bot wall, got %d: %+v", len(browser.calls), browser.calls)
	}
	if cameFrom != -1 || result.BotWall == nil || !result.BotWall.Detected || result.BotWall.Family != "cloudflare" {
		t.Fatalf("bot wall result was lost or altered: result=%+v cameFrom=%d", result, cameFrom)
	}
	raw := formatLiveBrowserOutput(result, 0, "", cameFrom, "")
	var payload struct {
		BotWall       bool   `json:"bot_wall"`
		BotWallFamily string `json:"bot_wall_family"`
		Detail        string `json:"detail"`
	}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		t.Fatal(err)
	}
	if !payload.BotWall || payload.BotWallFamily != "cloudflare" || strings.Contains(payload.Detail, "start_task") || strings.Contains(payload.Detail, "Nothing was done") {
		t.Fatalf("unexpected bot wall output: %+v", payload)
	}
}

func TestLiveBrowserCloseStopsImmediatelyOnIntermediateBotWall(t *testing.T) {
	service := &Service{logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	wall := &roomagent.LocalBrowserBotWall{Detected: true, Family: "geetest", Channel: "agent_cdp"}

	closeBlocked := &fakeLiveBrowser{results: []roomagent.LocalBrowserToolResult{
		{Text: articlePage, BotWall: wall},
	}}
	got, err := service.closeLiveBrowserTab(t.Context(), closeBlocked, roomagent.LocalBrowserToolCall{}, 1, 0, 2)
	if err != nil || len(closeBlocked.calls) != 1 || got.BotWall == nil || !got.BotWall.Detected {
		t.Fatalf("close bot wall: err=%v calls=%d botWall=%+v", err, len(closeBlocked.calls), got.BotWall)
	}

	selectBlocked := &fakeLiveBrowser{results: []roomagent.LocalBrowserToolResult{
		{Text: searchPage},
		{Text: searchPage, BotWall: wall},
	}}
	got, err = service.closeLiveBrowserTab(t.Context(), selectBlocked, roomagent.LocalBrowserToolCall{}, 1, 0, 2)
	if err != nil || len(selectBlocked.calls) != 2 || got.BotWall == nil || !got.BotWall.Detected {
		t.Fatalf("select bot wall: err=%v calls=%d botWall=%+v", err, len(selectBlocked.calls), got.BotWall)
	}
}

func TestFormatLiveBrowserOutputSurfacesBotWallOnFirstPart(t *testing.T) {
	var snapshot strings.Builder
	for range 300 {
		snapshot.WriteString("- link \"Item on blocked page\" [ref=e1]\n")
	}
	raw := formatLiveBrowserOutput(roomagent.LocalBrowserToolResult{
		Text: "### Page\n- Page URL: https://www.xiaohongshu.com/website-login/captcha\n### Snapshot\n```yaml\n" + snapshot.String() + "```\n",
		BotWall: &roomagent.LocalBrowserBotWall{
			Detected: true,
			Family:   "xiaohongshu_verify",
			Channel:  "agent_cdp",
		},
	}, 1, "", -1, "")
	var payload struct {
		BotWall       bool   `json:"bot_wall"`
		BotWallFamily string `json:"bot_wall_family"`
		Detail        string `json:"detail"`
		Part          int    `json:"part"`
		Parts         int    `json:"parts"`
	}
	if err := json.Unmarshal([]byte(raw), &payload); err != nil {
		t.Fatal(err)
	}
	if !payload.BotWall || payload.BotWallFamily != "xiaohongshu_verify" || payload.Part != 1 || payload.Parts < 2 {
		t.Fatalf("unexpected bot wall payload: %+v", payload)
	}
	if !strings.Contains(payload.Detail, "take over") || strings.Contains(payload.Detail, "start_task") || strings.Contains(payload.Detail, "Nothing was done") || strings.Contains(payload.Detail, "ui.humanPage") {
		t.Fatalf("unexpected bot wall detail: %q", payload.Detail)
	}
}
