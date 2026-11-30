import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { fileLogger } from "./log.js";
import { tempDirectory } from "./test-support.js";

function readLines(file: string): Array<Record<string, unknown>> {
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("fileLogger", () => {
  it("writes JSONL records to desktop-YYYYMMDD.log and forwards to stderr when enabled", () => {
    const dir = path.join(tempDirectory(), "logs");
    const stderrWrite = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      const clock = new Date("2026-04-14T10:20:30.000Z");
      const log = fileLogger(dir, { stderr: true, now: () => clock });
      log.info("desktop.started", { version: "0.17.0" });
      log.warn("window.load_failed", { code: -102 });
      log.error("desktop.start_failed", { error: "boom" });

      const activeFile = path.join(dir, "desktop-20260414.log");
      expect(existsSync(activeFile)).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(activeFile).mode & 0o777).toBe(0o600);
      }

      const entries = readLines(activeFile);
      expect(entries).toEqual([
        {
          ts: "2026-04-14T10:20:30.000Z",
          level: "info",
          event: "desktop.started",
          version: "0.17.0",
        },
        {
          ts: "2026-04-14T10:20:30.000Z",
          level: "warn",
          event: "window.load_failed",
          code: -102,
        },
        {
          ts: "2026-04-14T10:20:30.000Z",
          level: "error",
          event: "desktop.start_failed",
          error: "boom",
        },
      ]);
      expect(stderrWrite).toHaveBeenCalledTimes(3);
      expect(stderrWrite).toHaveBeenNthCalledWith(
        1,
        `${JSON.stringify(entries[0])}\n`,
      );
    } finally {
      stderrWrite.mockRestore();
    }
  });

  it("rotates active logs by byte size and drops backups beyond maxRotations", () => {
    const dir = tempDirectory();
    const clock = new Date("2026-04-14T08:00:00.000Z");
    const sampleLine = `${JSON.stringify({
      ts: clock.toISOString(),
      level: "info",
      event: "evt.1",
      pad: "x".repeat(20),
    })}\n`;
    const lineBytes = Buffer.byteLength(sampleLine, "utf8");
    // Fit one line per file so each subsequent write triggers a rotation.
    const maxFileBytes = lineBytes + 10;

    // Pre-existing rotation beyond maxRotations should be pruned at startup.
    writeFileSync(path.join(dir, "desktop-20260414.3.log"), "excess\n");

    const log = fileLogger(dir, {
      maxFileBytes,
      maxRotations: 2,
      now: () => clock,
    });
    expect(existsSync(path.join(dir, "desktop-20260414.3.log"))).toBe(false);

    for (const seq of [1, 2, 3, 4]) {
      log.info(`evt.${seq}`, { pad: "x".repeat(20) });
    }

    expect(readdirSync(dir).sort()).toEqual([
      "desktop-20260414.1.log",
      "desktop-20260414.2.log",
      "desktop-20260414.log",
    ]);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["evt.4"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.1.log")).map((e) => e.event),
    ).toEqual(["evt.3"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.2.log")).map((e) => e.event),
    ).toEqual(["evt.2"]);

    // A restarted logger seeds currentBytes from disk and rotates immediately.
    const restarted = fileLogger(dir, {
      maxFileBytes,
      maxRotations: 2,
      now: () => clock,
    });
    restarted.info("evt.5", { pad: "x".repeat(20) });

    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["evt.5"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.1.log")).map((e) => e.event),
    ).toEqual(["evt.4"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.2.log")).map((e) => e.event),
    ).toEqual(["evt.3"]);
  });

  it("writes an oversized single line once on an empty file and rotates on the next write", () => {
    const dir = tempDirectory();
    const clock = new Date("2026-04-14T09:00:00.000Z");
    const log = fileLogger(dir, {
      maxFileBytes: 64,
      maxRotations: 2,
      now: () => clock,
    });

    log.info("huge.entry", { body: "a".repeat(200) });
    expect(readdirSync(dir).sort()).toEqual(["desktop-20260414.log"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["huge.entry"]);

    log.info("next.entry");
    expect(readdirSync(dir).sort()).toEqual([
      "desktop-20260414.1.log",
      "desktop-20260414.log",
    ]);
    expect(
      readLines(path.join(dir, "desktop-20260414.1.log")).map((e) => e.event),
    ).toEqual(["huge.entry"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["next.entry"]);
  });

  it("replaces the active log without creating rotated files when maxRotations is 0", () => {
    const dir = tempDirectory();
    const clock = new Date("2026-04-14T09:00:00.000Z");
    writeFileSync(path.join(dir, "desktop-20260414.1.log"), "old-backup\n");

    const log = fileLogger(dir, {
      maxFileBytes: 90,
      maxRotations: 0,
      now: () => clock,
    });

    log.info("first.entry", { pad: "z".repeat(20) });
    log.info("second.entry", { pad: "z".repeat(20) });

    expect(readdirSync(dir).sort()).toEqual(["desktop-20260414.log"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["second.entry"]);
  });

  it("prunes expired logs on startup and UTC midnight rollover while preserving unrelated files, symlinks, and subdirectories", () => {
    const root = tempDirectory();
    const dir = path.join(root, "logs");
    mkdirSync(dir, { recursive: true });
    const outsideTarget = path.join(root, "outside.log");
    writeFileSync(outsideTarget, "keep-target\n");

    // On 2026-04-14 with maxAgeDays=14:
    // Retained range is 2026-04-01 .. 2026-04-14 (today minus 0..13 days).
    // 2026-03-31 is 14 days old and must be pruned on startup.
    writeFileSync(path.join(dir, "desktop-20260331.log"), "expired\n");
    writeFileSync(path.join(dir, "desktop-20260331.1.log"), "expired-rot\n");
    writeFileSync(path.join(dir, "desktop-20260401.log"), "edge-day\n");
    writeFileSync(path.join(dir, "desktop-20260401.2.log"), "edge-rot\n");
    writeFileSync(path.join(dir, "desktop-20260402.log"), "newer-day\n");
    writeFileSync(path.join(dir, "desktop-20260414.log"), "today\n");

    // Unrelated files, directories, and symlinks must never be touched.
    writeFileSync(path.join(dir, "update-apply-0.16.33.log"), "updater\n");
    writeFileSync(path.join(dir, "notes.txt"), "notes\n");
    mkdirSync(path.join(dir, "desktop-20200101.log"));
    writeFileSync(
      path.join(dir, "desktop-20200101.log", "nested.txt"),
      "inside-dir\n",
    );
    if (process.platform !== "win32") {
      symlinkSync(outsideTarget, path.join(dir, "desktop-20200102.log"));
    }

    let current = new Date("2026-04-14T23:59:59.000Z");
    const log = fileLogger(dir, { maxAgeDays: 14, now: () => current });

    expect(existsSync(path.join(dir, "desktop-20260331.log"))).toBe(false);
    expect(existsSync(path.join(dir, "desktop-20260331.1.log"))).toBe(false);
    expect(existsSync(path.join(dir, "desktop-20260401.log"))).toBe(true);
    expect(existsSync(path.join(dir, "desktop-20260401.2.log"))).toBe(true);
    expect(existsSync(path.join(dir, "desktop-20260402.log"))).toBe(true);
    expect(existsSync(path.join(dir, "update-apply-0.16.33.log"))).toBe(true);
    expect(existsSync(path.join(dir, "notes.txt"))).toBe(true);
    expect(
      lstatSync(path.join(dir, "desktop-20200101.log")).isDirectory(),
    ).toBe(true);
    if (process.platform !== "win32") {
      expect(
        lstatSync(path.join(dir, "desktop-20200102.log")).isSymbolicLink(),
      ).toBe(true);
      expect(readFileSync(outsideTarget, "utf8")).toBe("keep-target\n");
    }

    // Advance across UTC midnight to 2026-04-15: 2026-04-01 expires, 2026-04-02 stays.
    current = new Date("2026-04-15T00:00:01.000Z");
    log.info("after.midnight");

    expect(existsSync(path.join(dir, "desktop-20260401.log"))).toBe(false);
    expect(existsSync(path.join(dir, "desktop-20260401.2.log"))).toBe(false);
    expect(existsSync(path.join(dir, "desktop-20260402.log"))).toBe(true);
    expect(existsSync(path.join(dir, "desktop-20260415.log"))).toBe(true);
    expect(
      readLines(path.join(dir, "desktop-20260415.log")).map((e) => e.event),
    ).toEqual(["after.midnight"]);
    expect(existsSync(path.join(dir, "update-apply-0.16.33.log"))).toBe(true);
    expect(existsSync(path.join(dir, "notes.txt"))).toBe(true);
    expect(
      lstatSync(path.join(dir, "desktop-20200101.log")).isDirectory(),
    ).toBe(true);
  });

  it("never throws on write or rotation errors and still forwards to stderr", () => {
    const root = tempDirectory();
    const stderrWrite = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    try {
      // Case 1: log directory path is occupied by a regular file.
      const blockedDir = path.join(root, "not-a-directory");
      writeFileSync(blockedDir, "file");
      const clock = new Date("2026-04-14T12:00:00.000Z");
      const blockedLog = fileLogger(blockedDir, {
        stderr: true,
        now: () => clock,
      });
      expect(() => blockedLog.info("blocked.dir")).not.toThrow();
      expect(stderrWrite).toHaveBeenCalledTimes(1);

      // Case 2: active log file path is occupied by a directory (EISDIR on append).
      const dir = path.join(root, "logs");
      mkdirSync(path.join(dir, "desktop-20260414.log"), { recursive: true });
      const activeBlocked = fileLogger(dir, {
        stderr: true,
        now: () => clock,
      });
      expect(() => activeBlocked.warn("blocked.active")).not.toThrow();
      expect(stderrWrite).toHaveBeenCalledTimes(2);

      // Case 3: rotation target is occupied by a non-empty directory.
      const rotDir = path.join(root, "rot-logs");
      mkdirSync(path.join(rotDir, "desktop-20260414.1.log"), {
        recursive: true,
      });
      writeFileSync(
        path.join(rotDir, "desktop-20260414.1.log", "keep"),
        "non-empty",
      );
      const rotLog = fileLogger(rotDir, {
        stderr: true,
        maxFileBytes: 40,
        maxRotations: 1,
        now: () => clock,
      });
      expect(() => rotLog.info("rot.first")).not.toThrow();
      expect(() => rotLog.info("rot.second")).not.toThrow();
      expect(() => rotLog.info("rot.third")).not.toThrow();
      expect(stderrWrite).toHaveBeenCalledTimes(5);
      expect(
        readLines(path.join(rotDir, "desktop-20260414.log")).map(
          (e) => e.event,
        ),
      ).toEqual(["rot.first", "rot.second", "rot.third"]);
      expect(
        readFileSync(
          path.join(rotDir, "desktop-20260414.1.log", "keep"),
          "utf8",
        ),
      ).toBe("non-empty");
      expect(
        existsSync(path.join(rotDir, "desktop-20260414.rotating.tmp")),
      ).toBe(false);
    } finally {
      stderrWrite.mockRestore();
    }
  });

  it("preserves surviving backups and appends logs when rotation is blocked, then rotates after unblocking and cooldown", () => {
    const dir = tempDirectory();
    let current = new Date("2026-04-14T12:00:00.000Z");

    // Pre-existing surviving .2.log backup and a blocking directory at .1.log.
    const backup2 = path.join(dir, "desktop-20260414.2.log");
    const blocker1 = path.join(dir, "desktop-20260414.1.log");
    writeFileSync(backup2, '{"event":"surviving.backup"}\n');
    mkdirSync(blocker1, { recursive: true });
    writeFileSync(path.join(blocker1, "keep"), "dir");

    const log = fileLogger(dir, {
      maxFileBytes: 50,
      maxRotations: 2,
      now: () => current,
    });

    log.info("entry.1");
    log.info("entry.2");
    current = new Date("2026-04-14T12:00:01.000Z");
    log.info("entry.3");

    // Surviving .2.log was NOT wiped, and none of the writes were dropped.
    expect(readFileSync(backup2, "utf8")).toBe(
      '{"event":"surviving.backup"}\n',
    );
    expect(lstatSync(blocker1).isDirectory()).toBe(true);
    expect(existsSync(path.join(dir, "desktop-20260414.rotating.tmp"))).toBe(
      false,
    );
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["entry.1", "entry.2", "entry.3"]);

    // Unblock .1.log; within cooldown, writes still append without rotating yet.
    rmSync(blocker1, { recursive: true, force: true });
    current = new Date("2026-04-14T12:00:04.000Z");
    log.info("entry.4");
    expect(existsSync(blocker1)).toBe(false);
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["entry.1", "entry.2", "entry.3", "entry.4"]);

    // Once cooldown elapses, the next write rotates cleanly.
    current = new Date("2026-04-14T12:00:06.000Z");
    log.info("entry.5");
    expect(
      readLines(path.join(dir, "desktop-20260414.log")).map((e) => e.event),
    ).toEqual(["entry.5"]);
    expect(
      readLines(path.join(dir, "desktop-20260414.1.log")).map((e) => e.event),
    ).toEqual(["entry.1", "entry.2", "entry.3", "entry.4"]);
    expect(readFileSync(backup2, "utf8")).toBe(
      '{"event":"surviving.backup"}\n',
    );
  });

  it("ignores .0.log and cleans up stale staging files on startup", () => {
    const dir = tempDirectory();
    const clock = new Date("2026-04-14T10:00:00.000Z");
    const todayLog = path.join(dir, "desktop-20260414.log");
    const zeroRot = path.join(dir, "desktop-20260414.0.log");
    const staleTmp = path.join(dir, "desktop-20260414.rotating.tmp");
    const expiredLog = path.join(dir, "desktop-20260331.log");

    writeFileSync(todayLog, '{"event":"existing.today"}\n');
    writeFileSync(zeroRot, "not-a-rotation\n");
    writeFileSync(staleTmp, "leftover-staging\n");
    writeFileSync(expiredLog, "expired\n");

    const log = fileLogger(dir, { now: () => clock });

    expect(existsSync(todayLog)).toBe(true);
    expect(existsSync(expiredLog)).toBe(false);
    expect(existsSync(zeroRot)).toBe(true);
    expect(existsSync(staleTmp)).toBe(false);

    log.info("after.start");
    expect(existsSync(path.join(dir, "desktop-20260414.1.log"))).toBe(false);
    expect(readLines(todayLog).map((e) => e.event)).toEqual([
      "existing.today",
      "after.start",
    ]);
  });
});
