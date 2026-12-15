package localtools

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func paceFixture(t *testing.T) (*Manager, *cuaSession) {
	t.Helper()
	pause := agentChromePause
	agentChromePause = func() time.Duration { return 0 }
	t.Cleanup(func() { agentChromePause = pause })
	m := &Manager{options: Options{StateDirectory: t.TempDir()}}
	return m, &cuaSession{op: &operation{manager: m}}
}

func TestAgentChromePaceCountsInputsAndStopsAfterAReportedCheck(t *testing.T) {
	m, c := paceFixture(t)
	if left, err := c.paceAgentChrome(context.Background(), 1); err != nil || left != agentChromeTaskInputs-1 {
		t.Fatalf("left %d, err %v", left, err)
	}
	if record := m.loadPace(time.Now()); record.Inputs != 1 || c.op.chromeInputs != 1 {
		t.Fatalf("record %+v, task %d", record, c.op.chromeInputs)
	}
	// A script's inputs count from its call log, failed ones included.
	c.countScriptInputs(json.RawMessage(`{"structuredContent":{"calls":[{"op":"click","ok":true},{"op":"get_window_state","ok":true},{"op":"set_value","ok":false}]}}`))
	if record := m.loadPace(time.Now()); record.Inputs != 3 || c.op.chromeInputs != 3 {
		t.Fatalf("record %+v, task %d", record, c.op.chromeInputs)
	}
	// An item that cannot be viewed only skips that item.
	if _, err := c.reportBlocker(json.RawMessage(`{"kind":"content_unavailable","url":"https://www.example.com/p/1"}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := c.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	if _, err := c.reportBlocker(json.RawMessage(`{"kind":"captcha","url":"https://www.example.com/p/2"}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := c.paceAgentChrome(context.Background(), 1); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_BLOCKED") {
		t.Fatalf("got %v", err)
	}
	// A captcha stops only its own task.
	other := &cuaSession{op: &operation{manager: m}}
	if _, err := other.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	if _, err := c.reportBlocker(json.RawMessage(`{"kind":"guess","url":"https://www.example.com/"}`)); err == nil {
		t.Fatal("an unknown kind was accepted")
	}
	if _, err := c.reportBlocker(json.RawMessage(`{"kind":"captcha","url":"about:blank"}`)); err == nil {
		t.Fatal("a blocker without a web address was accepted")
	}
}

func TestAgentChromePaceKeepsEveryTaskOffARateLimitedSite(t *testing.T) {
	m, c := paceFixture(t)
	if _, err := c.reportBlocker(json.RawMessage(`{"kind":"rate_limited","url":"https://edith.example.com/feed"}`)); err != nil {
		t.Fatal(err)
	}
	// Another task on the same site, on any of its hosts, is held.
	same := &cuaSession{op: &operation{manager: m}}
	same.op.addChromeSites([]string{siteOf("https://www.example.com/")})
	if _, err := same.paceAgentChrome(context.Background(), 1); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_COOLDOWN") {
		t.Fatalf("got %v", err)
	}
	// A task that opened no URL may be on that site, so it is held too.
	unknown := &cuaSession{op: &operation{manager: m}}
	if _, err := unknown.paceAgentChrome(context.Background(), 1); !strings.Contains(fmt.Sprint(err), "COMPUTER_SITE_COOLDOWN") {
		t.Fatalf("got %v", err)
	}
	// A task on another site goes on.
	elsewhere := &cuaSession{op: &operation{manager: m}}
	elsewhere.op.addChromeSites([]string{siteOf("https://shop.example.org/")})
	if _, err := elsewhere.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	if err := m.coolingSite([]string{"example.com"}); err == nil {
		t.Fatal("launch on the cooling site was allowed")
	}
}

func TestTakeoverPacesOnlyTheRequestedOrObservedSite(t *testing.T) {
	dir := t.TempDir()
	m := laneManager(t, dir)
	m.options.StateDirectory = dir
	m.takeover = &takeoverBridge{}
	if err := m.savePace(paceRecord{Day: time.Now().Format(time.DateOnly), Cooldowns: map[string]time.Time{"example.net": time.Now().Add(time.Minute)}}); err != nil {
		t.Fatal(err)
	}
	op := agentBrowserOp(t, m, "agent")
	op.pages.url = "https://www.example.net/"
	if _, err := op.browserCall(t.Context(), "browser_click", json.RawMessage(`{}`)); !errors.Is(err, errBrowserSiteCooldown) {
		t.Fatalf("expected cooldown for the current site, got %v", err)
	}
	if _, err := op.browserCall(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://example.org/"}`)); err != nil {
		t.Fatalf("navigation to unrelated site blocked: %v", err)
	}
	if _, err := op.browserCall(t.Context(), "browser_tabs", json.RawMessage(`{"action":"new","url":"https://example.org/"}`)); err != nil {
		t.Fatalf("opening unrelated site in a new tab blocked: %v", err)
	}
	op.pages.url = "https://example.org/"
	if _, err := op.browserCall(t.Context(), "browser_click", json.RawMessage(`{}`)); err != nil {
		t.Fatalf("input on unrelated site blocked: %v", err)
	}
	if op.chromeInputs != 3 || len(op.chromeSites) != 0 {
		t.Fatalf("expected three admitted inputs and no desktop browser sites, got %d, %v", op.chromeInputs, op.chromeSites)
	}
}

func TestAgentChromePaceRefusesPastTheBudgets(t *testing.T) {
	m, c := paceFixture(t)
	c.op.chromeInputs = agentChromeTaskInputs
	if _, err := c.paceAgentChrome(context.Background(), 1); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_INPUT_BUDGET") {
		t.Fatalf("got %v", err)
	}
	if err := m.savePace(paceRecord{Day: time.Now().Format(time.DateOnly), Inputs: agentChromeDailyInputs}); err != nil {
		t.Fatal(err)
	}
	other := &cuaSession{op: &operation{manager: m}}
	if _, err := other.paceAgentChrome(context.Background(), 0); !strings.Contains(err.Error(), "COMPUTER_INPUT_BUDGET") {
		t.Fatalf("got %v", err)
	}
	// A new day starts a new count.
	if err := m.savePace(paceRecord{Day: "2000-01-01", Inputs: agentChromeDailyInputs}); err != nil {
		t.Fatal(err)
	}
	if _, err := other.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
}

func TestAgentChromePaceWaitsBetweenInputs(t *testing.T) {
	_, c := paceFixture(t)
	agentChromePause = func() time.Duration { return 150 * time.Millisecond }
	if _, err := c.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	if _, err := c.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(started); waited < 100*time.Millisecond {
		t.Fatalf("waited only %v", waited)
	}
}

func TestAgentChromePaceWaitsAfterFinishAndAppliesBurstBreather(t *testing.T) {
	m, c := paceFixture(t)
	origBurst := agentChromeBurstPause
	t.Cleanup(func() { agentChromeBurstPause = origBurst })
	agentChromePause = func() time.Duration { return 60 * time.Millisecond }
	agentChromeBurstPause = func() time.Duration { return 120 * time.Millisecond }

	// Simulate an action that took longer than the base pause: calling
	// finishAgentChromeInput when the action completes must make the next
	// input wait a full base pause rather than 0ms.
	if _, err := c.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	time.Sleep(80 * time.Millisecond)
	c.op.finishAgentChromeInput()
	started := time.Now()
	if _, err := c.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(started); waited < 40*time.Millisecond {
		t.Fatalf("next input after finishAgentChromeInput waited only %v, want >= 40ms", waited)
	}

	// Fill the sliding window up to agentChromeBurstInputs, then verify the
	// next input triggers the extra burst breather.
	m.paceMu.Lock()
	now := time.Now()
	m.paceWindow = make([]time.Time, agentChromeBurstInputs)
	for i := range m.paceWindow {
		m.paceWindow[i] = now
	}
	m.paceLast = now
	m.paceMu.Unlock()

	burstStart := time.Now()
	if _, err := c.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	if waited := time.Since(burstStart); waited < 140*time.Millisecond {
		t.Fatalf("burst input waited only %v, want base+burst >= 140ms", waited)
	}
}

func TestAgentChromePaceDoesNotHoldPaceMutexAcrossSleep(t *testing.T) {
	m, c := paceFixture(t)
	origSleep := paceSleep
	t.Cleanup(func() { paceSleep = origSleep })
	agentChromePause = func() time.Duration { return time.Second }

	entered := make(chan struct{})
	release := make(chan struct{})
	paceSleep = func(ctx context.Context, _ time.Duration) error {
		close(entered)
		select {
		case <-release:
			return nil
		case <-ctx.Done():
			return ctx.Err()
		}
	}

	if _, err := c.paceAgentChrome(context.Background(), 1); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := c.paceAgentChrome(context.Background(), 1)
		done <- err
	}()
	// Wait deterministically until the goroutine is parked inside paceSleep,
	// then verify a concurrent coolingSite check acquires m.paceMu without
	// blocking, and verify blocking the task while sleeping aborts on wake.
	<-entered
	if err := m.coolingSite([]string{"example.com"}); err != nil {
		t.Fatalf("unexpected coolingSite error: %v", err)
	}
	if _, err := c.reportBlocker(json.RawMessage(`{"kind":"captcha","url":"https://www.xiaohongshu.com/website-login/captcha"}`)); err != nil {
		t.Fatalf("reportBlocker while sleeping failed: %v", err)
	}
	close(release)
	if err := <-done; !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_BLOCKED") {
		t.Fatalf("waking paced call after reportBlocker = %v, want COMPUTER_SITE_BLOCKED", err)
	}
}

func TestAnnotateAgentBrowserBotWallHaltsBlindLoopAndIgnoresWebContent(t *testing.T) {
	_, c := paceFixture(t)
	c.holdAgentChromeWindow(74756, 14135, 1, "Explore")

	// 1a. Structured elements with ONLY in_web_content=true challenge URL and
	//     flat tree_markdown (no preceding chrome address bar) must NOT fall
	//     through to markdown and must NOT trigger.
	elementsInWebOnly, _ := json.Marshal(map[string]any{
		"structuredContent": map[string]any{
			"elements": []map[string]any{
				{"element_index": 5, "role": "AXTextField", "value": "https://www.xiaohongshu.com/website-login/error?httpStatus=461", "in_web_content": true},
			},
			"tree_markdown": "- [5] AXTextField \"Search\" = \"https://www.xiaohongshu.com/website-login/error?httpStatus=461\"",
		},
		"content": []map[string]string{{"type": "text", "text": "- [5] AXTextField \"Search\" = \"https://www.xiaohongshu.com/website-login/error?httpStatus=461\""}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), elementsInWebOnly, true); string(got) != string(elementsInWebOnly) {
		t.Fatalf("in_web_content elements fell through to flat markdown: %s", got)
	}

	// 1b. Query-filtered markdown-only read (no elements, no AXWebArea parent)
	//     must NOT trigger on matching in-page fields.
	queryMarkdownOnly, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{
			"type": "text",
			"text": "window snapshot\n- [9] Edit \"URL\" = \"https://www.xiaohongshu.com/website-login/captcha\"",
		}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), queryMarkdownOnly, true); string(got) != string(queryMarkdownOnly) {
		t.Fatalf("query-filtered markdown-only read falsely triggered bot wall: %s", got)
	}

	// 1c. Full markdown-only tree with AXWebArea and NO preceding address bar
	//     must NOT trigger on an in-page AXTextField inside AXWebArea.
	webAreaOnly, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{
			"type": "text",
			"text": "- [1] AXWebArea\n  - [2] AXTextField \"Quote\" = \"https://www.xiaohongshu.com/website-login/captcha\"",
		}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), webAreaOnly, false); string(got) != string(webAreaOnly) {
		t.Fatalf("AXWebArea descendant falsely triggered bot wall: %s", got)
	}

	// 2. Full read learns chrome address-bar index [1] on /explore without
	//    blocking, then delta diffs honor only +/~ rows matching index [1].
	fullExplore, _ := json.Marshal(map[string]any{
		"structuredContent": map[string]any{
			"elements": []map[string]any{
				{"element_index": 1, "role": "AXTextField", "value": "www.xiaohongshu.com/explore", "in_web_content": false},
				{"element_index": 42, "role": "AXTextField", "value": "https://www.xiaohongshu.com/website-login/captcha", "in_web_content": true},
			},
		},
		"content": []map[string]string{{"type": "text", "text": "window tree"}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), fullExplore, false); string(got) != string(fullExplore) {
		t.Fatalf("normal explore page triggered bot wall: %s", got)
	}

	// 2a. Leaving a solved challenge in a diff (- [1] captcha, + [1] explore)
	//     must ignore the removed row and NOT falsely halt.
	diffLeavingChallenge, _ := json.Marshal(map[string]any{
		"structuredContent": map[string]any{
			"since_status": "diff",
			"tree_diff": "since s00000001:\n" +
				"- [1] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/website-login/captcha\"\n" +
				"+ [1] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/explore\"",
		},
		"content": []map[string]string{{"type": "text", "text": "since s00000001:\n- [1] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/website-login/captcha\"\n+ [1] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/explore\""}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), diffLeavingChallenge, false); string(got) != string(diffLeavingChallenge) {
		t.Fatalf("removed challenge row in diff falsely halted task: %s", got)
	}

	// 2b. Flat in-page + [42] row in a diff whose index != chrome addrIdx [1]
	//     must NOT trigger even though AXWebArea parent is absent from diffs.
	diffInPageAdded, _ := json.Marshal(map[string]any{
		"structuredContent": map[string]any{
			"since_status": "diff",
			"tree_diff":    "since s00000002:\n+ [42] AXTextField \"Note\" = \"https://www.xiaohongshu.com/website-login/captcha\"",
		},
		"content": []map[string]string{{"type": "text", "text": "since s00000002:\n+ [42] AXTextField \"Note\" = \"https://www.xiaohongshu.com/website-login/captcha\""}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), diffInPageAdded, false); string(got) != string(diffInPageAdded) {
		t.Fatalf("in-page diff row with non-chrome index falsely halted task: %s", got)
	}

	// 2c. Reindexed diff clears recorded addrIdx so a subsequent flat diff + [1]
	//     does not guess until a fresh full read records the new index.
	diffReindexed, _ := json.Marshal(map[string]any{
		"structuredContent": map[string]any{
			"since_status": "reindexed",
			"tree_diff":    "reindexed: + [1] AXTextField \"InPage\" = \"https://www.xiaohongshu.com/website-login/captcha\"",
		},
		"content": []map[string]string{{"type": "text", "text": "reindexed: + [1] AXTextField \"InPage\" = \"https://www.xiaohongshu.com/website-login/captcha\""}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), diffReindexed, false); string(got) != string(diffReindexed) {
		t.Fatalf("reindexed diff falsely triggered bot wall: %s", got)
	}
	diffAfterReindex, _ := json.Marshal(map[string]any{
		"structuredContent": map[string]any{
			"since_status": "diff",
			"tree_diff":    "since s00000003:\n+ [1] AXTextField \"InPage\" = \"https://www.xiaohongshu.com/website-login/captcha\"",
		},
		"content": []map[string]string{{"type": "text", "text": "since s00000003:\n+ [1] AXTextField \"InPage\" = \"https://www.xiaohongshu.com/website-login/captcha\""}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), diffAfterReindex, false); string(got) != string(diffAfterReindex) {
		t.Fatalf("diff after reindex used stale addrIdx: %s", got)
	}

	// 2c-bis. A fresh non-diff query-filtered read (or truncated full read
	//         without a chrome address bar) replaces cua-driver's latest
	//         snapshot and must clear stale addrIdx so a subsequent diff
	//         reusing index [1] for an in-page input does not falsely halt.
	_ = c.annotateAgentBrowserBotWall(float64(74756), float64(14135), fullExplore, false)
	_ = c.annotateAgentBrowserBotWall(float64(74756), float64(14135), queryMarkdownOnly, true)
	diffAfterQuery, _ := json.Marshal(map[string]any{
		"structuredContent": map[string]any{
			"since_status": "diff",
			"tree_diff":    "since s00000003b:\n+ [1] AXTextField \"InPage\" = \"https://www.xiaohongshu.com/website-login/captcha\"",
		},
		"content": []map[string]string{{"type": "text", "text": "since s00000003b:\n+ [1] AXTextField \"InPage\" = \"https://www.xiaohongshu.com/website-login/captcha\""}},
	})
	if got := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), diffAfterQuery, false); string(got) != string(diffAfterQuery) {
		t.Fatalf("diff after query-filtered read used stale addrIdx: %s", got)
	}

	// 2d. Re-learn addrIdx [1] from a full read, then redirect via diff
	//     (- [1] /explore, + [1] /website-login/error?httpStatus=461&errorCode=300012):
	//     must ignore removed - [1], detect + [1], recommend rate_limited, and halt.
	_ = c.annotateAgentBrowserBotWall(float64(74756), float64(14135), fullExplore, false)
	diffRedirectError, _ := json.Marshal(map[string]any{
		"structuredContent": map[string]any{
			"since_status": "diff",
			"tree_diff": "since s00000004:\n" +
				"- [1] AXTextField \"Address and search bar\" = \"www.xiaohongshu.com/explore\"\n" +
				"+ [1] AXTextField \"Address and search bar\" = \"www.xiaohongshu.com/website-login/error?httpStatus=461&errorCode=300012\"",
		},
		"content": []map[string]string{{"type": "text", "text": "since s00000004:\n- [1] AXTextField \"Address and search bar\" = \"www.xiaohongshu.com/explore\"\n+ [1] AXTextField \"Address and search bar\" = \"www.xiaohongshu.com/website-login/error?httpStatus=461&errorCode=300012\""}},
	})
	annotated := c.annotateAgentBrowserBotWall(float64(74756), float64(14135), diffRedirectError, false)
	var reply struct {
		Meta struct {
			BotWall *botWallSignal `json:"bot_wall"`
		} `json:"_meta"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(annotated, &reply); err != nil {
		t.Fatal(err)
	}
	if reply.Meta.BotWall == nil || !reply.Meta.BotWall.Detected ||
		reply.Meta.BotWall.Family != "xiaohongshu_verify" ||
		reply.Meta.BotWall.Channel != botWallChannelAgentBrowser ||
		reply.Meta.BotWall.RecommendedAction != "report_blocker" {
		t.Fatalf("unexpected agent_browser bot_wall meta on diff redirect: %+v", reply.Meta.BotWall)
	}
	if len(reply.Content) != 2 ||
		!strings.Contains(reply.Content[1].Text, "COMPUTER_BOT_WALL") ||
		!strings.Contains(reply.Content[1].Text, `"rate_limited"`) {
		t.Fatalf("expected COMPUTER_BOT_WALL rate_limited hint, got %+v", reply.Content)
	}
	if _, err := c.paceAgentChrome(context.Background(), 1); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_BLOCKED") {
		t.Fatalf("expected subsequent blind input to be blocked with COMPUTER_SITE_BLOCKED, got %v", err)
	}

	// 3. Full markdown-only readback (without elements array) still catches
	//    captcha in chrome address bar outside AXWebArea.
	_, c2 := paceFixture(t)
	c2.holdAgentChromeWindow(74756, 14135, 1, "Verify")
	markdownOnly, _ := json.Marshal(map[string]any{
		"content": []map[string]string{{
			"type": "text",
			"text": "window snapshot\n- [1] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/website-login/captcha?redirectPath=https://www.xiaohongshu.com/explore\"\n- [2] AXWebArea",
		}},
	})
	annotated2 := c2.annotateAgentBrowserBotWall(float64(74756), float64(14135), markdownOnly, false)
	var reply2 struct {
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(annotated2, &reply2); err != nil {
		t.Fatal(err)
	}
	if len(reply2.Content) != 2 || !strings.Contains(reply2.Content[1].Text, "COMPUTER_BOT_WALL") || !strings.Contains(reply2.Content[1].Text, `"captcha"`) {
		t.Fatalf("markdown-only address bar captcha was not detected: %+v", reply2.Content)
	}
	if _, err := c2.paceAgentChrome(context.Background(), 1); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_BLOCKED") {
		t.Fatalf("markdown-only detection did not halt subsequent input: %v", err)
	}
}

func newPipeCuaClient(t *testing.T, handler func(tool string, args map[string]any) map[string]any) *mcpClient {
	t.Helper()
	clientEnd, driverEnd := net.Pipe()
	client := &mcpClient{stdin: clientEnd, stdout: clientEnd, done: make(chan struct{}), pending: map[uint64]chan rpcReply{}, writeSlot: make(chan struct{}, 1)}
	go client.read()
	t.Cleanup(func() { _ = driverEnd.Close(); _ = clientEnd.Close(); <-client.done })
	go func() {
		dec, enc := json.NewDecoder(driverEnd), json.NewEncoder(driverEnd)
		for {
			var req struct {
				ID     uint64
				Params struct {
					Name      string
					Arguments map[string]any
				}
			}
			if dec.Decode(&req) != nil {
				return
			}
			reply := handler(req.Params.Name, req.Params.Arguments)
			if enc.Encode(map[string]any{"id": req.ID, "result": reply}) != nil {
				return
			}
		}
	}()
	return client
}

func TestWithWindowStateMultiLineReindexedRedirectDetectsBotWall(t *testing.T) {
	shortenForTest(t, &windowViewDelay, 0)
	_, c := paceFixture(t)
	var readCalls atomic.Int32
	c.client = newPipeCuaClient(t, func(tool string, args map[string]any) map[string]any {
		if tool != "get_window_state" {
			return map[string]any{"content": []any{}}
		}
		if args["since"] == "latest" {
			readCalls.Add(1)
			return map[string]any{
				"content": []any{map[string]any{
					"type": "text",
					"text": "window_id=14135 pid=74756 snapshot_id=s02 since_status=diff\nsince s01:\nreindexed: 2 elements changed",
				}},
				"structuredContent": map[string]any{
					"snapshot_id":  "s02",
					"pid":          74756,
					"window_id":    14135,
					"since":        "s01",
					"since_status": "diff",
					"tree_diff":    "since s01:\nreindexed: 2 elements changed",
				},
			}
		}
		readCalls.Add(1)
		return map[string]any{
			"content": []any{map[string]any{
				"type": "text",
				"text": "window_id=14135 pid=74756 snapshot_id=s03\n- [1] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/website-login/error?httpStatus=461&errorCode=300012\"\n- [2] AXWebArea",
			}},
			"structuredContent": map[string]any{
				"snapshot_id":   "s03",
				"pid":           74756,
				"window_id":     14135,
				"tree_markdown": "- [1] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/website-login/error?httpStatus=461&errorCode=300012\"\n- [2] AXWebArea",
			},
		}
	})
	var gen atomic.Uint64
	snaps := newSnapshotRows(&gen)
	snaps.record(windowRead{Snapshot: "s01", PID: 74756, Window: 14135, Tree: "- [1] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/explore\""})
	c.snapshots = snaps
	c.holdAgentChromeWindow(74756, 14135, 1, "Explore")
	c.setAgentChromeAddrIdx(float64(74756), float64(14135), "1")

	combined, _, _ := c.withWindowState(t.Context(), "click", map[string]any{"pid": 74756.0, "window_id": 14135.0, "session": "s"}, json.RawMessage(`{"content":[{"type":"text","text":"clicked"}]}`), "")
	if readCalls.Load() != 2 {
		t.Fatalf("expected delta reindexed + full fallback (2 reads), got %d", readCalls.Load())
	}
	var parsed struct {
		Meta struct {
			BotWall *botWallSignal `json:"bot_wall"`
		} `json:"_meta"`
		Content []struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(combined, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Meta.BotWall == nil || parsed.Meta.BotWall.Family != "xiaohongshu_verify" || parsed.Meta.BotWall.Channel != botWallChannelAgentBrowser {
		t.Fatalf("expected bot_wall meta after multi-line reindexed fallback, got %+v", parsed.Meta.BotWall)
	}
	foundHint := false
	for _, part := range parsed.Content {
		if strings.Contains(part.Text, "COMPUTER_BOT_WALL") && strings.Contains(part.Text, `"rate_limited"`) {
			foundHint = true
			break
		}
	}
	if !foundHint {
		t.Fatalf("expected COMPUTER_BOT_WALL rate_limited note in combined output, got %+v", parsed.Content)
	}
	if _, err := c.paceAgentChrome(context.Background(), 1); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_BLOCKED") {
		t.Fatalf("expected task inputs to be halted after multi-line reindexed redirect, got %v", err)
	}
}

func TestRecordAgentChromeTabsDetectsBotWallAndAvoidsDuplicateAnnotation(t *testing.T) {
	shortenForTest(t, &inputSettle, 0)
	_, c := paceFixture(t)
	tree := "- [1] AXRadioButton \"Security\"\n  - [2] AXButton \"Close\" [actions=[press]]\n- [3] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/website-login/error?httpStatus=461&errorCode=300012\"\n- [4] AXWebArea"
	c.client = newPipeCuaClient(t, func(tool string, _ map[string]any) map[string]any {
		return map[string]any{
			"content": []any{map[string]any{"type": "text", "text": tree}},
			"structuredContent": map[string]any{
				"window_title":  "Security",
				"tree_markdown": tree,
			},
		}
	})
	c.holdAgentChromeWindow(74756, 14135, 1, "Explore")
	c.setAgentChromeAddrIdx(float64(74756), float64(14135), "1")

	note, sig, hint := c.recordAgentChromeTabs(t.Context(), float64(74756), float64(14135), false)
	if !strings.Contains(note, "Security") {
		t.Fatalf("expected title change note, got %q", note)
	}
	if sig == nil || sig.Family != "xiaohongshu_verify" || !strings.Contains(hint, "COMPUTER_BOT_WALL") {
		t.Fatalf("recordAgentChromeTabs missed redirect bot wall: sig=%+v hint=%q", sig, hint)
	}
	if _, err := c.paceAgentChrome(context.Background(), 1); !errors.Is(err, errNotSent) || !strings.Contains(err.Error(), "COMPUTER_SITE_BLOCKED") {
		t.Fatalf("recordAgentChromeTabs did not halt subsequent inputs: %v", err)
	}
	// Bounded max_depth settle read records the chrome address-bar index ("3")
	// from cua-driver's latest snapshot so a delayed redirect diff still matches.
	_, _, held, _ := c.agentChromeTabWindow(float64(74756), float64(14135))
	if held.addrIdx != "3" {
		t.Fatalf("expected tab-settle read to record addrIdx \"3\", got %q", held.addrIdx)
	}
	// Idempotent attachment on both normal and isError:true replies (e.g. a
	// run_script whose waitFor timed out after redirecting to a bot wall).
	base := json.RawMessage(`{"content":[{"type":"text","text":"script done"}]}`)
	once := attachBotWallResult(base, sig, hint)
	twice := attachBotWallResult(once, sig, hint)
	if string(twice) != string(once) {
		t.Fatalf("attachBotWallResult duplicated annotation:\nonce:  %s\ntwice: %s", once, twice)
	}
	errReply := json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"waitFor timed out"}]}`)
	errAttached := attachBotWallResult(errReply, sig, hint)
	if !strings.Contains(string(errAttached), "COMPUTER_BOT_WALL") || !strings.Contains(string(errAttached), `"xiaohongshu_verify"`) {
		t.Fatalf("attachBotWallResult dropped annotation on isError:true reply: %s", errAttached)
	}
}

func TestCheckAgentChromeTabsRefusesInputOnTitleChangeBotWallRedirect(t *testing.T) {
	_, c := paceFixture(t)
	tree := "- [1] AXRadioButton \"Security\"\n  - [2] AXButton \"Close\" [actions=[press]]\n- [7] AXTextField \"Address and search bar\" = \"https://www.xiaohongshu.com/website-login/error?httpStatus=461&errorCode=300012\"\n- [8] AXWebArea"
	c.client = newPipeCuaClient(t, func(tool string, _ map[string]any) map[string]any {
		if tool == "list_windows" {
			return map[string]any{
				"structuredContent": map[string]any{
					"windows": []map[string]any{{"window_id": 14135, "pid": 74756, "title": "Security"}},
				},
			}
		}
		return map[string]any{
			"content": []any{map[string]any{"type": "text", "text": tree}},
			"structuredContent": map[string]any{
				"window_title":  "Security",
				"tree_markdown": tree,
			},
		}
	})
	c.holdAgentChromeWindow(74756, 14135, 1, "Explore")
	c.setAgentChromeAddrIdx(float64(74756), float64(14135), "1")

	err := c.checkAgentChromeTabs(t.Context(), float64(74756), float64(14135))
	if !errors.Is(err, errNotSent) || !strings.Contains(fmt.Sprint(err), "COMPUTER_BOT_WALL") || !strings.Contains(fmt.Sprint(err), `"rate_limited"`) {
		t.Fatalf("checkAgentChromeTabs on title-change redirect = %v, want COMPUTER_BOT_WALL + errNotSent", err)
	}
	if _, paceErr := c.paceAgentChrome(context.Background(), 1); !errors.Is(paceErr, errNotSent) || !strings.Contains(paceErr.Error(), "COMPUTER_SITE_BLOCKED") {
		t.Fatalf("expected subsequent inputs to be blocked after checkAgentChromeTabs bot wall, got %v", paceErr)
	}

	// Truncated tab-settle read without chrome address bar still clears stale addrIdx.
	shortenForTest(t, &inputSettle, 0)
	_, cTrunc := paceFixture(t)
	cTrunc.client = newPipeCuaClient(t, func(_ string, _ map[string]any) map[string]any {
		return map[string]any{
			"content": []any{map[string]any{"type": "text", "text": "- [1] AXWebArea\n  - [2] AXStaticText \"Cut\""}},
			"structuredContent": map[string]any{
				"window_title":  "Explore",
				"tree_markdown": "- [1] AXWebArea\n  - [2] AXStaticText \"Cut\"",
				"truncated":     true,
			},
		}
	})
	cTrunc.holdAgentChromeWindow(74756, 14135, 1, "Explore")
	cTrunc.setAgentChromeAddrIdx(float64(74756), float64(14135), "1")
	_, _, _ = cTrunc.recordAgentChromeTabs(t.Context(), float64(74756), float64(14135), false)
	_, _, heldTrunc, _ := cTrunc.agentChromeTabWindow(float64(74756), float64(14135))
	if heldTrunc.addrIdx != "" {
		t.Fatalf("expected truncated tab-settle read to clear stale addrIdx, got %q", heldTrunc.addrIdx)
	}
}

func TestBrowserToolsStayOffOnlyTheSitesOfTheComputersChrome(t *testing.T) {
	m, c := paceFixture(t)
	navigate := func(op *operation, address string) error {
		return op.refuseBrowserOnChromeSite("browser_navigate", json.RawMessage(`{"url":"`+address+`"}`))
	}
	c.op.addChromeSites([]string{siteOf("https://www.example.com/")})
	if err := navigate(c.op, "https://m.example.com/note/1"); err == nil || !strings.Contains(err.Error(), "COMPUTER_BROWSER_REFUSED") {
		t.Fatalf("got %v", err)
	}
	if err := navigate(c.op, "https://docs.example.org/"); err != nil {
		t.Fatal(err)
	}
	if err := c.op.refuseBrowserOnChromeSite("browser_snapshot", json.RawMessage(`{}`)); err != nil {
		t.Fatal(err)
	}
	// Nor may the task open that site in another app, such as the user's Chrome.
	if err := c.op.refuseOtherBrowserOnChromeSite([]string{"https://www.example.com/feed"}); !errors.Is(err, errNotSent) {
		t.Fatalf("got %v", err)
	}
	if err := c.op.refuseOtherBrowserOnChromeSite([]string{"https://docs.example.org/", "/tmp/file.txt"}); err != nil {
		t.Fatal(err)
	}
	// A site in its cooldown is off the browser tools for every task.
	if err := m.savePace(paceRecord{Day: time.Now().Format(time.DateOnly), Cooldowns: map[string]time.Time{"example.net": time.Now().Add(time.Minute)}}); err != nil {
		t.Fatal(err)
	}
	other := &operation{manager: m}
	if err := navigate(other, "https://www.example.net/"); err == nil || !strings.Contains(err.Error(), "COMPUTER_SITE_COOLDOWN") {
		t.Fatalf("got %v", err)
	}
}

func TestSiteOfTakesTheRegistrableDomain(t *testing.T) {
	for address, want := range map[string]string{
		"https://www.Example.co.uk/a": "example.co.uk",
		"http://127.0.0.1:8766/s/x":   "127.0.0.1",
		"http://localhost:3000/":      "localhost",
		"about:blank":                 "",
		"not a url":                   "",
	} {
		if got := siteOf(address); got != want {
			t.Errorf("siteOf(%q) = %q, want %q", address, got, want)
		}
	}
}
