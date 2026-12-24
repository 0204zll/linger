import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import {
  mkdtemp,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  writeFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { createTeamHubClient } from "./http-client.js";
import { executeFileCommand } from "./file-executor.js";
import { displayText } from "./display-text.js";
import { requestUrlText } from "./test-support/fetch-text.js";

const execFileAsync = promisify(execFile);
const saveCommandQuotes = [
  "'",
  "\u2018",
  "\u2019",
  "\u201a",
  "\u201b",
] as const;
const digest = (content: string) =>
  createHash("sha256").update(content).digest("hex");
async function createFixture() {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-files-"));
  const source = path.join(cwd, "report.md");
  await writeFile(source, "original");
  const fetcher = vi
    .fn<typeof fetch>()
    .mockImplementation(async (_url, options) => {
      const content = await (options!.body as Blob).text();
      return Response.json({
        document_id: "document_abc",
        revision_id: "revision_two",
        history_entry_id: "history_two",
        sha256: digest(content),
        unchanged: false,
        read_only: false,
      });
    });
  const client = createTeamHubClient(
    {
      url: "https://teamhub.example",
      token: "th_agent_fixture",
      identityKey: digest("fixture-agent"),
      scope: { kind: "room", id: "room_one" },
    },
    { fetch: fetcher },
  );
  return { cwd, source, fetcher, client };
}
type Fixture = Awaited<ReturnType<typeof createFixture>>;
async function withFixture<T>(run: (f: Fixture) => Promise<T>): Promise<T> {
  const f = await createFixture();
  try {
    return await run(f);
  } finally {
    await rm(f.cwd, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  }
}
async function trackedCopy(f: Fixture) {
  await rm(f.source);
  f.fetcher.mockResolvedValueOnce(
    new Response("original", {
      headers: {
        "x-content-sha256": digest("original"),
        "x-document-version-id": "revision_one",
        "x-document-read-only": "true",
        "x-document-filename": Buffer.from("report.md").toString("base64url"),
      },
    }),
  );
  await executeFileCommand(
    {
      route: "docs/get",
      body: { name: "document_abc", target_path: f.source, format: "html" },
    },
    f.client,
    async () => {},
  );
  f.fetcher.mockClear();
}
const replaceCommand = (file_path: string) => ({
  route: "docs/replace",
  body: { file_path, document_id: "document_abc" },
});
async function downloadWithQuotedTarget(
  f: Fixture,
  quote: string,
  readOnly: boolean,
): Promise<{ saved: Record<string, unknown>; target: string }> {
  const target = path.join(
    f.cwd,
    `Rapport é file${quote}; Write-Output INJECTED; #.md`,
  );
  f.fetcher.mockResolvedValue(
    new Response("downloaded", {
      headers: {
        "x-content-sha256": digest("downloaded"),
        "x-document-version-id": "version_download",
        "x-document-read-only": String(readOnly),
        "x-document-filename": Buffer.from("report.md").toString("base64url"),
      },
    }),
  );
  let saved: Record<string, unknown> = {};
  await executeFileCommand(
    {
      route: "docs/get",
      body: {
        name: "document_abc",
        target_path: target,
        ...(readOnly ? { format: "blocks" } : {}),
      },
    },
    f.client,
    async (result) => {
      saved = result;
    },
  );
  return { saved, target };
}
describe("independent CLI local files", () => {
  it.concurrent.each(["publish", "update", "tree", "unknown"])(
    "rejects removed or unknown route %s before filesystem or network access",
    async (route) =>
      withFixture(async (f) => {
        await expect(
          executeFileCommand({ route, body: {} }, f.client, async () => {}),
        ).rejects.toMatchObject({ code: "invalid_input" });
        expect(f.fetcher).not.toHaveBeenCalled();
      }),
  );
  it.concurrent.each([".teamhub", ".agents", ".git", "node_modules"])(
    "rejects direct and symlink ancestor access to %s before network",
    async (name) =>
      withFixture(async (f) => {
        const secret = path.join(f.cwd, name, "private");
        await mkdir(secret, { recursive: true });
        await writeFile(
          path.join(secret, "credential"),
          "private-token-never-upload",
        );
        const alias = path.join(f.cwd, "innocent");
        await symlink(path.dirname(secret), alias, "junction");
        for (const file_path of [
          secret,
          path.join(alias, "private"),
          path.join(alias, "private", "credential"),
        ]) {
          await expect(
            executeFileCommand(
              {
                route: "docs/replace",
                body: { file_path, document_id: "document_abc" },
              },
              f.client,
              async () => {},
            ),
          ).rejects.toMatchObject({ code: "forbidden" });
        }
        expect(f.fetcher).not.toHaveBeenCalled();
      }),
  );
  it.concurrent.each(
    [
      ".env",
      ".env.production",
      ".env.example",
      "node_modules/private.txt",
    ].flatMap((name) =>
      ["direct", "symlink alias"].map((access) => ({ name, access })),
    ),
  )(
    "rejects nested $name through $access before upload",
    async ({ name, access }) =>
      withFixture(async (f) => {
        const source = path.join(f.cwd, "nested", name);
        await mkdir(path.dirname(source), { recursive: true });
        await writeFile(source, "FAKE_PRIVATE_SENTINEL=fixture-only");
        let target =
          access === "direct" ? source : path.join(f.cwd, "public.txt");
        if (access !== "direct") {
          if (process.platform === "win32") {
            const fixtureRoot = process.env.LINGER_TEST_WINDOWS_FILE_LINKS;
            if (!fixtureRoot)
              throw new Error("LINGER_TEST_WINDOWS_FILE_LINKS is required");
            const directory = (
              {
                ".env": "env",
                ".env.production": "env-production",
                ".env.example": "env-example",
                "node_modules/private.txt": "node-modules",
              } as Record<string, string>
            )[name]!;
            target = path.join(fixtureRoot, directory, "public.txt");
          } else await symlink(source, target);
        }
        await expect(
          executeFileCommand(replaceCommand(target), f.client, async () => {}),
        ).rejects.toMatchObject({ code: "forbidden" });
        expect(f.fetcher).not.toHaveBeenCalled();
      }),
  );
  // Spawns a child process and syncs files on disk; under CI load this exceeds the 5s default.
  it.concurrent(
    "replaces tracked native bytes with the captured revision CAS",
    async () =>
      withFixture(async (f) => {
        await trackedCopy(f);
        await writeFile(f.source, "edited");
        const emit = vi.fn<(result: Record<string, unknown>) => Promise<void>>(
          async () => {},
        );
        await executeFileCommand(replaceCommand(f.source), f.client, emit);
        const endpoint = new URL(displayText(f.fetcher.mock.calls[0]![0]));
        expect(endpoint.pathname).toBe("/api/agent/v1/files/document_abc/body");
        expect(endpoint.searchParams.get("base_revision_id")).toBe(
          "revision_one",
        );
        expect(endpoint.searchParams.get("operation_id")).toMatch(
          /^docs-replace:[0-9a-f]{64}$/,
        );
        for (const key of [
          "tenant_id",
          "agent_id",
          "context_session_id",
          "context_generation_id",
          "file_path",
        ])
          expect(endpoint.searchParams.has(key)).toBe(false);
        expect(await (f.fetcher.mock.calls[0]![1]!.body as Blob).text()).toBe(
          "edited",
        );
        expect(emit.mock.calls[0]![0]).toMatchObject({
          status: "replaced",
          document_id: "document_abc",
          revision_id: "revision_two",
          history_entry_id: "history_two",
        });
      }),
    30_000,
  );
  it.concurrent(
    "requires the exact downloaded Document identity before replacing",
    async () =>
      withFixture(async (f) => {
        await expect(
          executeFileCommand(
            replaceCommand(f.source),
            f.client,
            async () => {},
          ),
        ).rejects.toMatchObject({ code: "invalid_input" });
        await trackedCopy(f);
        await expect(
          executeFileCommand(
            {
              route: "docs/replace",
              body: { file_path: f.source, document_id: "document_other" },
            },
            f.client,
            async () => {},
          ),
        ).rejects.toMatchObject({ code: "invalid_input" });
        expect(f.fetcher).not.toHaveBeenCalled();
      }),
    45_000,
  );
  it.concurrent(
    "preserves local edits and the captured baseline after CAS rejection",
    async () =>
      withFixture(async (f) => {
        await trackedCopy(f);
        await writeFile(f.source, "edited");
        const normal = f.fetcher.getMockImplementation()!;
        f.fetcher.mockResolvedValueOnce(
          Response.json(
            { error: { code: "version_conflict", message: "Concurrent edit" } },
            { status: 409 },
          ),
        );
        await expect(
          executeFileCommand(
            replaceCommand(f.source),
            f.client,
            async () => {},
          ),
        ).rejects.toMatchObject({ code: "version_conflict" });
        expect(await readFile(f.source, "utf8")).toBe("edited");
        f.fetcher.mockImplementation(normal);
        await executeFileCommand(
          replaceCommand(f.source),
          f.client,
          async () => {},
        );
        const endpoints = f.fetcher.mock.calls.map(
          ([url]) => new URL(requestUrlText(url)),
        );
        expect(
          endpoints.map((url) => url.searchParams.get("base_revision_id")),
        ).toEqual(["revision_one", "revision_one"]);
        expect(endpoints.every((url) => url.pathname.endsWith("/body"))).toBe(
          true,
        );
      }),
    30_000,
  );
  it.concurrent(
    "keeps the downloaded base after a lost response so a retry is checked by TeamHub's CAS",
    async () =>
      withFixture(async (f) => {
        await trackedCopy(f);
        await writeFile(f.source, "edited");
        const normal = f.fetcher.getMockImplementation()!;
        f.fetcher.mockRejectedValueOnce(new Error("response lost"));
        const command = replaceCommand(f.source);
        await expect(
          executeFileCommand(command, f.client, async () => {}),
        ).rejects.toMatchObject({ code: "outcome_unknown" });
        await writeFile(f.source, "new local edit");
        f.fetcher.mockImplementation(normal);
        await executeFileCommand(command, f.client, async () => {});
        const urls = f.fetcher.mock.calls.map(
          ([url]) => new URL(requestUrlText(url)),
        );
        expect(urls[1]!.searchParams.get("base_revision_id")).toBe(
          urls[0]!.searchParams.get("base_revision_id"),
        );
        expect(urls[1]!.searchParams.get("operation_id")).not.toBe(
          urls[0]!.searchParams.get("operation_id"),
        );
        expect(await (f.fetcher.mock.calls[1]![1]!.body as Blob).text()).toBe(
          "new local edit",
        );
      }),
    30_000,
  );
  it.concurrent(
    "records a committed replacement before output, so a rerun after a stdout failure writes nothing",
    async () =>
      withFixture(async (f) => {
        await trackedCopy(f);
        await writeFile(f.source, "edited");
        const command = replaceCommand(f.source);
        await expect(
          executeFileCommand(command, f.client, async () => {
            throw new Error("EPIPE");
          }),
        ).rejects.toThrow("EPIPE");
        const emit = vi.fn(async () => {});
        await executeFileCommand(command, f.client, emit);
        expect(f.fetcher).toHaveBeenCalledTimes(1);
        expect(emit.mock.calls[0]).toBeDefined();
      }),
    30_000,
  );
  it.concurrent(
    "downloads on the local machine and verifies digest before installation",
    async () =>
      withFixture(async (f) => {
        const target = path.join(f.cwd, "download.md");
        f.fetcher.mockResolvedValue(
          new Response("downloaded", {
            headers: {
              "x-content-sha256": digest("downloaded"),
              "x-document-version-id": "version_download",
              "x-document-read-only": "false",
              "x-document-filename":
                Buffer.from("download.md").toString("base64url"),
            },
          }),
        );
        await executeFileCommand(
          {
            route: "docs/get",
            body: { name: "document_abc", target_path: target },
          },
          f.client,
          async () => {},
        );
        expect(await readFile(target, "utf8")).toBe("downloaded");
        expect(displayText(f.fetcher.mock.calls[0]![0])).toContain(
          "/api/agent/v1/files/document_abc/content",
        );
      }),
    30_000,
  );
  it.concurrent.each(saveCommandQuotes)(
    "omits native shell save command for writable downloads (%s)",
    async (quote) =>
      withFixture(async (f) => {
        const { saved } = await downloadWithQuotedTarget(f, quote, false);
        expect(saved).not.toHaveProperty("save_command");
        expect(saved).not.toHaveProperty("save_command_shell");
        expect(saved).not.toHaveProperty("save_command_bash");
      }),
    30_000,
  );
  // Keep serial as a concurrency barrier: each quote variant exercises real
  // Windows DACL protection before the single batched PowerShell check.
  it("emits a native shell save command without executing path text", async () => {
    const cases: Array<{ command: string; expectedPath: string }> = [];
    for (let index = 0; index < saveCommandQuotes.length; index += 2) {
      const batch = await Promise.all(
        saveCommandQuotes.slice(index, index + 2).map((quote) =>
          withFixture(async (f) => {
            const { saved, target } = await downloadWithQuotedTarget(
              f,
              quote,
              true,
            );
            if (process.platform === "win32") {
              expect(saved.save_command_shell).toBe("powershell");
              expect(saved.save_command_bash).toEqual(expect.any(String));
            }
            return {
              command: String(saved.save_command),
              expectedPath: await realpath(target),
            };
          }),
        ),
      );
      cases.push(...batch);
    }
    if (process.platform === "win32") {
      // Batch all 5 quote variants into one PowerShell invocation to avoid
      // spawning 5 cold WindowsPowerShell processes in CI.
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false)",
        "$results = New-Object System.Collections.ArrayList",
        "function teamhub { $null = $results.Add(($args | ConvertTo-Json -Compress)) }",
        ...cases.map((entry) => entry.command),
        "'[' + ($results -join ',') + ']'",
      ].join("\n");
      const { stdout } = await execFileAsync(
        path.join(
          process.env.SystemRoot!,
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          Buffer.from(script, "utf16le").toString("base64"),
        ],
        { encoding: "utf8" },
      );
      const parsedArgs = JSON.parse(stdout) as string[][];
      expect(parsedArgs).toEqual(
        cases.map((entry) => [
          "docs",
          "replace",
          "document_abc",
          entry.expectedPath,
        ]),
      );
      return;
    }
    const parsedArgs = await Promise.all(
      cases.map(async (entry) => {
        const { stdout } = await execFileAsync(
          "/bin/sh",
          ["-c", `teamhub() { printf '%s\\n' "$@"; }; ${entry.command}`],
          { encoding: "utf8" },
        );
        return stdout.trimEnd().split("\n");
      }),
    );
    expect(parsedArgs).toEqual(
      cases.map((entry) => [
        "docs",
        "replace",
        "document_abc",
        entry.expectedPath,
      ]),
    );
  }, 60_000);
  // Keep serial: on Windows this renames a prepared symlink out of the shared
  // LINGER_TEST_WINDOWS_FILE_LINKS directory.
  it("refuses symlink sources", async () =>
    withFixture(async (f) => {
      await trackedCopy(f);
      await rm(f.source);
      const actual = path.join(f.cwd, "actual.md");
      await writeFile(actual, "original");
      const alias = f.source;
      if (process.platform === "win32") {
        const fixtureRoot = process.env.LINGER_TEST_WINDOWS_FILE_LINKS;
        if (!fixtureRoot)
          throw new Error("LINGER_TEST_WINDOWS_FILE_LINKS is required");
        await rename(
          path.join(fixtureRoot, "tracked-original", "prepared-link"),
          alias,
        );
      } else await symlink(actual, alias);
      await expect(
        executeFileCommand(replaceCommand(alias), f.client, async () => {}),
      ).rejects.toMatchObject({ code: "invalid_path" });
      expect(f.fetcher).not.toHaveBeenCalled();
    }));
  it.concurrent(
    "rejects damaged downloads and preserves an existing local file",
    async () =>
      withFixture(async (f) => {
        const target = path.join(f.cwd, "download.md");
        const headers = {
          "x-content-sha256": digest("expected"),
          "x-document-version-id": "version_one",
          "x-document-read-only": "false",
          "x-document-filename":
            Buffer.from("download.md").toString("base64url"),
        };
        f.fetcher.mockResolvedValueOnce(new Response("damaged", { headers }));
        const command = {
          route: "docs/get",
          body: { name: "document_abc", target_path: target },
        };
        await expect(
          executeFileCommand(command, f.client, async () => {}),
        ).rejects.toMatchObject({ code: "invalid_response" });
        await expect(readFile(target)).rejects.toMatchObject({
          code: "ENOENT",
        });
        await writeFile(target, "local work");
        f.fetcher.mockResolvedValueOnce(new Response("expected", { headers }));
        await expect(
          executeFileCommand(command, f.client, async () => {}),
        ).rejects.toMatchObject({ code: "file_exists" });
        expect(await readFile(target, "utf8")).toBe("local work");
      }),
    45_000,
  );

  it.concurrent(
    "publishes a Skill folder without creating .teamhub working-copy state",
    async () =>
      withFixture(async (f) => {
        const skillDir = path.join(f.cwd, "demo-skill");
        await mkdir(skillDir, { recursive: true });
        await writeFile(
          path.join(skillDir, "SKILL.md"),
          "---\nname: demo-skill\ndescription: Demo skill fixture\n---\n\nHello.\n",
        );
        f.fetcher.mockResolvedValueOnce(
          Response.json({
            skill_id: "skill_1",
            version_id: "ver_1",
            replayed: false,
          }),
        );
        const emit = vi.fn<(result: Record<string, unknown>) => Promise<void>>(
          async () => {},
        );
        await executeFileCommand(
          {
            route: "skill/publish",
            body: { folder_path: skillDir },
          },
          f.client,
          emit,
        );
        expect(emit).toHaveBeenCalledWith(
          expect.objectContaining({ status: "published", skill_id: "skill_1" }),
        );
        await expect(
          readFile(path.join(f.cwd, ".teamhub", "files")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        await expect(
          realpath(path.join(f.cwd, ".teamhub")),
        ).rejects.toMatchObject({
          code: "ENOENT",
        });
      }),
  );

  it.concurrent(
    "stores working-copy metadata under stateRoot without creating .teamhub in the output directory",
    async () =>
      withFixture(async (f) => {
        const stateRoot = path.join(f.cwd, "state-root", "nested");
        const outputDir = path.join(f.cwd, "output");
        await mkdir(outputDir, { recursive: true });
        const target = path.join(outputDir, "report.md");
        f.fetcher.mockResolvedValueOnce(
          new Response("original", {
            headers: {
              "x-content-sha256": digest("original"),
              "x-document-version-id": "revision_one",
              "x-document-read-only": "true",
              "x-document-filename":
                Buffer.from("report.md").toString("base64url"),
            },
          }),
        );
        await executeFileCommand(
          {
            route: "docs/get",
            body: { name: "document_abc", target_path: target, format: "html" },
          },
          f.client,
          async () => {},
          undefined,
          stateRoot,
        );
        expect(await readFile(target, "utf8")).toBe("original");
        await expect(
          realpath(path.join(outputDir, ".teamhub")),
        ).rejects.toMatchObject({ code: "ENOENT" });
        const stateFilesDir = path.join(stateRoot, ".teamhub", "files");
        const buckets = await readdir(stateFilesDir);
        expect(buckets).toHaveLength(1);
        expect(buckets[0]).toMatch(/^[0-9a-f]{64}$/u);
        const records = await readdir(path.join(stateFilesDir, buckets[0]!));
        expect(records.length).toBeGreaterThan(0);
        expect(
          records.every((name) => /^[0-9a-f]{64}\.json$/u.test(name)),
        ).toBe(true);

        await writeFile(target, "edited");
        const emit = vi.fn<(result: Record<string, unknown>) => Promise<void>>(
          async () => {},
        );
        f.fetcher.mockClear();
        await executeFileCommand(
          replaceCommand(target),
          f.client,
          emit,
          undefined,
          stateRoot,
        );
        const endpoint = new URL(displayText(f.fetcher.mock.calls[0]![0]));
        expect(endpoint.searchParams.get("base_revision_id")).toBe(
          "revision_one",
        );
        expect(emit.mock.calls[0]![0]).toMatchObject({
          status: "replaced",
          document_id: "document_abc",
          revision_id: "revision_two",
        });
        await expect(
          realpath(path.join(outputDir, ".teamhub")),
        ).rejects.toMatchObject({ code: "ENOENT" });
      }),
    30_000,
  );

  it.concurrent(
    "isolates same-basename files in different output directories under one stateRoot",
    async () =>
      withFixture(async (f) => {
        const stateRoot = path.join(f.cwd, "shared-state");
        const dirA = path.join(f.cwd, "dir-a");
        const dirB = path.join(f.cwd, "dir-b");
        await mkdir(dirA, { recursive: true });
        await mkdir(dirB, { recursive: true });
        const fileA = path.join(dirA, "report.md");
        const fileB = path.join(dirB, "report.md");

        f.fetcher
          .mockResolvedValueOnce(
            new Response("content-a", {
              headers: {
                "x-content-sha256": digest("content-a"),
                "x-document-version-id": "rev_a1",
                "x-document-read-only": "true",
                "x-document-filename":
                  Buffer.from("report.md").toString("base64url"),
              },
            }),
          )
          .mockResolvedValueOnce(
            new Response("content-b", {
              headers: {
                "x-content-sha256": digest("content-b"),
                "x-document-version-id": "rev_b1",
                "x-document-read-only": "true",
                "x-document-filename":
                  Buffer.from("report.md").toString("base64url"),
              },
            }),
          );

        await executeFileCommand(
          {
            route: "docs/get",
            body: { name: "document_aaa", target_path: fileA, format: "html" },
          },
          f.client,
          async () => {},
          undefined,
          stateRoot,
        );
        await executeFileCommand(
          {
            route: "docs/get",
            body: { name: "document_bbb", target_path: fileB, format: "html" },
          },
          f.client,
          async () => {},
          undefined,
          stateRoot,
        );

        await writeFile(fileA, "edited-a");
        await writeFile(fileB, "edited-b");
        f.fetcher.mockClear();

        f.fetcher
          .mockResolvedValueOnce(
            Response.json({
              document_id: "document_aaa",
              revision_id: "rev_a2",
              history_entry_id: "hist_a2",
              sha256: digest("edited-a"),
              unchanged: false,
              read_only: false,
            }),
          )
          .mockResolvedValueOnce(
            Response.json({
              document_id: "document_bbb",
              revision_id: "rev_b2",
              history_entry_id: "hist_b2",
              sha256: digest("edited-b"),
              unchanged: false,
              read_only: false,
            }),
          );

        await executeFileCommand(
          {
            route: "docs/replace",
            body: { file_path: fileA, document_id: "document_aaa" },
          },
          f.client,
          async () => {},
          undefined,
          stateRoot,
        );
        await executeFileCommand(
          {
            route: "docs/replace",
            body: { file_path: fileB, document_id: "document_bbb" },
          },
          f.client,
          async () => {},
          undefined,
          stateRoot,
        );

        const urlA = new URL(displayText(f.fetcher.mock.calls[0]![0]));
        const urlB = new URL(displayText(f.fetcher.mock.calls[1]![0]));
        expect(urlA.pathname).toBe("/api/agent/v1/files/document_aaa/body");
        expect(urlA.searchParams.get("base_revision_id")).toBe("rev_a1");
        expect(urlB.pathname).toBe("/api/agent/v1/files/document_bbb/body");
        expect(urlB.searchParams.get("base_revision_id")).toBe("rev_b1");
      }),
    45_000,
  );

  it.concurrent(
    "falls back read-only to legacy output-directory metadata and migrates updates to stateRoot",
    async () =>
      withFixture(async (f) => {
        // Simulate a pre-upgrade download that stored metadata in <outputDir>/.teamhub/files/<identityKey>.
        await trackedCopy(f);
        await writeFile(f.source, "edited");

        const stateRoot = path.join(f.cwd, "new-state-root");
        const emit = vi.fn<(result: Record<string, unknown>) => Promise<void>>(
          async () => {},
        );
        await executeFileCommand(
          replaceCommand(f.source),
          f.client,
          emit,
          undefined,
          stateRoot,
        );
        const endpoint = new URL(displayText(f.fetcher.mock.calls[0]![0]));
        expect(endpoint.searchParams.get("base_revision_id")).toBe(
          "revision_one",
        );
        expect(emit.mock.calls[0]![0]).toMatchObject({
          status: "replaced",
          document_id: "document_abc",
          revision_id: "revision_two",
        });

        // Remove the legacy .teamhub directory and verify subsequent replace uses the migrated base in stateRoot.
        await rm(path.join(f.cwd, ".teamhub"), {
          recursive: true,
          force: true,
        });
        await writeFile(f.source, "edited again");
        f.fetcher.mockClear();
        await executeFileCommand(
          replaceCommand(f.source),
          f.client,
          async () => {},
          undefined,
          stateRoot,
        );
        const secondEndpoint = new URL(
          displayText(f.fetcher.mock.calls[0]![0]),
        );
        expect(secondEndpoint.searchParams.get("base_revision_id")).toBe(
          "revision_two",
        );
        await expect(
          realpath(path.join(f.cwd, ".teamhub")),
        ).rejects.toMatchObject({
          code: "ENOENT",
        });
      }),
    30_000,
  );
});
