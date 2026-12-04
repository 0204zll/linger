package roomagent

import (
	"strings"
	"testing"
)

func TestDecodeLocalBrowserToolResultExtractsBotWallAndDropsAgentHint(t *testing.T) {
	raw := map[string]any{
		"status":  "ok",
		"isError": false,
		"content": []any{
			map[string]any{"type": "text", "text": "### Page\n- Page URL: https://www.xiaohongshu.com/website-login/captcha"},
			map[string]any{"type": "text", "text": "COMPUTER_BOT_WALL: detected xiaohongshu_verify challenge. Switch to await ui.humanPage(\"https://www.xiaohongshu.com/\")"},
		},
		"_meta": map[string]any{
			"bot_wall": map[string]any{
				"detected":           true,
				"family":             "xiaohongshu_verify",
				"channel":            "agent_cdp",
				"recommended_route":  "humanlike_browse",
				"recommended_action": "switch_to_humanlike",
			},
		},
	}
	decoded, err := decodeLocalBrowserToolResult(raw)
	if err != nil {
		t.Fatal(err)
	}
	if decoded.BotWall == nil || !decoded.BotWall.Detected || decoded.BotWall.Family != "xiaohongshu_verify" || decoded.BotWall.Channel != "agent_cdp" {
		t.Fatalf("unexpected bot wall: %+v", decoded.BotWall)
	}
	if strings.Contains(decoded.Text, "COMPUTER_BOT_WALL") || strings.Contains(decoded.Text, "ui.humanPage") {
		t.Fatalf("expected agent-only bot wall hint stripped, got %q", decoded.Text)
	}
	if !strings.Contains(decoded.Text, "Page URL: https://www.xiaohongshu.com/website-login/captcha") {
		t.Fatalf("expected page text preserved, got %q", decoded.Text)
	}
}

func TestDecodeLocalBrowserToolResultKeepsPlainTextWithoutBotWall(t *testing.T) {
	raw := map[string]any{
		"status": "ok",
		"content": []any{
			map[string]any{"type": "text", "text": "### Page\n- Page URL: https://github.com/"},
		},
	}
	decoded, err := decodeLocalBrowserToolResult(raw)
	if err != nil {
		t.Fatal(err)
	}
	if decoded.BotWall != nil {
		t.Fatalf("unexpected bot wall: %+v", decoded.BotWall)
	}
	if decoded.Text != "### Page\n- Page URL: https://github.com/" {
		t.Fatalf("text = %q", decoded.Text)
	}
}
