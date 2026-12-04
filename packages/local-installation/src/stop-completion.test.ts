import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  isStopCoveredByCompletion,
  readStopCompletion,
  stopCompletionFile,
  writeStopCompletion,
} from "./stop-completion.js";

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0).reverse()) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "stop-completion-"));
  dirs.push(dir);
  return dir;
}

describe("stop-completion", () => {
  it("writes and reads a valid stop completion record", async () => {
    const dir = await makeTempDir();
    const home = path.join(dir, "home");
    const installerDir = path.join(dir, "installer");

    await writeStopCompletion(installerDir, {
      instanceName: "desktop",
      homes: [home],
      completedAt: 1_700_000_005_000,
    });

    const record = await readStopCompletion(installerDir);
    expect(record).toEqual({
      instanceName: "desktop",
      homes: [path.resolve(home)],
      completedAt: 1_700_000_005_000,
      includesLocalModels: true,
    });

    await writeStopCompletion(installerDir, {
      instanceName: "desktop",
      homes: [home],
      completedAt: 1_700_000_006_000,
      includesLocalModels: false,
    });
    expect(await readStopCompletion(installerDir)).toEqual({
      instanceName: "desktop",
      homes: [path.resolve(home)],
      completedAt: 1_700_000_006_000,
      includesLocalModels: false,
    });
  });

  it("ignores missing, malformed, or unsafe completion files", async () => {
    const dir = await makeTempDir();
    expect(await readStopCompletion(path.join(dir, "missing"))).toBeUndefined();

    const malformed = path.join(dir, "malformed");
    await writeStopCompletion(malformed, {
      instanceName: "desktop",
      homes: [dir],
      completedAt: 1_700_000_000_000,
    });
    await writeFile(stopCompletionFile(malformed), "{bad json");
    expect(await readStopCompletion(malformed)).toBeUndefined();

    if (process.platform !== "win32") {
      const worldReadable = path.join(dir, "world-readable");
      await writeStopCompletion(worldReadable, {
        instanceName: "desktop",
        homes: [dir],
        completedAt: 1_700_000_000_000,
      });
      await chmod(stopCompletionFile(worldReadable), 0o644);
      expect(await readStopCompletion(worldReadable)).toBeUndefined();

      const target = path.join(dir, "target.json");
      await writeFile(
        target,
        JSON.stringify({
          instanceName: "desktop",
          homes: [dir],
          completedAt: 1_700_000_000_000,
        }),
        { mode: 0o600 },
      );
      const linked = path.join(dir, "linked");
      await writeStopCompletion(linked, {
        instanceName: "desktop",
        homes: [dir],
        completedAt: 1,
      });
      await rm(stopCompletionFile(linked));
      await symlink(target, stopCompletionFile(linked));
      expect(await readStopCompletion(linked)).toBeUndefined();
    }
  });

  it("matches only same-instance completions within [requestedAt, now] covering every target home", () => {
    const homeA = path.resolve("/tmp/linger-home-a");
    const homeB = path.resolve("/tmp/linger-home-b");
    const record = {
      instanceName: "desktop",
      homes: [homeA, homeB],
      completedAt: 2_000,
    };

    expect(
      isStopCoveredByCompletion(record, "desktop", [homeA], 1_500, 2_500),
    ).toBe(true);
    expect(
      isStopCoveredByCompletion(
        record,
        "desktop",
        [homeA, homeB],
        2_000,
        2_000,
      ),
    ).toBe(true);
    expect(
      isStopCoveredByCompletion(record, "other", [homeA], 1_500, 2_500),
    ).toBe(false);
    expect(
      isStopCoveredByCompletion(record, "desktop", [homeA], 2_001, 2_500),
    ).toBe(false);
    expect(
      isStopCoveredByCompletion(record, "desktop", [homeA], 1_500, 1_999),
    ).toBe(false);
    expect(
      isStopCoveredByCompletion(
        record,
        "desktop",
        [homeA, path.resolve("/tmp/linger-home-c")],
        1_500,
        2_500,
      ),
    ).toBe(false);

    const servicesOnly = {
      ...record,
      includesLocalModels: false,
    };
    expect(
      isStopCoveredByCompletion(servicesOnly, "desktop", [homeA], 1_500, 2_500),
    ).toBe(false);
    expect(
      isStopCoveredByCompletion(
        servicesOnly,
        "desktop",
        [homeA],
        1_500,
        2_500,
        { requireLocalModels: true },
      ),
    ).toBe(false);
    expect(
      isStopCoveredByCompletion(
        servicesOnly,
        "desktop",
        [homeA],
        1_500,
        2_500,
        { requireLocalModels: false },
      ),
    ).toBe(true);
    expect(
      isStopCoveredByCompletion(record, "desktop", [homeA], 1_500, 2_500, {
        requireLocalModels: false,
      }),
    ).toBe(true);
  });

  it.skipIf(process.platform !== "win32")(
    "compares Windows home paths case-insensitively",
    () => {
      const record = {
        instanceName: "desktop",
        homes: ["C:\\Users\\Example\\.linger"],
        completedAt: 2_000,
      };
      expect(
        isStopCoveredByCompletion(
          record,
          "desktop",
          ["c:\\users\\example\\.linger"],
          1_500,
          2_500,
        ),
      ).toBe(true);
    },
  );
});
