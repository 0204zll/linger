import { expect, it } from "vitest";
import { formatCommandError, renderCommandError } from "./command-errors.js";
import { CliError } from "./errors.js";

const rejected = new CliError(
  "team_md_document_invalid",
  "team.md document is invalid",
  {
    http_status: 400,
    request_id: "request_example",
    internal_route: "room:secret",
    issues: [
      {
        path: "members[0].id",
        code: "team_md_actor_not_room_member",
        message:
          'Team Member "actor_bob" is not an active member of this Room.',
      },
      {
        path: "pattern",
        code: "team_md_pattern_invalid",
        message: "Use\none of the five values.",
      },
    ],
  },
  "remote",
);

it("keeps server field-level issues in JSON errors without exposing other details", () => {
  const formatted = formatCommandError(rejected, {
    command: "room collaborate",
  });
  expect(formatted.details).toEqual({
    http_status: 400,
    request_id: "request_example",
    issues: rejected.details.issues,
  });
});

it("renders one text line per server issue with path, code and message", () => {
  const text = renderCommandError(
    formatCommandError(rejected, { command: "room collaborate" }),
  );
  expect(text).toContain(
    'Issue: members[0].id: team_md_actor_not_room_member: Team Member "actor_bob" is not an active member of this Room.',
  );
  expect(text).toContain(
    "Issue: pattern: team_md_pattern_invalid: Use one of the five values.",
  );
  expect(text).not.toContain("room:secret");
});

it("keeps version-conflict guidance specific to the attempted resource", () => {
  const error = new CliError(
    "version_conflict",
    "internal conflict",
    { http_status: 409 },
    "remote",
  );
  const task = formatCommandError(error, {
    command: "task create",
  });
  expect(task.message).not.toContain("Document");
  expect(task.message).toContain("changed since it was read");
  const document = formatCommandError(error, {
    command: "docs replace",
  });
  expect(document.message).toContain("Preserve local changes");
});

it("tells personal-profile write to reread and merge after a revision conflict", () => {
  const formatted = formatCommandError(
    new CliError(
      "profile_revision_conflict",
      "server prose",
      { http_status: 409 },
      "remote",
    ),
    { command: "personal-profile write" },
  );
  expect(formatted.code).toBe("profile_revision_conflict");
  expect(formatted.message).toContain("teamhub personal-profile show");
});

it("exposes only bare object IDs as ambiguous-name candidates", () => {
  const error = formatCommandError(
    new CliError(
      "target_ambiguous",
      "internal routing prose",
      {
        candidates: [
          "document_first",
          "AAMkAGI2THVSAAA=",
          "room:secret",
          "document_bad\nInjected",
          { token: "secret" },
        ],
      },
      "remote",
    ),
    { command: "docs get" },
  );
  expect(error.details).toEqual({
    candidates: ["document_first", "AAMkAGI2THVSAAA="],
  });
  expect(renderCommandError(error)).toContain(
    "Candidates: document_first, AAMkAGI2THVSAAA=",
  );
  expect(JSON.stringify(error)).not.toMatch(/secret|Injected|internal routing/);
});

it("exposes no ambiguous-name candidates when none is a bare object ID", () => {
  const error = formatCommandError(
    new CliError(
      "target_ambiguous",
      "internal routing prose",
      {
        candidates: [
          "room:secret",
          "document_bad\nInjected",
          { token: "secret" },
        ],
      },
      "remote",
    ),
    { command: "docs get" },
  );
  expect(error.details).toBeUndefined();
  expect(JSON.stringify(error)).not.toMatch(/secret|Injected|room:/);
  const text = renderCommandError(error);
  expect(text).not.toMatch(/secret|Injected|Candidates/);
  expect(text.split("\n").some((line) => line.startsWith("Injected"))).toBe(
    false,
  );
});

it("renders string candidates on one line", () => {
  const text = renderCommandError({
    code: "target_ambiguous",
    message: "m",
    details: { candidates: ["document_a\nForged: line"] },
  });
  expect(text.split("\n").filter((line) => line.startsWith("Forged"))).toEqual(
    [],
  );
  expect(text).toContain("Candidates: document_a Forged: line");
});

it("renders a configured Context without a flag and a flag target as a flag", () => {
  expect(
    renderCommandError({
      code: "forbidden",
      message: "m",
      target: { type: "room", id: "room_one" },
    }),
  ).toContain("Context: room:room_one");
  expect(
    renderCommandError({
      code: "forbidden",
      message: "m",
      target: { type: "thread", id: "thread_one" },
    }),
  ).toContain("Target: --thread thread_one");
});

it("formats duplicate_message with actionable guidance and Existing message detail", () => {
  const error = new CliError(
    "duplicate_message",
    "raw server prose should not appear",
    {
      http_status: 409,
      request_id: "request_dup",
      operation_id: "op_dup",
      existing_message_id: "message_existing_1",
      internal_route: "room:secret",
    },
    "remote",
  );
  const formatted = formatCommandError(error, {
    command: "message send",
    target: { type: "room", id: "room_one" },
  });
  expect(formatted.code).toBe("duplicate_message");
  expect(formatted.message).toContain("Do not repeat acknowledgements");
  expect(formatted.message).toContain("teamhub task create");
  expect(formatted.message).not.toContain("raw server prose");
  expect(formatted.details).toEqual({
    http_status: 409,
    request_id: "request_dup",
    operation_id: "op_dup",
    existing_message_id: "message_existing_1",
  });
  const text = renderCommandError(formatted);
  expect(text).toContain("teamhub: duplicate_message:");
  expect(text).toContain("Existing message: message_existing_1");
  expect(text).not.toContain("Authorization card:");
  expect(text).not.toContain("room:secret");
});

it("renders structured backend, reason, media_type, and page_unreadable HTTP status lines", () => {
  const rateLimited = formatCommandError(
    new CliError(
      "provider_rate_limited",
      "DuckDuckGo is rate limiting web search.",
      { backend: "duckduckgo", http_status: 429, request_id: "req_rl" },
      "local",
    ),
    { command: "web search" },
  );
  const rateText = renderCommandError(rateLimited);
  expect(rateText).toContain("Command: teamhub web search");
  expect(rateText).toContain("Backend: duckduckgo");
  expect(rateText).not.toContain("HTTP status: 429");

  const unreadable = formatCommandError(
    new CliError(
      "page_unreadable",
      "The page is application/pdf, not HTML or text.",
      { reason: "unsupported_media_type", media_type: "application/pdf" },
      "local",
    ),
    { command: "web open" },
  );
  expect(unreadable.details).toEqual({
    reason: "unsupported_media_type",
    media_type: "application/pdf",
  });
  const unreadableText = renderCommandError(unreadable);
  expect(unreadableText).toContain("Reason: unsupported_media_type");
  expect(unreadableText).toContain("Media type: application/pdf");

  const httpBlocked = formatCommandError(
    new CliError(
      "page_unreadable",
      "The site answered HTTP 403.",
      { reason: "http_error", http_status: 403 },
      "local",
    ),
    { command: "web open" },
  );
  const httpText = renderCommandError(httpBlocked);
  expect(httpText).toContain("Reason: http_error");
  expect(httpText).toContain("HTTP status: 403");
});
