package uiruntime

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
)

func TestBrowserFastSkipObserveDeterministicContract(t *testing.T) {
	initialSnapBytes, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{
			"type": "text",
			"text": "### Page\n- Page URL: https://example.com/form\n- Page Title: Form\n### Snapshot\n```yaml\n- textbox \"Note\" [ref=e4]\n- combobox \"Route\" [ref=e5]\n- button \"Save\" [ref=e6]\n```",
		}},
		"_meta": map[string]any{"pageURL": "https://example.com/form", "pageTitle": "Form", "navGeneration": 1},
	})
	finalSnapBytes, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{
			"type": "text",
			"text": "### Page\n- Page URL: https://example.com/form\n- Page Title: Form\n### Snapshot\n```yaml\n- status: Saved OK\n```",
		}},
		"_meta": map[string]any{"pageURL": "https://example.com/form", "pageTitle": "Form", "navGeneration": 1},
	})
	initialSnap := string(initialSnapBytes)
	finalSnap := string(finalSnapBytes)

	// 1. 4-step ref-addressed form flow: 0 intermediate snapshots, v.expect auto-observes.
	var calls []string
	var snapshots int
	r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		calls = append(calls, c.Method+":"+string(c.Arguments))
		switch c.Method {
		case "navigate":
			return json.RawMessage(initialSnap), nil
		case "type", "select_option":
			return json.RawMessage(`{"content":[{"type":"text","text":"### Page\n- Page URL: https://example.com/form\n- Page Title: Form"}],"_meta":{"pageURL":"https://example.com/form","pageTitle":"Form","snapshotSkipped":true,"navGeneration":1}}`), nil
		case "click":
			return json.RawMessage(`{"content":[{"type":"text","text":"### Page\n- Page URL: https://example.com/form\n- Page Title: Form"}],"_meta":{"pageURL":"https://example.com/form","pageTitle":"Form","snapshotSkipped":true,"navGeneration":1}}`), nil
		case "snapshot":
			snapshots++
			return json.RawMessage(finalSnap), nil
		default:
			return json.RawMessage(initialSnap), nil
		}
	}, Limits{})
	r.opts.Features = map[string]bool{"browser_fast": true}

	out := execute(t, r, `
let v = await ui.page("https://example.com/form");
v = await v.type("e4", "hello", { observe: false });
if (!v.snapshotSkipped) throw new Error("expected snapshotSkipped after type");
let textErr = "";
try { void v.text; } catch (e) { textErr = String(e.message || e); }
let roleErr = "";
try { await v.click("button", "Save"); } catch (e) { roleErr = String(e.message || e); }
let pressErr = "";
try { await v.press("Enter", { observe: false }); } catch (e) { pressErr = String(e.message || e); }
let scrollErr = "";
try { await v.scroll(400, { observe: false }); } catch (e) { scrollErr = String(e.message || e); }
v = await v.select("e5", "East", { observe: false });
v = await v.click("e6", { observe: false });
const exp = await v.expect("Saved OK");
return { textErr, roleErr, pressErr, scrollErr, ok: Boolean(exp && exp.text && exp.text.includes("Saved OK")) };
`)
	valStr := string(out.Value)
	if !strings.Contains(valStr, `"ok":true`) {
		t.Fatalf("expected auto-observe v.expect to succeed, got %s", valStr)
	}
	if !strings.Contains(valStr, "Snapshot was skipped") || !strings.Contains(valStr, "direct ref") || !strings.Contains(valStr, "press") || !strings.Contains(valStr, "scroll") {
		t.Fatalf("missing safety guard errors in %s", valStr)
	}
	// Only 1 snapshot (triggered by v.expect) — 0 intermediate snapshots during type/select/click!
	if snapshots != 1 {
		t.Fatalf("expected exactly 1 snapshot (from v.expect auto-observe), got %d calls=%v", snapshots, calls)
	}
	joined := strings.Join(calls, "\n")
	if !strings.Contains(joined, `"scope":"none"`) {
		t.Fatalf("expected scope:none on skipped calls, got:\n%s", joined)
	}

	// 2. Bot wall / navigation redirect aborts immediately with 0 post-redirect dispatches.
	var botCalls int
	rBot := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		switch c.Method {
		case "navigate":
			return json.RawMessage(initialSnap), nil
		case "click":
			botCalls++
			return json.RawMessage(`{"content":[{"type":"text","text":"### Page\n- Page URL: https://example.com/captcha"}],"_meta":{"pageURL":"https://example.com/captcha","snapshotAutoUpgraded":true,"navGeneration":2,"bot_wall":{"detected":true,"family":"captcha"}}}`), nil
		case "type":
			botCalls++
			return json.RawMessage(finalSnap), nil
		default:
			return json.RawMessage(initialSnap), nil
		}
	}, Limits{})
	rBot.opts.Features = map[string]bool{"browser_fast": true}
	_, err := rBot.Exec(t.Context(), t.Context(), `
let v = await ui.page("https://example.com/form");
v = await v.click("e6", { observe: false });
v = await v.type("e4", "must-not-run", { observe: false });
return true;
`)
	if err == nil || !strings.Contains(err.Error(), "COMPUTER_BOT_WALL") {
		t.Fatalf("expected COMPUTER_BOT_WALL abort on redirect, got err=%v", err)
	}
	if botCalls != 1 {
		t.Fatalf("expected 0 dispatches after bot_wall redirect (total calls=1), got %d", botCalls)
	}

	// 3. Rollback flag browser_fast=false disables scope:none and always captures normal snapshot.
	var offCalls []string
	rOff := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		offCalls = append(offCalls, c.Method+":"+string(c.Arguments))
		return json.RawMessage(initialSnap), nil
	}, Limits{})
	rOff.opts.Features = map[string]bool{"browser_fast": false}
	outOff := execute(t, rOff, `
let v = await ui.page("https://example.com/form");
v = await v.click("e6", { observe: false });
return { skipped: Boolean(v.snapshotSkipped), hasText: v.text.includes("Save") };
`)
	if !strings.Contains(string(outOff.Value), `"skipped":false`) || !strings.Contains(string(outOff.Value), `"hasText":true`) {
		t.Fatalf("rollback browser_fast=false failed: %s", outOff.Value)
	}
	if strings.Contains(strings.Join(offCalls, "\n"), `"scope":"none"`) {
		t.Fatalf("rollback browser_fast=false must not send scope:none: %v", offCalls)
	}
}

func TestQuickJSSaveReceiptAndMemoNamespacesAndHumanPageRejectsObserveFalse(t *testing.T) {
	t.Parallel()
	var seenNamespaces []string
	r := nodeRuntimeForPlatform(t, "darwin", func(_ context.Context, c Call) (json.RawMessage, error) {
		seenNamespaces = append(seenNamespaces, c.Namespace+"."+c.Method)
		switch c.Namespace {
		case "memo":
			return json.RawMessage(`{"ok":true}`), nil
		case "save_receipt":
			if c.Method == "mark" {
				return json.RawMessage(`{"ok":true}`), nil
			}
			return json.RawMessage(`{"verified":true,"size_bytes":42}`), nil
		default:
			return json.RawMessage(`{"content":[{"type":"text","text":"ok"}]}`), nil
		}
	}, Limits{})
	r.opts.Features = map[string]bool{"mask": true, "save_v2": true, "browser_fast": true}

	out := execute(t, r, `
const m = await ui.memo("total", 5192);
let humanRejected = false;
try {
  await ui.humanPage("https://example.com", { observe: false });
} catch (e) {
  humanRejected = String(e).includes("observe: false");
}
return { m, humanRejected };
`)
	if !strings.Contains(string(out.Value), `"humanRejected":true`) {
		t.Fatalf("expected humanPage({observe:false}) to reject, got %s", out.Value)
	}
	if !strings.Contains(strings.Join(seenNamespaces, ","), "memo.set") {
		t.Fatalf("expected real QuickJS runtime to dispatch memo.set, got %v", seenNamespaces)
	}
}
