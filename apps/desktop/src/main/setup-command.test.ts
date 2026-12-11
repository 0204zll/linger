import {
  INKLING_2_MINI_ANNOUNCEMENT_URL,
  INKLING_2_MINI_HF_URL,
} from "@linger/service-kit/featured-models";
import { describe, expect, it } from "vitest";

import {
  NVIDIA_DRIVER_DOWNLOAD_URL,
  NVIDIA_DRIVER_GUIDE_URL,
  SETUP_EXTERNAL_URLS,
} from "../shared/setup.js";
import { parseSetupCommand } from "./setup-command.js";

describe("parseSetupCommand", () => {
  it("accepts known commands", () => {
    expect(parseSetupCommand({ op: "prevent-sleep.set", on: true })).toEqual({
      op: "prevent-sleep.set",
      on: true,
    });
    expect(
      parseSetupCommand({ op: "server.set", serverUrl: "https://x.test" }),
    ).toEqual({ op: "server.set", serverUrl: "https://x.test" });
    expect(
      parseSetupCommand({ op: "permission.settings", id: "full-disk" }),
    ).toEqual({ op: "permission.settings", id: "full-disk" });
    expect(parseSetupCommand({ op: "local.start" })).toEqual({
      op: "local.start",
    });
    expect(
      parseSetupCommand({
        op: "local.start",
        runtime: "local",
      }),
    ).toEqual({ op: "local.start", runtime: "local" });
    expect(
      parseSetupCommand({ op: "diagnostics.send", action: "confirm" }),
    ).toEqual({ op: "diagnostics.send", action: "confirm" });
    expect(parseSetupCommand({ op: "local.location.pick" })).toEqual({
      op: "local.location.pick",
    });
    expect(parseSetupCommand({ op: "local.location.reset" })).toEqual({
      op: "local.location.reset",
    });
    expect(parseSetupCommand({ op: "local.recheck" })).toEqual({
      op: "local.recheck",
    });
    expect(parseSetupCommand({ op: "driver.open-nvidia-app" })).toEqual({
      op: "driver.open-nvidia-app",
    });
    expect(
      parseSetupCommand({
        op: "external.open",
        url: NVIDIA_DRIVER_DOWNLOAD_URL,
      }),
    ).toEqual({ op: "external.open", url: NVIDIA_DRIVER_DOWNLOAD_URL });
    expect(
      parseSetupCommand({
        op: "external.open",
        url: NVIDIA_DRIVER_GUIDE_URL,
      }),
    ).toEqual({ op: "external.open", url: NVIDIA_DRIVER_GUIDE_URL });
    expect(parseSetupCommand({ op: "local.signin.start" })).toEqual({
      op: "local.signin.start",
    });
    expect(
      parseSetupCommand({ op: "local.signin.start", code: " abc#def " }),
    ).toEqual({ op: "local.signin.start", code: "abc#def" });
    expect(
      parseSetupCommand({ op: "local.signin.start", device: true }),
    ).toEqual({ op: "local.signin.start", device: true });
    expect(
      parseSetupCommand({ op: "local.signin.copy", what: "code" }),
    ).toEqual({ op: "local.signin.copy", what: "code" });
    expect(parseSetupCommand({ op: "local.signin.cancel" })).toEqual({
      op: "local.signin.cancel",
    });
    expect(parseSetupCommand({ op: "local.account.show", on: true })).toEqual({
      op: "local.account.show",
      on: true,
    });
    expect(parseSetupCommand({ op: "local.account.copy" })).toEqual({
      op: "local.account.copy",
    });
    expect(
      parseSetupCommand({ op: "local.signin.switch", runtime: "claude" }),
    ).toEqual({ op: "local.signin.switch", runtime: "claude" });
    expect(
      parseSetupCommand({
        op: "local.byok.check",
        byok: {
          baseUrl: " https://api.example.com ",
          path: "/v1",
          endpoint: "/responses",
          protocol: "openai-responses",
          apiKey: "sk-test",
          modelId: " gpt-5.4 ",
          runtime: "codex",
        },
      }),
    ).toEqual({
      op: "local.byok.check",
      byok: {
        baseUrl: "https://api.example.com",
        path: "/v1",
        endpoint: "/responses",
        protocol: "openai-responses",
        apiKey: "sk-test",
        modelId: "gpt-5.4",
        runtime: "codex",
      },
    });
    // A pasted full address: no path or endpoint appended.
    expect(
      parseSetupCommand({
        op: "local.byok.models",
        byok: {
          baseUrl: "https://ark.example.com/api/v3/chat/completions",
          path: "",
          endpoint: "",
          protocol: "openai-chat",
        },
      }),
    ).toEqual({
      op: "local.byok.models",
      byok: {
        baseUrl: "https://ark.example.com/api/v3/chat/completions",
        path: "",
        endpoint: "",
        protocol: "openai-chat",
      },
    });
    expect(
      parseSetupCommand({
        op: "local.signin.byok",
        byok: {
          baseUrl: "https://api.anthropic.com",
          path: "/v1",
          endpoint: "/messages",
          protocol: "anthropic",
          modelId: "claude-sonnet-4-6",
          runtime: "pi",
        },
      }),
    ).toEqual({
      op: "local.signin.byok",
      byok: {
        baseUrl: "https://api.anthropic.com",
        path: "/v1",
        endpoint: "/messages",
        protocol: "anthropic",
        modelId: "claude-sonnet-4-6",
        runtime: "pi",
      },
    });
  });

  it("takes only a path or endpoint that extends the base URL's path", () => {
    const check = (fields: Record<string, unknown>) =>
      parseSetupCommand({
        op: "local.byok.models",
        byok: {
          baseUrl: "https://api.example.com",
          path: "/v1",
          endpoint: "/messages",
          protocol: "anthropic",
          ...fields,
        },
      });
    for (const path of [
      "v1",
      "/v1/",
      "//evil.example",
      "/v1?x=1",
      "/v1#x",
      "/a b",
      "/a\\b",
      "/" + "x".repeat(256),
    ]) {
      expect(() => check({ path })).toThrow();
      expect(() => check({ endpoint: path })).toThrow();
    }
    expect(() => check({ protocol: "gemini" })).toThrow();
    expect(() => check({ modelId: "gpt-5.4" })).toThrow();
    expect(() => check({ path: undefined })).toThrow();
  });

  it("takes provider keys with local.start, trimmed, and nothing else", () => {
    expect(
      parseSetupCommand({
        op: "local.start",
        keys: { composio: " key-0 " },
      }),
    ).toEqual({ op: "local.start", keys: { composio: "key-0" } });
    expect(
      parseSetupCommand({ op: "local.start", keys: { composio: "" } }),
    ).toEqual({ op: "local.start", keys: { composio: "" } });
    // Voice keys are saved in the app, not on the setup page.
    for (const provider of ["soniox", "xai"])
      expect(() =>
        parseSetupCommand({ op: "local.start", keys: { [provider]: "x" } }),
      ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.start", keys: { livekit: "x" } }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.start", keys: { composio: "a b" } }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({
        op: "local.start",
        keys: { composio: "x".repeat(513) },
      }),
    ).toThrow();
    // A rejected key is not repeated in the error.
    let message = "";
    try {
      parseSetupCommand({
        op: "local.start",
        keys: { composio: "secret value" },
      });
    } catch (error) {
      message = String(error);
    }
    expect(message).not.toContain("secret value");
  });

  it("rejects unknown commands and extra fields", () => {
    expect(() => parseSetupCommand({ op: "shell.exec" })).toThrow();
    expect(() => parseSetupCommand({ op: "finish", path: "/" })).toThrow();
    expect(() => parseSetupCommand({ op: "prevent-sleep.set" })).toThrow();
    expect(() => parseSetupCommand({ op: "docker.open" })).toThrow();
    // The page never names a folder or a source; the main process asks the
    // user, and the source is the app's own.
    expect(() =>
      parseSetupCommand({ op: "local.location.pick", path: "/" }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.start", location: "/" }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.start", source: "checkout" }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.start", runtime: "local-models" }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.start", models: ["decision"] }),
    ).toThrow();
    // The sign-in page is the runtime's own; the page never names a URL,
    // and switching names one of the runtimes that sign in.
    expect(() =>
      parseSetupCommand({ op: "local.signin.open", url: "https://x.test" }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.signin.start", code: "  " }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.signin.switch", runtime: "local" }),
    ).toThrow();
    // Copying takes what the step shows, never text from the page.
    expect(() =>
      parseSetupCommand({ op: "local.signin.copy", what: "password" }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.signin.copy", what: "url", text: "x" }),
    ).toThrow();
    expect(() =>
      parseSetupCommand({ op: "local.signin.start", device: false }),
    ).toThrow();
    // Setup no longer opens the account file's location.
    expect(() => parseSetupCommand({ op: "local.account.reveal" })).toThrow();
    expect(() => parseSetupCommand({ op: "local.account.show" })).toThrow();
    // Task access modes were removed with the runtime host.
    expect(() =>
      parseSetupCommand({ op: "sandbox.set", mode: "ask" }),
    ).toThrow();
    // Full Disk Access has no prompt; only System Settings grants it.
    expect(() =>
      parseSetupCommand({ op: "permission.request", id: "full-disk" }),
    ).toThrow();
  });

  it("accepts only exact allowlisted HTTPS URLs for external.open", () => {
    for (const url of SETUP_EXTERNAL_URLS)
      expect(parseSetupCommand({ op: "external.open", url })).toEqual({
        op: "external.open",
        url,
      });

    for (const url of [
      INKLING_2_MINI_HF_URL,
      INKLING_2_MINI_ANNOUNCEMENT_URL,
      "https://evil.example.com/",
      "http://thinkingmachines.ai/news/inkling-2-mini/",
      `${INKLING_2_MINI_ANNOUNCEMENT_URL}?ref=test`,
      `${INKLING_2_MINI_ANNOUNCEMENT_URL}#top`,
      `${INKLING_2_MINI_ANNOUNCEMENT_URL}extra`,
      "javascript:alert(1)",
      "file:///etc/passwd",
      "",
    ])
      expect(() => parseSetupCommand({ op: "external.open", url })).toThrow();

    expect(() => parseSetupCommand({ op: "external.open" })).toThrow();
    expect(() =>
      parseSetupCommand({
        op: "external.open",
        url: INKLING_2_MINI_ANNOUNCEMENT_URL,
        extra: true,
      }),
    ).toThrow();
  });

  it("validates driver update setup commands strictly", () => {
    expect(
      parseSetupCommand({
        op: "driver.start-install",
        requiredCuda: "13.0",
      }),
    ).toEqual({
      op: "driver.start-install",
      requiredCuda: "13.0",
    });
    expect(parseSetupCommand({ op: "driver.clear-state" })).toEqual({
      op: "driver.clear-state",
    });
    expect(() =>
      parseSetupCommand({
        op: "driver.start-install",
        requiredCuda: "13.0; rm -rf /",
      }),
    ).toThrow();
  });

  it("accepts the setup sources' commands", () => {
    expect(
      parseSetupCommand({ op: "local.start", runtime: "subscription" }),
    ).toEqual({ op: "local.start", runtime: "subscription" });
    // BYOK and a subscription no longer take the local model along.
    expect(() =>
      parseSetupCommand({
        op: "local.start",
        runtime: "subscription",
        background: true,
      }),
    ).toThrow();
    for (const command of [
      { op: "local.runtimes.check" },
      { op: "local.runtime.install", runtime: "pi" },
      { op: "local.runtime.signin", runtime: "codex", device: true },
      { op: "local.runtime.code", runtime: "claude", code: "abc#def" },
      { op: "local.runtime.cancel", runtime: "claude" },
      { op: "local.runtime.open", runtime: "codex" },
      { op: "local.runtime.copy", runtime: "codex", what: "code" },
      { op: "local.leave-local" },
      { op: "local.model.check", model: "inkling-2-mini:UD-Q4_K_M" },
      { op: "local.model.check", model: "Qwen3-4B:Q4_K_M" },
      { op: "local.model.check", model: "sensevoice-small" },
      {
        op: "local.start",
        runtime: "local",
        model: "qwen3.6-35b-a3b:UD-IQ4_XS",
      },
    ])
      expect(parseSetupCommand(command)).toEqual(command);
    for (const model of [
      "",
      "--llm",
      "../x:y",
      ":Q4",
      "a b",
      "a".repeat(161),
      `a:${"b".repeat(160)}`,
    ])
      expect(() =>
        parseSetupCommand({ op: "local.model.check", model }),
      ).toThrow();
    for (const command of [
      { op: "local.runtime.install", runtime: "bash" },
      // Pi has no sign-in of its own.
      { op: "local.runtime.signin", runtime: "pi" },
      { op: "local.runtime.code", runtime: "claude", code: " " },
      // Setup creates the owner account itself; the page never picks one.
      {
        op: "local.start",
        account: { email: "me@example.com", password: "my own pass 1" },
      },
    ])
      expect(() => parseSetupCommand(command)).toThrow();
  });

  it("takes a new owner password the server would", () => {
    for (const password of ["a-new-pass", "x".repeat(256), "spaces are ok 1"])
      expect(
        parseSetupCommand({ op: "local.account.password", password }),
      ).toEqual({ op: "local.account.password", password });
    for (const command of [
      { op: "local.account.password", password: "1234567" },
      { op: "local.account.password", password: "x".repeat(257) },
      { op: "local.account.password", password: "has\nnewline" },
      { op: "local.account.password", password: "tab\there!!" },
      { op: "local.account.password", password: "del\u007fchar" },
      { op: "local.account.password" },
      { op: "local.account.password", password: 12345678 },
      {
        op: "local.account.password",
        password: "a-new-pass",
        email: "me@example.com",
      },
    ])
      expect(() => parseSetupCommand(command)).toThrow();
  });

  it("validates local.pi.prewarm sources strictly", () => {
    for (const source of ["local", "byok", "pi"] as const) {
      expect(parseSetupCommand({ op: "local.pi.prewarm", source })).toEqual({
        op: "local.pi.prewarm",
        source,
      });
    }
    for (const command of [
      { op: "local.pi.prewarm" },
      { op: "local.pi.prewarm", source: "codex" },
      { op: "local.pi.prewarm", source: "claude" },
      { op: "local.pi.prewarm", source: "subscription" },
      { op: "local.pi.prewarm", source: "recommended" },
      { op: "local.pi.prewarm", source: "byok", path: "/bin/pi" },
    ]) {
      expect(() => parseSetupCommand(command)).toThrow();
    }
  });

  it("validates optional profile name with UTF-8 byte limit on local.start", () => {
    const fortyThreeByteChars = "\u4e2d".repeat(40); // 120 UTF-8 bytes
    const fortyOneThreeByteChars = "\u4e2d".repeat(41); // 123 UTF-8 bytes

    expect(
      parseSetupCommand({
        op: "local.start",
        runtime: "local",
        profile: { name: "  Alex Rivera  " },
      }),
    ).toEqual({
      op: "local.start",
      runtime: "local",
      profile: { name: "Alex Rivera" },
    });
    expect(
      parseSetupCommand({
        op: "local.start",
        profile: { name: "a".repeat(120) },
      }),
    ).toEqual({
      op: "local.start",
      profile: { name: "a".repeat(120) },
    });
    expect(
      parseSetupCommand({
        op: "local.start",
        profile: { name: fortyThreeByteChars },
      }),
    ).toEqual({
      op: "local.start",
      profile: { name: fortyThreeByteChars },
    });

    const validJpeg = "data:image/jpeg;base64,/9j/4AAQSkZJRg==";
    const validPng = "data:image/png;base64,iVBORw0KGgo=";
    expect(
      parseSetupCommand({
        op: "local.start",
        profile: { name: "Alex", avatarImage: validJpeg },
      }),
    ).toEqual({
      op: "local.start",
      profile: { name: "Alex", avatarImage: validJpeg },
    });
    expect(
      parseSetupCommand({
        op: "local.start",
        profile: { name: "Alex", avatarImage: validPng },
      }),
    ).toEqual({
      op: "local.start",
      profile: { name: "Alex", avatarImage: validPng },
    });

    const maxPrefix = "data:image/jpeg;base64,";
    const oversizedAvatar =
      maxPrefix + "A".repeat(524288 - maxPrefix.length + 1);

    for (const profile of [
      { name: "   " },
      { name: "a".repeat(121) },
      { name: fortyOneThreeByteChars },
      { name: "Alex", avatarImage: "data:image/webp;base64,UklGRh4=" },
      { name: "Alex", avatarImage: "https://example.com/avatar.png" },
      { name: "Alex", avatarImage: oversizedAvatar },
      { name: "Alex", extra: true },
    ]) {
      expect(() => parseSetupCommand({ op: "local.start", profile })).toThrow();
    }
  });
});
