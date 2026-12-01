import { expect, it, vi } from "vitest";
import { runDaemonModelSource } from "./daemon-model-source.js";

it("returns null when no daemon executable is configured", async () => {
  const result = await runDaemonModelSource(["status", "--json"], {
    env: { PATH: "" },
  });
  expect(result).toBeNull();
});

it("invokes linger-computer-daemon model-source with stdin and options", async () => {
  const run = vi.fn(async () => ({
    code: 0,
    stdout: JSON.stringify({ ok: true }),
    stderr: "",
  }));
  const signal = new AbortController().signal;
  const result = await runDaemonModelSource(
    ["check", "--config-stdin", "--json"],
    {
      daemonExecutable: "/mock/linger-computer-daemon",
      input: '{"baseUrl":"https://api.example.com"}',
      timeoutMs: 15_000,
      signal,
      run,
    },
  );
  expect(result).toEqual({
    code: 0,
    stdout: '{"ok":true}',
    stderr: "",
  });
  expect(run).toHaveBeenCalledWith(
    "/mock/linger-computer-daemon",
    ["model-source", "check", "--config-stdin", "--json"],
    expect.objectContaining({
      input: '{"baseUrl":"https://api.example.com"}',
      timeoutMs: 15_000,
      signal,
    }),
  );
});

it.each([
  "linger-computer-daemon requires --config <path>",
  "unknown command: model-source",
  "flag provided but not defined: -state-dir",
])(
  "returns null when a pre-direct-Pi daemon rejects model-source (%s)",
  async (stderr) => {
    const run = vi.fn(async () => ({
      code: 1,
      stdout: "",
      stderr,
    }));
    const result = await runDaemonModelSource(["status", "--json"], {
      daemonExecutable: "/mock/old-linger-computer-daemon",
      run,
    });
    expect(result).toBeNull();
  },
);

it("preserves structured JSON errors returned by a compatible daemon", async () => {
  const run = vi.fn(async () => ({
    code: 1,
    stdout: JSON.stringify({ code: "BYOK_UNREACHABLE", message: "down" }),
    stderr: "requires --config",
  }));
  const result = await runDaemonModelSource(["status", "--json"], {
    daemonExecutable: "/mock/new-linger-computer-daemon",
    run,
  });
  expect(result).toEqual({
    code: 1,
    stdout: '{"code":"BYOK_UNREACHABLE","message":"down"}',
    stderr: "requires --config",
  });
});
