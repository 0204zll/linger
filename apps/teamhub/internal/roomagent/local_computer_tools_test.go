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

func TestLiveBotWallFallbackPayloadWorksAcrossNewAndLegacyReceivers(t *testing.T) {
	const fallbackHint = "COMPUTER_BOT_WALL: this page hit an anti-bot or verification check. Stop interacting with this page, tell the user, and wait for them to take over on their desktop; do not retry, replay, or start a background task."
	raw := map[string]any{
		"status":  "ok",
		"isError": false,
		"content": []any{
			map[string]any{"type": "text", "text": "### Page\n- Page URL: https://www.example.com/challenge"},
			map[string]any{"type": "text", "text": fallbackHint},
		},
		"_meta": map[string]any{
			"bot_wall": map[string]any{
				"detected": true,
				"family":   "cloudflare",
				"channel":  "user_chrome_extension",
			},
		},
	}

	// New TeamHub extracts _meta.bot_wall and strips the compatibility text block.
	modern, err := decodeLocalBrowserToolResult(raw)
	if err != nil {
		t.Fatal(err)
	}
	if modern.BotWall == nil || !modern.BotWall.Detected || modern.BotWall.Family != "cloudflare" || modern.BotWall.Channel != "user_chrome_extension" {
		t.Fatalf("modern receiver lost bot wall metadata: %+v", modern.BotWall)
	}
	if strings.Contains(modern.Text, "COMPUTER_BOT_WALL:") {
		t.Fatalf("modern receiver kept compatibility hint block in page text: %q", modern.Text)
	}

	// Older TeamHub ignores _meta and joins every text block; it still gets a
	// clear stop-and-wait signal with no ui_exec script or delegation wording.
	var legacyTexts []string
	for _, item := range raw["content"].([]any) {
		block := item.(map[string]any)
		if block["type"] == "text" {
			legacyTexts = append(legacyTexts, block["text"].(string))
		}
	}
	legacyText := strings.Join(legacyTexts, "\n")
	if !strings.Contains(legacyText, "Stop interacting") || !strings.Contains(legacyText, "take over") {
		t.Fatalf("legacy receiver lost stop signal: %q", legacyText)
	}
	for _, forbidden := range []string{"ui.humanPage", "launch_app", "report_blocker", "start_task"} {
		if strings.Contains(legacyText, forbidden) {
			t.Fatalf("legacy receiver saw forbidden instruction %q: %q", forbidden, legacyText)
		}
	}
}
