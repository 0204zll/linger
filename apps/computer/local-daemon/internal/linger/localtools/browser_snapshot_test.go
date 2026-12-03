package localtools

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

func TestBrowserActionResultCarriesItsSnapshot(t *testing.T) {
	workspace := t.TempDir()
	output := filepath.Join(workspace, ".linger", "browser-output", "b87d595fb668b3ba")
	if err := os.MkdirAll(output, 0o700); err != nil {
		t.Fatal(err)
	}
	write := func(name, text string) string {
		path := filepath.Join(output, name)
		if err := os.WriteFile(path, []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	saved := write("page-1.yml", "- button \"Organize\" [ref=e19]\n")
	other := write("page-2.yml", "other page\n")
	// Real files behind the links that point outside this directory.
	outside := []string{filepath.Join(workspace, ".linger", "browser-output", "0000000000000000", "page-2.yml"), filepath.Join(workspace, ".linger", "page.yml")}
	for _, path := range outside {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("outside\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	secret := filepath.Join(t.TempDir(), "secret.yml")
	link := filepath.Join(output, "page-3.yml")
	// On Windows a standard user can supply a one-use fixture: create a private
	// directory and secret.yml containing "secret\n", then have an administrator
	// create prepared-link.yml pointing to secret.yml. Set this variable to the
	// directory; the test moves the link into its own disposable workspace.
	if runtime.GOOS == "windows" && os.Getenv("LINGER_TEST_BROWSER_LINK_ROOT") != "" {
		root := os.Getenv("LINGER_TEST_BROWSER_LINK_ROOT")
		secret = filepath.Join(root, "secret.yml")
		prepared := filepath.Join(root, "prepared-link.yml")
		info, err := os.Lstat(prepared)
		if err != nil || info.Mode()&os.ModeSymlink == 0 {
			t.Fatalf("fixture link: %v", err)
		}
		resolved, err := filepath.EvalSymlinks(prepared)
		if err != nil || !strings.EqualFold(resolved, secret) {
			t.Fatalf("fixture target=%q err=%v", resolved, err)
		}
		if err := os.Rename(prepared, link); err != nil {
			t.Fatal(err)
		}
	} else {
		if err := os.WriteFile(secret, []byte("secret\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(secret, link); err != nil {
			t.Fatal(err)
		}
	}
	inline := func(text string) string {
		result, _ := json.Marshal(map[string]any{"content": []any{map[string]any{"type": "text", "text": text}}})
		var reply struct {
			Content []struct{ Text string } `json:"content"`
		}
		if err := json.Unmarshal(inlineSnapshot(result, workspace, output), &reply); err != nil {
			t.Fatal(err)
		}
		return reply.Content[0].Text
	}

	got := inline("### Ran Playwright code\n```js\nawait page.click();\n```\n### Snapshot\n- [Snapshot](.linger/browser-output/b87d595fb668b3ba/page-1.yml)")
	if !strings.HasSuffix(got, "### Snapshot\n```yaml\n- button \"Organize\" [ref=e19]\n```") {
		t.Fatalf("snapshot was not inlined: %q", got)
	}
	if _, err := os.Stat(saved); !os.IsNotExist(err) {
		t.Fatalf("the inlined snapshot file remains: %v", err)
	}
	// Only the link right under the Snapshot heading, to a regular file in
	// this Operation's directory, is replaced.
	for _, text := range []string{
		"### Result\n- [Snapshot](.linger/browser-output/b87d595fb668b3ba/page-2.yml)",
		"### Snapshot\n- [Snapshot](.linger/browser-output/0000000000000000/page-2.yml)",
		"### Snapshot\n- [Snapshot](.linger/browser-output/b87d595fb668b3ba/../../page.yml)",
		"### Snapshot\n- [Snapshot](.linger/browser-output/b87d595fb668b3ba/page-3.yml)",
	} {
		if got := inline(text); got != text {
			t.Fatalf("link changed: %q", got)
		}
	}
	for _, path := range append(outside, other) {
		if _, err := os.Stat(path); err != nil {
			t.Fatalf("a file behind a refused link was removed: %v", err)
		}
	}
	if data, err := os.ReadFile(secret); err != nil || string(data) != "secret\n" {
		t.Fatalf("linked target changed: %v", err)
	}
}

func TestDetectBotWallStructuredURLsAndIframes(t *testing.T) {
	positive := []struct {
		name     string
		pageURL  string
		snapshot string
		family   string
	}{
		{
			name:    "cloudflare challenge host",
			pageURL: "https://challenges.cloudflare.com/turnstile/v0/api.js",
			family:  "cloudflare",
		},
		{
			name:    "cloudflare challenge path",
			pageURL: "https://shop.example.com/cdn-cgi/challenge-platform/h/b/orchestrate/chl_page/v1",
			family:  "cloudflare",
		},
		{
			name:    "google sorry index",
			pageURL: "https://www.google.com/sorry/index?continue=https://www.google.com/search",
			family:  "google",
		},
		{
			name:    "google regional sorry path",
			pageURL: "https://www.google.co.uk/sorry/?q=test",
			family:  "google",
		},
		{
			name:    "datadome geo host",
			pageURL: "https://geo.captcha-delivery.com/captcha/?initialCid=abc",
			family:  "datadome",
		},
		{
			name:    "datadome apex host",
			pageURL: "https://captcha-delivery.com/interstitial",
			family:  "datadome",
		},
		{
			name:    "perimeterx host",
			pageURL: "https://captcha.px-cdn.net/PX1234/captcha.js",
			family:  "perimeterx",
		},
		{
			name:    "perimeterx path",
			pageURL: "https://tickets.example.com/px/captcha?uuid=1",
			family:  "perimeterx",
		},
		{
			name:    "akamai challenge path",
			pageURL: "https://retail.example.com/_sec/cp_challenge/ak-challenge-2-0.htm",
			family:  "akamai",
		},
		{
			name:    "cloudflare iframe url inside snapshot",
			pageURL: "https://shop.example.com/checkout",
			snapshot: "### Snapshot\n```yaml\n" +
				"- main [ref=e1]:\n" +
				"  - iframe [ref=e2]:\n" +
				"    - /url: https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile\n" +
				"```",
			family: "cloudflare",
		},
		{
			name:    "datadome inline iframe src",
			pageURL: "https://store.example.com/item/1",
			snapshot: "### Snapshot\n```yaml\n" +
				"- iframe \"Challenge\" [ref=e2] [src=\"https://geo.captcha-delivery.com/captcha/?cid=1\"]\n" +
				"```",
			family: "datadome",
		},
		{
			name:    "akamai relative iframe url",
			pageURL: "https://retail.example.com/cart",
			snapshot: "### Snapshot\n```yaml\n" +
				"- iframe [ref=e4]:\n" +
				"  - /url: /_sec/cp_challenge/verify.html\n" +
				"```",
			family: "akamai",
		},
		{
			name:     "page url extracted from snapshot header",
			pageURL:  "",
			snapshot: "### Page\n- Page URL: https://www.google.com/sorry/index\n### Snapshot\n```yaml\n- document\n```",
			family:   "google",
		},
		// 6 Chinese anti-bot / CAPTCHA families.
		{
			name:    "geetest api host",
			pageURL: "https://api.geetest.com/get.php?gt=abc",
			family:  "geetest",
		},
		{
			name:    "geetest v4 iframe inside snapshot",
			pageURL: "https://shop.example.cn/login",
			snapshot: "### Snapshot\n```yaml\n" +
				"- iframe [ref=e3]:\n" +
				"  - /url: https://gcaptcha4.geetest.com/load?captcha_id=123\n" +
				"```",
			family: "geetest",
		},
		{
			name:    "tencent captcha qcloud host",
			pageURL: "https://turing.captcha.qcloud.com/cap_union_new_show",
			family:  "tencent_captcha",
		},
		{
			name:    "tencent captcha gtimg iframe",
			pageURL: "https://app.example.cn/signin",
			snapshot: "### Snapshot\n```yaml\n" +
				"- iframe [ref=e5] [src=\"https://captcha.gtimg.com/1/TCaptchaFrame.html\"]\n" +
				"```",
			family: "tencent_captcha",
		},
		{
			name:    "netease yidun 163 host",
			pageURL: "https://c.dun.163.com/api/v3/get",
			family:  "netease_yidun",
		},
		{
			name:    "netease yidun 163yun host",
			pageURL: "https://cstaticdun.dun.163yun.com/captcha/frame.html",
			family:  "netease_yidun",
		},
		{
			name:    "netease yidun acstatic 126 host",
			pageURL: "https://acstatic-dun.126.net/2.25.0/core.min.js",
			family:  "netease_yidun",
		},
		{
			name:    "aliyun waf cf host",
			pageURL: "https://cf.aliyun.com/nocaptcha/initialize.jsonp",
			family:  "aliyun_waf",
		},
		{
			name:    "aliyun waf ynuf host",
			pageURL: "https://ynuf.aliapp.org/service/um.json",
			family:  "aliyun_waf",
		},
		{
			name:    "aliyun waf alicdn baxia path",
			pageURL: "https://g.alicdn.com/AWSC/baxia/dialog.html",
			family:  "aliyun_waf",
		},
		{
			name:    "aliyun waf generic host tmd punish path",
			pageURL: "https://merchant.example.cn/_____tmd_____/punish?x5secdata=abc",
			family:  "aliyun_waf",
		},
		{
			name:    "taobao sec host",
			pageURL: "https://sec.taobao.com/query.htm?smApp=search",
			family:  "taobao_verify",
		},
		{
			name:    "tmall sec host",
			pageURL: "https://sec.tmall.com/verify",
			family:  "taobao_verify",
		},
		{
			name:    "taobao tmd punish path takes taobao_verify precedence",
			pageURL: "https://s.taobao.com/_____tmd_____/punish?x5secdata=xyz",
			family:  "taobao_verify",
		},
		{
			name:    "1688 secdev path",
			pageURL: "https://s.1688.com/secdev/verify",
			family:  "taobao_verify",
		},
		{
			name:    "goofish login unusual path",
			pageURL: "https://www.goofish.com/member/login_unusual.htm?from=pc",
			family:  "taobao_verify",
		},
		{
			name:    "xiaohongshu website-login captcha",
			pageURL: "https://www.xiaohongshu.com/website-login/captcha?redirectPath=https://www.xiaohongshu.com/explore",
			family:  "xiaohongshu_verify",
		},
		{
			name:    "xiaohongshu web-login captcha",
			pageURL: "https://xiaohongshu.com/web-login/captcha",
			family:  "xiaohongshu_verify",
		},
		{
			name:    "xiaohongshu website-login error risk control",
			pageURL: "https://www.xiaohongshu.com/website-login/error?httpStatus=461&errorCode=300012",
			family:  "xiaohongshu_verify",
		},
		{
			name:    "xiaohongshu web-login error risk control",
			pageURL: "https://www.xiaohongshu.com/web-login/error?errorCode=300011",
			family:  "xiaohongshu_verify",
		},
		{
			name:    "xiaohongshu website-login security",
			pageURL: "https://www.xiaohongshu.com/website-login/security",
			family:  "xiaohongshu_verify",
		},
		{
			name:    "xiaohongshu website-login verify query",
			pageURL: "https://www.xiaohongshu.com/website-login?verifyType=102&verifyUuid=abc",
			family:  "xiaohongshu_verify",
		},
	}
	for _, tc := range positive {
		t.Run(tc.name, func(t *testing.T) {
			sig := detectBotWall(tc.pageURL, tc.snapshot)
			if sig == nil || !sig.Detected || sig.Family != tc.family || sig.RecommendedRoute != "humanlike_browse" || sig.Channel != botWallChannelAgentCDP || sig.RecommendedAction != "switch_to_humanlike" {
				t.Fatalf("detectBotWall(%q, ...) = %+v, want family=%q recommended_route=humanlike_browse", tc.pageURL, sig, tc.family)
			}
		})
	}

	negative := []struct {
		name     string
		pageURL  string
		snapshot string
	}{
		{
			name:     "prose only must never trigger",
			pageURL:  "https://docs.example.com/security",
			snapshot: "### Snapshot\n```yaml\n- heading \"Verify you are human with Cloudflare CAPTCHA and sorry page\"\n```",
		},
		{
			name:    "lookalike google host rejected",
			pageURL: "https://google.evil.example.com/sorry/index",
		},
		{
			name:    "non-google sorry path rejected",
			pageURL: "https://example.com/sorry/index",
		},
		{
			name:    "regular hyperlink outside iframe must not trigger",
			pageURL: "https://blog.example.com/post",
			snapshot: "### Snapshot\n```yaml\n" +
				"- link \"Cloudflare docs\" [ref=e1]:\n" +
				"  - /url: https://challenges.cloudflare.com/docs\n" +
				"```",
		},
		{
			name:    "file url ignored",
			pageURL: "file:///tmp/_sec/cp_challenge/test.html",
		},
		{
			name:    "normal taobao product page rejected",
			pageURL: "https://item.taobao.com/item.htm?id=123456",
		},
		{
			name:    "taobao path prefix boundary respected",
			pageURL: "https://www.taobao.com/ivory/collection",
		},
		{
			name:    "normal xiaohongshu explore page rejected",
			pageURL: "https://www.xiaohongshu.com/explore",
		},
		{
			name:    "normal xiaohongshu note page rejected",
			pageURL: "https://www.xiaohongshu.com/discovery/item/67890abcdef",
		},
		{
			name:    "normal xiaohongshu search page rejected",
			pageURL: "https://www.xiaohongshu.com/search_result?keyword=camp",
		},
		{
			name:    "lookalike geetest domain rejected",
			pageURL: "https://evil-geetest.com/get.php",
		},
		{
			name:    "lookalike xiaohongshu host rejected",
			pageURL: "https://xiaohongshu.evil.example/captcha",
		},
		{
			name:    "normal aliyun docs page rejected",
			pageURL: "https://help.aliyun.com/document_detail/12345.html",
		},
	}
	for _, tc := range negative {
		t.Run(tc.name, func(t *testing.T) {
			if sig := detectBotWall(tc.pageURL, tc.snapshot); sig != nil {
				t.Fatalf("unexpected bot wall detection for %s: %+v", tc.name, sig)
			}
		})
	}
}

func TestAnnotateBotWallChannelAwareAndRouteMemory(t *testing.T) {
	raw, _ := json.Marshal(map[string]any{
		"_meta": map[string]any{"viewportObservation": "obs-1"},
		"content": []map[string]string{
			{"type": "text", "text": "### Page\n- Page URL: https://shop.example.com/cdn-cgi/challenge-platform/h/b\n### Snapshot\n```yaml\n- document\n```"},
		},
	})

	// 1. agent_cdp: auto-remembers domain and recommends switch_to_humanlike.
	mCDP := &Manager{options: Options{StateDirectory: t.TempDir()}}
	opCDP := &operation{manager: mCDP}
	annotated := opCDP.annotateBotWall(raw, botWallChannelAgentCDP, "")
	var reply struct {
		Meta struct {
			ViewportObservation string         `json:"viewportObservation"`
			BotWall             *botWallSignal `json:"bot_wall"`
		} `json:"_meta"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(annotated, &reply); err != nil {
		t.Fatalf("unmarshal annotated: %v", err)
	}
	if reply.Meta.ViewportObservation != "obs-1" {
		t.Fatalf("viewportObservation lost: %q", reply.Meta.ViewportObservation)
	}
	if reply.Meta.BotWall == nil || !reply.Meta.BotWall.Detected ||
		reply.Meta.BotWall.Family != "cloudflare" ||
		reply.Meta.BotWall.Channel != botWallChannelAgentCDP ||
		reply.Meta.BotWall.RecommendedRoute != "humanlike_browse" ||
		reply.Meta.BotWall.RecommendedAction != "switch_to_humanlike" ||
		reply.Meta.BotWall.UpgradeAvailable {
		t.Fatalf("unexpected agent_cdp bot_wall meta: %+v", reply.Meta.BotWall)
	}
	if len(reply.Content) != 2 ||
		!strings.Contains(reply.Content[1].Text, "COMPUTER_BOT_WALL") ||
		!strings.Contains(reply.Content[1].Text, `urls: ["https://shop.example.com/"]`) ||
		!strings.Contains(reply.Content[1].Text, "report_blocker") {
		t.Fatalf("expected structured recovery hint with concrete home URL, got content=%+v", reply.Content)
	}
	if got := mCDP.DomainRoute("", "", "https://www.example.com/cart"); got != domainRouteHumanlike {
		t.Fatalf("agent_cdp bot wall did not persist DomainRoute: got=%q", got)
	}

	// 2. user_chrome_extension: recommends user_chrome_in_place + report_blocker_or_upgrade
	//    and does NOT auto-persist Domain Route Memory.
	mUser := &Manager{options: Options{StateDirectory: t.TempDir()}}
	opUser := &operation{manager: mUser}
	userAnnotated := opUser.annotateBotWall(raw, botWallChannelUserChrome, "")
	var userReply struct {
		Meta struct {
			BotWall *botWallSignal `json:"bot_wall"`
		} `json:"_meta"`
		Content []struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"content"`
	}
	if err := json.Unmarshal(userAnnotated, &userReply); err != nil {
		t.Fatalf("unmarshal user_chrome annotated: %v", err)
	}
	if userReply.Meta.BotWall == nil ||
		userReply.Meta.BotWall.Channel != botWallChannelUserChrome ||
		userReply.Meta.BotWall.RecommendedRoute != "user_chrome_in_place" ||
		userReply.Meta.BotWall.RecommendedAction != "report_blocker_or_upgrade" ||
		!userReply.Meta.BotWall.UpgradeAvailable {
		t.Fatalf("unexpected user_chrome bot_wall meta: %+v", userReply.Meta.BotWall)
	}
	if len(userReply.Content) != 2 ||
		!strings.Contains(userReply.Content[1].Text, "in place") ||
		!strings.Contains(userReply.Content[1].Text, `urls: ["https://shop.example.com/"]`) ||
		!strings.Contains(userReply.Content[1].Text, "report_blocker") {
		t.Fatalf("expected in-place hint for user_chrome with concrete home URL, got %+v", userReply.Content)
	}
	if got := mUser.DomainRoute("", "", "https://shop.example.com/"); got != "" {
		t.Fatalf("user_chrome bot wall unexpectedly auto-persisted route=%q", got)
	}

	// Clean normal page stays unchanged and updates lastBrowserURL.
	clean := json.RawMessage(`{"content":[{"type":"text","text":"### Page\n- Page URL: https://example.com/\n### Snapshot\n` + "```yaml" + `\n- heading \"Hello\"\n` + "```" + `"}]}`)
	if got := opCDP.annotateBotWall(clean, botWallChannelAgentCDP, ""); string(got) != string(clean) {
		t.Fatalf("clean page modified: %s", got)
	}

	// Error replies are not annotated.
	errReply := json.RawMessage(`{"isError":true,"content":[{"type":"text","text":"- Page URL: https://www.google.com/sorry/index"}]}`)
	if got := opCDP.annotateBotWall(errReply, botWallChannelAgentCDP, ""); string(got) != string(errReply) {
		t.Fatalf("error reply modified: %s", got)
	}

	// Responses without Page URL or Snapshot pass through untouched.
	noSnapshot := json.RawMessage(`{"content":[{"type":"text","text":"Clicked successfully"}]}`)
	if got := opCDP.annotateBotWall(noSnapshot, botWallChannelAgentCDP, ""); string(got) != string(noSnapshot) {
		t.Fatalf("non-snapshot reply modified: %s", got)
	}
}

func TestAnnotateBotWallPreventsChallengeProviderPoisoningAndTracksClickRedirects(t *testing.T) {
	// 1. Navigating to merchant.example.com that redirects to challenges.cloudflare.com
	//    must record example.com, never cloudflare.com, and put the merchant home URL in the hint.
	m1 := &Manager{options: Options{StateDirectory: t.TempDir()}}
	op1 := &operation{manager: m1}
	cfRedirect, _ := json.Marshal(map[string]any{
		"content": []map[string]string{
			{"type": "text", "text": "### Page\n- Page URL: https://challenges.cloudflare.com/turnstile/v0\n### Snapshot\n```yaml\n- document\n```"},
		},
	})
	got1 := op1.annotateBotWall(cfRedirect, botWallChannelAgentCDP, "https://Merchant.Example.COM/product/42")
	if m1.DomainRoute("", "", "https://challenges.cloudflare.com/") != "" {
		t.Fatal("poisoned Domain Route Memory with cloudflare.com")
	}
	if m1.DomainRoute("", "", "https://merchant.example.com/") != domainRouteHumanlike {
		t.Fatal("did not record originating merchant.example.com in Domain Route Memory")
	}
	if !strings.Contains(string(got1), `urls: [\"https://merchant.example.com/\"]`) {
		t.Fatalf("hint missing concrete merchant home URL: %s", got1)
	}

	// 2. Prior non-bot-wall navigation tracks op.lastBrowserURL, so a subsequent
	//    browser_click response redirecting to cf.aliyun.com attributes the route to
	//    the originating site and never poisons aliyun.com.
	m2 := &Manager{options: Options{StateDirectory: t.TempDir()}}
	op2 := &operation{manager: m2}
	normalPage, _ := json.Marshal(map[string]any{
		"content": []map[string]string{
			{"type": "text", "text": "### Page\n- Page URL: https://store.example.org/catalog\n### Snapshot\n```yaml\n- link \"Next\" [ref=e1]\n```"},
		},
	})
	_ = op2.annotateBotWall(normalPage, botWallChannelAgentCDP, "https://store.example.org/catalog")
	aliyunClickRedirect, _ := json.Marshal(map[string]any{
		"content": []map[string]string{
			{"type": "text", "text": "### Ran Playwright code\n### Page\n- Page URL: https://cf.aliyun.com/nocaptcha/initialize\n### Snapshot\n```yaml\n- document\n```"},
		},
	})
	got2 := op2.annotateBotWall(aliyunClickRedirect, botWallChannelAgentCDP, "")
	if m2.DomainRoute("", "", "https://cf.aliyun.com/") != "" {
		t.Fatal("poisoned Domain Route Memory with aliyun.com")
	}
	if m2.DomainRoute("", "", "https://store.example.org/") != domainRouteHumanlike {
		t.Fatal("click redirect did not attribute route to prior lastBrowserURL store.example.org")
	}
	if !strings.Contains(string(got2), `urls: [\"https://store.example.org/\"]`) {
		t.Fatalf("click redirect hint missing originating home URL: %s", got2)
	}

	// 3. A click from news.example.org directly to a non-denylisted site hitting a
	//    same-origin challenge records the clicked destination, not the prior news site.
	m3 := &Manager{options: Options{StateDirectory: t.TempDir()}}
	op3 := &operation{manager: m3}
	op3.updateLastBrowserURL("https://news.example.org/")
	destChallenge, _ := json.Marshal(map[string]any{
		"content": []map[string]string{
			{"type": "text", "text": "### Page\n- Page URL: https://tickets.example.net/px/captcha\n### Snapshot\n```yaml\n- document\n```"},
		},
	})
	_ = op3.annotateBotWall(destChallenge, botWallChannelAgentCDP, "")
	if m3.DomainRoute("", "", "https://news.example.org/") != "" {
		t.Fatal("falsely recorded prior news site for cross-site click challenge")
	}
	if m3.DomainRoute("", "", "https://tickets.example.net/") != domainRouteHumanlike {
		t.Fatal("did not record destination tickets.example.net")
	}

	// 4. When both observed and requested URLs are denylisted challenge providers,
	//    skip recording completely and fall back to urls: [homeURL].
	m4 := &Manager{options: Options{StateDirectory: t.TempDir()}}
	op4 := &operation{manager: m4}
	op4.updateLastBrowserURL("https://unrelated.example.org/")
	geetestDirect, _ := json.Marshal(map[string]any{
		"content": []map[string]string{
			{"type": "text", "text": "### Page\n- Page URL: https://api.geetest.com/get.php\n### Snapshot\n```yaml\n- document\n```"},
		},
	})
	got4 := op4.annotateBotWall(geetestDirect, botWallChannelAgentCDP, "https://api.geetest.com/get.php")
	if m4.DomainRoute("", "", "https://api.geetest.com/") != "" || m4.DomainRoute("", "", "https://unrelated.example.org/") != "" {
		t.Fatal("denylisted direct challenge recorded a domain route")
	}
	if !strings.Contains(string(got4), "urls: [homeURL]") {
		t.Fatalf("expected [homeURL] fallback when recordURL is empty, got %s", got4)
	}
}

func TestDomainRouteMemoryPersistsAndShortCircuitsBeforeCDP(t *testing.T) {
	stateDir := t.TempDir()
	m1 := &Manager{options: Options{StateDirectory: stateDir}}
	if err := m1.RecordDomainRoute("t1", "o1", "https://s.taobao.com/search?q=kettle", domainRouteHumanlike, "bot_wall:taobao_verify"); err != nil {
		t.Fatal(err)
	}
	// Reload in a brand-new Manager instance to verify disk persistence.
	m2 := &Manager{options: Options{StateDirectory: stateDir}}
	if got := m2.DomainRoute("t1", "o1", "https://item.taobao.com/item.htm?id=42"); got != domainRouteHumanlike {
		t.Fatalf("reloaded DomainRoute = %q, want %q", got, domainRouteHumanlike)
	}
	// On local CDP (chromeRequired=false), short-circuit happens BEFORE touching
	// CDP or starting Playwright. When everyday Chrome is required and not yet
	// connected (chromeRequired=true), resolveUserChrome reports
	// BROWSER_CONNECTION_REQUIRED first.
	waitingOp := &operation{manager: m2, chromeRequired: true, spec: provider.OperationSpec{TenantID: "t1", OwnerActorID: "o1"}}
	if _, err := waitingOp.nativeBrowserCall(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://item.taobao.com/item.htm?id=42"}`)); !errors.Is(err, errUserChromeRequired) {
		t.Fatalf("expected BROWSER_CONNECTION_REQUIRED while Chrome is unconnected, got %v", err)
	}
	op := &operation{manager: m2, chromeRequired: false, spec: provider.OperationSpec{TenantID: "t1", OwnerActorID: "o1"}}
	_, err := op.nativeBrowserCall(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://item.taobao.com/item.htm?id=42"}`))
	if !errors.Is(err, errNotSent) ||
		!strings.Contains(err.Error(), "COMPUTER_ROUTE_HUMANLIKE") ||
		!strings.Contains(err.Error(), `https://item.taobao.com/`) {
		t.Fatalf("expected immediate COMPUTER_ROUTE_HUMANLIKE short-circuit, got %v", err)
	}
	if op.nativeBrowser != nil || op.browser != nil {
		t.Fatal("short-circuit touched CDP or Playwright")
	}

	// 60-minute report_blocker rate_limited cooldown stays intact and still blocks browserCall.
	if _, err := op.reportBlocker(json.RawMessage(`{"kind":"rate_limited","url":"https://www.xiaohongshu.com/explore"}`)); err != nil {
		t.Fatal(err)
	}
	other := &operation{manager: m2}
	if _, err := other.browserCall(t.Context(), "browser_navigate", json.RawMessage(`{"url":"https://www.xiaohongshu.com/explore"}`)); err == nil || !strings.Contains(err.Error(), "COMPUTER_SITE_COOLDOWN") {
		t.Fatalf("expected 60-minute COMPUTER_SITE_COOLDOWN to remain enforced, got %v", err)
	}
}

func TestExtractSnapshotIframeURLsIgnoresDescendantLinksAndProse(t *testing.T) {
	snapshot := "### Snapshot\n```yaml\n" +
		"- main [ref=e1]:\n" +
		"  - iframe \"Docs\" [ref=e2]:\n" +
		"    - document:\n" +
		"      - link \"Cloudflare Turnstile Docs\":\n" +
		"        - /url: https://challenges.cloudflare.com/turnstile/v0/api.js\n" +
		"      - paragraph: See https://geo.captcha-delivery.com/captcha/ for details\n" +
		"```"
	if got := extractSnapshotIframeURLs("https://docs.example.com/guide", snapshot); len(got) != 0 {
		t.Fatalf("descendant hyperlink/prose inside iframe leaked as iframe URL: %v", got)
	}
	if sig := detectBotWallForChannel("https://docs.example.com/guide", snapshot, botWallChannelAgentCDP); sig != nil {
		t.Fatalf("descendant link inside iframe falsely triggered bot wall: %+v", sig)
	}
}
