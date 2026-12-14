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
  it("parses standard teamhub CLI text errors and ignores metadata lines", () => {
    const raw = [
      "teamhub: search_quota_exhausted: The Brave Search account has no credit or quota left. Run again with --backend set to a ready backend (you), or tell the user.",
      "Command: teamhub web search",
      "Request ID: request_83db299769baf0f04de21d3d9d07786a",
      "Ready backends: you",
      "",
      "Command exited with code 1",
    ].join("\n");
    expect(parseTeamHubCliError(raw)).toEqual({
      code: "search_quota_exhausted",
      message:
        "The Brave Search account has no credit or quota left. Run again with --backend set to a ready backend (you), or tell the user.",
    });
  });

  it("parses teamhub --json error envelopes only with TeamHub provenance and recovers clipped envelopes", () => {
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
    "formats known teamhub CLI errors into concise single-line copy in %s",
    async (language) => {
      await setLanguage(language);
      const zh = zhCN.runtimeStatus;
      const cases = [
        [
          "teamhub: page_unreadable: The page has no readable text; it may need JavaScript. Try a provider backend with --backend.\nCommand: teamhub web open\n\nCommand exited with code 1",
          "Page requires JavaScript to read.",
          zh.teamhubErrPageNeedsJs,
        ],
        [
          "teamhub: page_unreadable: The site answered HTTP 403. Try a provider backend with --backend.",
          "Site returned HTTP 403.",
          zh.teamhubErrPageHttpStatus.replace("{status}", "403"),
        ],
        [
          "teamhub: page_unreadable: The page could not be reached from this computer. Check the URL.",
          "Could not reach the page.",
          zh.teamhubErrPageUnreachable,
        ],
        [
          "teamhub: page_unreadable: The page is application/pdf, not HTML or text. Try a provider backend with --backend.",
          "Page is application/pdf, not readable text.",
          zh.teamhubErrPageUnsupportedType.replace("{type}", "application/pdf"),
        ],
        [
          "teamhub: search_quota_exhausted: The Brave Search account has no credit or quota left. Run again with --backend set to a ready backend (you), or tell the user.\nCommand: teamhub web search\nRequest ID: req_1\nReady backends: you",
          "Brave Search quota reached.",
          zh.teamhubErrSearchQuotaProvider.replace(
            "{provider}",
            "Brave Search",
          ),
        ],
        [
          "teamhub: search_key_requested: Waiting for the user to add a Tavily API key; a card asking for it is in the chat.",
          "Waiting for a web search API key.",
          zh.teamhubErrSearchKeyRequested,
        ],
        [
          "teamhub: provider_rate_limited: Tavily is rate limiting web search. Wait 30 seconds and retry.",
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
          "teamhub: page_unreadable: The page is application/javascript, not HTML or text. Try a provider backend with --backend.",
          "Page is application/javascript, not readable text.",
          zh.teamhubErrPageUnsupportedType.replace(
            "{type}",
            "application/javascript",
          ),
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

  it("preserves dotted names, strips agent prompts, and leaves non-TeamHub JSON errors untouched", () => {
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

    expect(
      formatTeamHubActivityError(
        translate,
        "teamhub: custom_limit: Storage quota reached. Run again with --compact or tell the user.\nCommand: teamhub files put\nRequest ID: req_123",
        true,
      ),
    ).toBe("Storage quota reached.");

    // Generic JSON from a non-TeamHub script must NOT be swallowed.
    expect(
      formatTeamHubActivityError(
        translate,
        '{"error":{"code":"invalid_request","message":"Missing billing account"}}',
        false,
      ),
    ).toBeUndefined();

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
  it("detects teamhub steps from commands, actions, or teamhub error envelopes", () => {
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
    // Compound script failing before TeamHub runs is NOT attributed to TeamHub.
    expect(
      isTeamHubActivityEntries([
        {
          type: "content",
          block: {
            label: "Input",
            format: "json",
            content: JSON.stringify({
              command: "npm test && teamhub message send --content done",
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

  it("computes distinct operation keys so unrelated TeamHub tools do not match as retries", () => {
    const gmailSend = teamHubOperationKey([
      {
        type: "content",
        block: {
          label: "Input",
          format: "json",
          content: JSON.stringify({
            command: "teamhub gmail send --to a@b.com",
          }),
        },
      },
    ]);
    const appsList = teamHubOperationKey([
      {
        type: "content",
        block: {
          label: "Input",
          format: "json",
          content: JSON.stringify({ command: "teamhub apps list" }),
        },
      },
    ]);
    expect(gmailSend).toBe("cmd:gmail send");
    expect(appsList).toBe("cmd:apps list");
    expect(gmailSend).not.toBe(appsList);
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
            content: "teamhub: page_unreadable: Needs JavaScript.",
          },
        },
      ]),
    ).toBeUndefined();
  });
});
