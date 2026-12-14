import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  formatTeamHubActivityError,
  isTeamHubActivityEntries,
  parseTeamHubCliError,
  teamHubErrorBadgeKind,
  teamHubOperationKey,
} from "./teamhub-error";

describe("parseTeamHubCliError", () => {
  it("parses standard teamhub CLI text errors along with structured metadata lines", () => {
    const raw = [
      "teamhub: search_quota_exhausted: The Brave Search account has no credit or quota left. Run again with --backend set to a ready backend (you), or tell the user.",
      "Command: teamhub web search",
      "Backend: brave",
      "Request ID: request_83db299769baf0f04de21d3d9d07786a",
      "Ready backends: you",
      "",
      "Command exited with code 1",
    ].join("\n");
    expect(parseTeamHubCliError(raw)).toEqual({
      code: "search_quota_exhausted",
      command: "web search",
      details: { backend: "brave" },
      message:
        "The Brave Search account has no credit or quota left. Run again with --backend set to a ready backend (you), or tell the user.",
    });
  });

  it("parses teamhub --json error envelopes only with TeamHub provenance and safely recovers clipped envelopes", () => {
    const raw = `${JSON.stringify({
      error: {
        code: "version_conflict",
        message: "The Document changed.",
        command: "docs update",
        details: { request_id: "req_1" },
      },
    })}\n\nCommand exited with code 3`;
    expect(parseTeamHubCliError(raw)).toBeUndefined();
    expect(parseTeamHubCliError(raw, { allowJsonEnvelope: true })).toEqual({
      code: "version_conflict",
      message: "The Document changed.",
      command: "docs update",
    });

    // Daemon clips errors at 500 runes: recover code, message, and backend from truncated JSON.
    const clipped =
      '{"error":{"code":"search_key_requested","message":"Waiting for the user to add a Tavily API key; a card asking for it is in the chat.","command":"web search","details":{"backend":"tavily","request_id":"request_123","room_id":"room_abc","interaction_id":"inter_';
    expect(parseTeamHubCliError(clipped, { allowJsonEnvelope: true })).toEqual({
      code: "search_key_requested",
      message:
        "Waiting for the user to add a Tavily API key; a card asking for it is in the chat.",
      command: "web search",
      details: { backend: "tavily" },
    });

    // Clipped in the middle of http_status digits must NOT yield a truncated number (40).
    const clippedStatus =
      '{"error":{"code":"page_unreadable","message":"The site answered HTTP 403.","command":"web open","details":{"reason":"http_error","http_status":40';
    expect(
      parseTeamHubCliError(clippedStatus, { allowJsonEnvelope: true }),
    ).toEqual({
      code: "page_unreadable",
      message: "The site answered HTTP 403.",
      command: "web open",
      details: { reason: "http_error" },
    });

    // Clipped before `message`'s closing quote still recovers `code` for localization.
    const clippedMessage =
      '{"error":{"code":"search_quota_exhausted","message":"The Tavily account has no credit or quota left and was clipped before closing';
    expect(
      parseTeamHubCliError(clippedMessage, { allowJsonEnvelope: true }),
    ).toEqual({
      code: "search_quota_exhausted",
      message: "",
    });
  });

  it("returns undefined for non-teamhub errors", () => {
    expect(
      parseTeamHubCliError("COMPUTER_KEYS_REFUSED: no focused window"),
    ).toBeUndefined();
  });
});

describe("formatTeamHubActivityError", () => {
  afterEach(() => {
    resetLanguageForTest();
  });

  it.each(["en", "zh-CN"] as const)(
    "formats known teamhub CLI errors strictly from structured code and details in %s",
    async (language) => {
      await setLanguage(language);
      const zh = zhCN.runtimeStatus;
      const cases = [
        [
          "teamhub: page_unreadable: The page has no readable text; it may need JavaScript. Try a provider backend with --backend.\nCommand: teamhub web open\nReason: javascript_required\n\nCommand exited with code 1",
          "Page requires JavaScript to read.",
          zh.teamhubErrPageNeedsJs,
        ],
        [
          "teamhub: page_unreadable: The site answered HTTP 403. Try a provider backend with --backend.\nCommand: teamhub web open\nReason: http_error\nHTTP status: 403",
          "Site returned HTTP 403.",
          zh.teamhubErrPageHttpStatus.replace("{status}", "403"),
        ],
        [
          "teamhub: page_unreadable: The page could not be reached from this computer.\nCommand: teamhub web open\nReason: unreachable",
          "Could not reach the page.",
          zh.teamhubErrPageUnreachable,
        ],
        [
          "teamhub: page_unreadable: The page is application/pdf, not HTML or text.\nCommand: teamhub web open\nReason: unsupported_media_type\nMedia type: application/pdf",
          "Page is application/pdf, not readable text.",
          zh.teamhubErrPageUnsupportedType.replace("{type}", "application/pdf"),
        ],
        [
          "teamhub: page_unreadable: The page is application/javascript, not HTML or text.\nCommand: teamhub web open\nReason: unsupported_media_type\nMedia type: application/javascript",
          "Page is application/javascript, not readable text.",
          zh.teamhubErrPageUnsupportedType.replace(
            "{type}",
            "application/javascript",
          ),
        ],
        [
          // Legacy text without structured Reason/HTTP status falls back to code-level copy, never scraping English prose.
          "teamhub: page_unreadable: The page has no readable text; it may need JavaScript.\nCommand: teamhub web open",
          "Could not read page content.",
          zh.teamhubErrPageUnreadable,
        ],
        [
          "teamhub: search_quota_exhausted: The Brave Search account has no credit or quota left.\nCommand: teamhub web search\nBackend: brave\nRequest ID: req_1\nReady backends: you",
          "Brave Search quota reached.",
          zh.teamhubErrSearchQuotaProvider.replace(
            "{provider}",
            "Brave Search",
          ),
        ],
        [
          '{"error":{"code":"search_quota_exhausted","message":"Truncated before closing quote',
          "Web search quota reached.",
          zh.teamhubErrSearchQuota,
        ],
        [
          "teamhub: search_key_requested: Waiting for the user to add a Tavily API key; a card asking for it is in the chat.\nCommand: teamhub web search\nBackend: tavily",
          "Waiting for a web search API key.",
          zh.teamhubErrSearchKeyRequested,
        ],
        [
          "teamhub: provider_rate_limited: DuckDuckGo is rate limiting web search.\nCommand: teamhub web search\nBackend: duckduckgo",
          "DuckDuckGo is rate limiting requests.",
          zh.teamhubErrRateLimitedProvider.replace("{provider}", "DuckDuckGo"),
        ],
        [
          "teamhub: provider_rate_limited: Tavily is rate limiting web search.\nCommand: teamhub web search\nBackend: tavily",
          "Tavily is rate limiting requests.",
          zh.teamhubErrRateLimitedProvider.replace("{provider}", "Tavily"),
        ],
        [
          "teamhub: provider_auth_failed: The application rejected the account's authorization; the user must reconnect the account.\nCommand: teamhub gmail send\nRequest ID: req_2",
          "Account authorization required.",
          zh.teamhubErrAuthRequired,
        ],
        [
          "teamhub: version_conflict: The Document changed. Preserve local changes.\nBase version: v1\nCurrent version: v2",
          "Resource changed since it was read.",
          zh.teamhubErrConflict,
        ],
        [
          "teamhub: path_conflict: A file already exists at this path; choose a different path.",
          "A file already exists at that path.",
          zh.teamhubErrPathConflict,
        ],
        [
          "teamhub: idempotency_conflict: This Operation ID already belongs to different input.",
          "Operation ID was already used with different input.",
          zh.teamhubErrIdempotencyConflict,
        ],
        [
          "teamhub: duplicate_message: You already sent a matching visible message to this Inbox in this Run.",
          "Matching message already sent.",
          zh.teamhubErrDuplicateMessage,
        ],
      ] as const;

      for (const [raw, english, chinese] of cases) {
        expect(formatTeamHubActivityError(translate, raw, true)).toBe(
          language === "en" ? english : chinese,
        );
      }
    },
  );

  it("preserves intact sentences on unmapped CLI codes and leaves non-TeamHub stderr untouched", () => {
    expect(
      formatTeamHubActivityError(
        translate,
        "teamhub: artifact_reference_invalid: A referenced Artifact is invalid or unavailable; check its ID.",
        true,
      ),
    ).toBe("A referenced Artifact is invalid or unavailable; check its ID.");

    expect(
      formatTeamHubActivityError(
        translate,
        "teamhub: profile_document_invalid: The Personal Profile document has an invalid field; see the issues for its path. Text is plain: no heading lines, images or scripts.",
        true,
      ),
    ).toBe(
      "The Personal Profile document has an invalid field; see the issues for its path.",
    );

    expect(
      formatTeamHubActivityError(
        translate,
        "teamhub: tool_execution_failed: You.com could not read this page. Run again without --backend.",
        true,
      ),
    ).toBe("You.com could not read this page.");

    expect(
      formatTeamHubActivityError(
        translate,
        "teamhub: team_md_document_invalid: The team.md document is invalid; fix each issue's path.",
        true,
      ),
    ).toBe("The team.md document is invalid; fix each issue's path.");

    // Generic JSON from a non-TeamHub script must NOT be swallowed.
    expect(
      formatTeamHubActivityError(
        translate,
        '{"error":{"code":"invalid_request","message":"Missing billing account"}}',
        false,
      ),
    ).toBeUndefined();

    // Multi-line traceback without TeamHub CLI metadata must NOT be truncated even if isTeamHubCmd were true.
    expect(
      formatTeamHubActivityError(
        translate,
        "Traceback (most recent call last):\n  File \"<string>\", line 1\nKeyError: 'results'",
        true,
      ),
    ).toBeUndefined();

    // Top-truncated TeamHub CLI stderr with `Command: teamhub ...` metadata falls back cleanly.
    expect(
      formatTeamHubActivityError(
        translate,
        [
          "Command: teamhub web search",
          "Request ID: request_83db299769baf0f04de21d3d9d07786a",
          "Ready backends: you",
          "",
          "Command exited with code 1",
        ].join("\n"),
        true,
      ),
    ).toBe("Command could not be completed.");

    expect(
      formatTeamHubActivityError(
        translate,
        "COMPUTER_KEYS_REFUSED: no focused window",
        false,
      ),
    ).toBeUndefined();
  });
});

describe("isTeamHubActivityEntries & teamHubErrorBadgeKind", () => {
  it("detects pure teamhub steps and excludes compound or piped non-TeamHub scripts", () => {
    expect(
      isTeamHubActivityEntries([
        {
          type: "content",
          block: {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: 'teamhub web search "ModelScope" 2>&1 | head -50',
              status_actions: [{ id: "search_web" }],
            }),
          },
        },
      ]),
    ).toBe(true);
    expect(
      isTeamHubActivityEntries([
        {
          type: "content",
          block: {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              status_actions: [{ id: "teamhub_edit_doc" }],
            }),
          },
        },
      ]),
    ).toBe(true);
    expect(
      isTeamHubActivityEntries([
        {
          type: "content",
          block: {
            label: "Error",
            format: "text",
            content: "teamhub: duplicate_message: Already sent.",
          },
        },
      ]),
    ).toBe(true);
    expect(
      isTeamHubActivityEntries([
        {
          type: "content",
          block: {
            label: "Input",
            format: "json",
            content: JSON.stringify({ command: "git status" }),
          },
        },
      ]),
    ).toBe(false);
    // Piped non-TeamHub script failing in Python is NOT attributed to TeamHub.
    expect(
      isTeamHubActivityEntries([
        {
          type: "content",
          block: {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: 'teamhub web search "rust" --json | python3 -c "1/0"',
            }),
          },
        },
        {
          type: "content",
          block: {
            label: "Error",
            format: "text",
            content:
              'Traceback (most recent call last):\n  File "<string>", line 1\nZeroDivisionError: division by zero',
          },
        },
      ]),
    ).toBe(false);
    // Compound piped script failing before TeamHub runs is NOT attributed to TeamHub.
    expect(
      isTeamHubActivityEntries([
        {
          type: "content",
          block: {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command:
                "echo yes | npm test && teamhub message send --content done",
            }),
          },
        },
        {
          type: "content",
          block: {
            label: "Error",
            format: "text",
            content: "FAIL src/app.test.ts\nCommand exited with code 1",
          },
        },
      ]),
    ).toBe(false);
    // Arbitrary JSON error from a Python script is NOT classified as TeamHub.
    expect(
      isTeamHubActivityEntries([
        {
          type: "content",
          block: {
            label: "Input",
            format: "json",
            content: JSON.stringify({ command: "python3 bill.py" }),
          },
        },
        {
          type: "content",
          block: {
            label: "Error",
            format: "text",
            content:
              '{"error":{"code":"invalid_request","message":"Missing billing account"}}',
          },
        },
      ]),
    ).toBe(false);
  });

  it("computes stable operation keys without absorbing positional args", () => {
    const entry = (command: string) => [
      {
        type: "content" as const,
        block: {
          label: "Input",
          format: "json" as const,
          content: JSON.stringify({ command }),
        },
      },
    ];
    expect(teamHubOperationKey(entry("teamhub gmail send --to a@b.com"))).toBe(
      "cmd:gmail send",
    );
    expect(teamHubOperationKey(entry("teamhub apps list"))).toBe(
      "cmd:apps list",
    );
    expect(teamHubOperationKey(entry('teamhub web search "rust"'))).toBe(
      "cmd:web search",
    );
    expect(
      teamHubOperationKey(entry('teamhub web search --backend you "rust"')),
    ).toBe("cmd:web search");
    expect(teamHubOperationKey(entry("teamhub apps execute slack"))).toBe(
      "cmd:apps execute",
    );
    expect(
      teamHubOperationKey(entry("teamhub apps execute --account acc_1 slack")),
    ).toBe("cmd:apps execute");
    expect(
      teamHubOperationKey(entry("teamhub docs comment reply comment_1")),
    ).toBe("cmd:docs comment reply");
  });

  it("classifies skipped and waiting control-flow teamhub error codes", () => {
    expect(
      teamHubErrorBadgeKind([
        {
          type: "content",
          block: {
            label: "Error",
            format: "text",
            content: "teamhub: duplicate_message: Already sent.",
          },
        },
      ]),
    ).toBe("skipped");
    expect(
      teamHubErrorBadgeKind([
        {
          type: "content",
          block: {
            label: "Error",
            format: "text",
            content: "teamhub: search_key_requested: Waiting for key.",
          },
        },
      ]),
    ).toBe("waiting");
    expect(
      teamHubErrorBadgeKind([
        {
          type: "content",
          block: {
            label: "Error",
            format: "text",
            content: "teamhub: provider_rate_limited: Rate limited.",
          },
        },
      ]),
    ).toBeUndefined();
  });
});
