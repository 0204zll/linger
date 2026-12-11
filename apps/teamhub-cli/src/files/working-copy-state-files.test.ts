import { afterEach, describe, expect, it } from "vitest";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createHostTeamHubWorkingCopyStateFiles } from "./teamhub-workspace-files.js";

const STATE_FILE = `${"a".repeat(64)}.json`;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) =>
      rm(root, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 50,
      }),
    ),
  );
});
async function fixture() {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "teamhub-pinned-state-")),
  );
  roots.push(root);
  const files = createHostTeamHubWorkingCopyStateFiles({
    workspacePath: root,
    namespace: "identity",
    signal: new AbortController().signal,
  });
  return { root, files };
}

describe("pinned working-copy metadata", () => {
  it("retains a record across a failed operation and a fresh handle", async () => {
    const { files } = await fixture();
    await expect(
      files.withPinnedDirectory(async (pinned) => {
        await pinned.write(STATE_FILE, Buffer.from("accepted receipt"));
        throw new Error("EPIPE");
      }),
    ).rejects.toThrow("EPIPE");
    await files.withPinnedDirectory(async (pinned) => {
      expect((await pinned.read(STATE_FILE, 100))?.toString()).toBe(
        "accepted receipt",
      );
    });
  });

  it("rejects a directory replaced by a symlink before writing outside metadata", async () => {
    const { root, files } = await fixture();
    const outside = path.join(root, "outside");
    await mkdir(outside);
    await expect(
      files.withPinnedDirectory(async (pinned) => {
        await rename(files.key, files.key + "-moved");
        await symlink(outside, files.key, "junction");
        await pinned.write(STATE_FILE, Buffer.from("must not escape"));
      }),
    ).rejects.toMatchObject({ code: "state_unavailable" });
    await expect(
      readFile(path.join(outside, STATE_FILE)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a replaced ancestor while retaining metadata in the original tree", async () => {
    const { root, files } = await fixture();
    const outside = path.join(root, "outside");
    await mkdir(path.join(outside, "files", "identity"), { recursive: true });
    await expect(
      files.withPinnedDirectory(async (pinned) => {
        await pinned.write(STATE_FILE, Buffer.from("original receipt"));
        await rename(path.join(root, ".teamhub"), path.join(root, "moved"));
        await symlink(outside, path.join(root, ".teamhub"), "junction");
        await pinned.write(STATE_FILE, Buffer.from("must not escape"));
      }),
    ).rejects.toMatchObject({ code: "state_unavailable" });
    expect(
      await readFile(
        path.join(root, "moved/files/identity", STATE_FILE),
        "utf8",
      ),
    ).toBe("original receipt");
    await expect(
      readFile(path.join(outside, "files/identity", STATE_FILE)),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform !== "linux")(
    "closes pinned descriptors after the operation fails",
    async () => {
      const { files } = await fixture();
      let later: (() => Promise<void>) | undefined;
      await expect(
        files.withPinnedDirectory(async (pinned) => {
          later = () => pinned.write(STATE_FILE, Buffer.from("late write"));
          throw new Error("stop");
        }),
      ).rejects.toThrow("stop");
      await expect(later!()).rejects.toThrow();
      expect(await files.read(STATE_FILE, 100)).toBeNull();
    },
  );

  it.each(["", "../escape", "bad/name", "a".repeat(129)])(
    "rejects invalid legacyNamespace %j",
    async (legacyNamespace) => {
      const root = await realpath(
        await mkdtemp(path.join(tmpdir(), "teamhub-scope-")),
      );
      roots.push(root);
      expect(() =>
        createHostTeamHubWorkingCopyStateFiles({
          workspacePath: root,
          namespace: "b".repeat(64),
          legacyNamespace,
          signal: new AbortController().signal,
        }),
      ).toThrow(/metadata is unavailable/);
    },
  );

  it("reads legacyWorkspacePath read-only without creating .teamhub in it", async () => {
    const stateRoot = await realpath(
      await mkdtemp(path.join(tmpdir(), "teamhub-state-root-")),
    );
    const legacyWorkspace = await realpath(
      await mkdtemp(path.join(tmpdir(), "teamhub-legacy-ws-")),
    );
    roots.push(stateRoot, legacyWorkspace);

    const scopedNamespace = "b".repeat(64);
    const files = createHostTeamHubWorkingCopyStateFiles({
      workspacePath: stateRoot,
      namespace: scopedNamespace,
      legacyWorkspacePath: legacyWorkspace,
      legacyNamespace: "identity",
      signal: new AbortController().signal,
    });

    // When neither primary nor legacy exists, read returns null and never creates .teamhub in legacy.
    await files.withPinnedDirectory(async (pinned) => {
      expect(await pinned.read(STATE_FILE, 100)).toBeNull();
    });
    await expect(
      realpath(path.join(legacyWorkspace, ".teamhub")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    // Populate a legacy record and verify read falls back to it while write goes only to primary.
    const legacyDir = path.join(
      legacyWorkspace,
      ".teamhub",
      "files",
      "identity",
    );
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(legacyDir, STATE_FILE), "legacy record");

    await files.withPinnedDirectory(async (pinned) => {
      expect((await pinned.read(STATE_FILE, 100))?.toString()).toBe(
        "legacy record",
      );
      await pinned.write(STATE_FILE, Buffer.from("primary record"));
      expect((await pinned.read(STATE_FILE, 100))?.toString()).toBe(
        "primary record",
      );
    });
    expect(await readFile(path.join(legacyDir, STATE_FILE), "utf8")).toBe(
      "legacy record",
    );
    expect(
      await readFile(
        path.join(stateRoot, ".teamhub", "files", scopedNamespace, STATE_FILE),
        "utf8",
      ),
    ).toBe("primary record");
  }, 30_000);

  it("ignores symlinked legacy metadata directories without escaping", async () => {
    const stateRoot = await realpath(
      await mkdtemp(path.join(tmpdir(), "teamhub-state-root-")),
    );
    const legacyWorkspace = await realpath(
      await mkdtemp(path.join(tmpdir(), "teamhub-legacy-ws-")),
    );
    const outside = await realpath(
      await mkdtemp(path.join(tmpdir(), "teamhub-outside-")),
    );
    roots.push(stateRoot, legacyWorkspace, outside);

    await mkdir(path.join(outside, "files", "identity"), { recursive: true });
    await writeFile(
      path.join(outside, "files", "identity", STATE_FILE),
      "outside secret",
    );
    await symlink(outside, path.join(legacyWorkspace, ".teamhub"), "junction");

    const files = createHostTeamHubWorkingCopyStateFiles({
      workspacePath: stateRoot,
      namespace: "c".repeat(64),
      legacyWorkspacePath: legacyWorkspace,
      legacyNamespace: "identity",
      signal: new AbortController().signal,
    });

    await files.withPinnedDirectory(async (pinned) => {
      expect(await pinned.read(STATE_FILE, 100)).toBeNull();
    });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "ignores unreadable legacy metadata directories without failing",
    async () => {
      const stateRoot = await realpath(
        await mkdtemp(path.join(tmpdir(), "teamhub-state-root-")),
      );
      const legacyWorkspace = await realpath(
        await mkdtemp(path.join(tmpdir(), "teamhub-legacy-ws-")),
      );
      roots.push(stateRoot, legacyWorkspace);

      const legacyRoot = path.join(legacyWorkspace, ".teamhub");
      const legacyDir = path.join(legacyRoot, "files", "identity");
      await mkdir(legacyDir, { recursive: true });
      await writeFile(path.join(legacyDir, STATE_FILE), "other user record");
      await chmod(legacyRoot, 0o000);
      try {
        const files = createHostTeamHubWorkingCopyStateFiles({
          workspacePath: stateRoot,
          namespace: "e".repeat(64),
          legacyWorkspacePath: legacyWorkspace,
          legacyNamespace: "identity",
          signal: new AbortController().signal,
        });
        await files.withPinnedDirectory(async (pinned) => {
          expect(await pinned.read(STATE_FILE, 100)).toBeNull();
        });
      } finally {
        await chmod(legacyRoot, 0o700);
      }
    },
  );

  it("reads legacy records when stateRoot equals legacyWorkspacePath and namespace differs from legacyNamespace", async () => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "teamhub-same-root-")),
    );
    roots.push(root);

    const legacyDir = path.join(root, ".teamhub", "files", "identity");
    await mkdir(legacyDir, { recursive: true });
    await writeFile(path.join(legacyDir, STATE_FILE), "legacy record");

    const scopedNamespace = "d".repeat(64);
    const files = createHostTeamHubWorkingCopyStateFiles({
      workspacePath: root,
      namespace: scopedNamespace,
      legacyWorkspacePath: root,
      legacyNamespace: "identity",
      signal: new AbortController().signal,
    });

    await files.withPinnedDirectory(async (pinned) => {
      expect((await pinned.read(STATE_FILE, 100))?.toString()).toBe(
        "legacy record",
      );
      await pinned.write(STATE_FILE, Buffer.from("scoped record"));
      expect((await pinned.read(STATE_FILE, 100))?.toString()).toBe(
        "scoped record",
      );
    });
    expect(await readFile(path.join(legacyDir, STATE_FILE), "utf8")).toBe(
      "legacy record",
    );
    expect(
      await readFile(
        path.join(root, ".teamhub", "files", scopedNamespace, STATE_FILE),
        "utf8",
      ),
    ).toBe("scoped record");
  }, 30_000);
});
