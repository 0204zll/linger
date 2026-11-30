import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";

export interface Logger {
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface FileLoggerOptions {
  readonly stderr?: boolean;
  readonly maxFileBytes?: number;
  readonly maxRotations?: number;
  readonly maxAgeDays?: number;
  readonly now?: () => Date;
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_ROTATIONS = 3;
const DEFAULT_MAX_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const ROTATION_RETRY_COOLDOWN_MS = 5_000;
const LOG_FILE_RE = /^desktop-(\d{8})(?:\.([1-9]\d*))?\.log$/;
const ROTATING_TMP_RE = /^desktop-(\d{8})\.rotating\.tmp$/;

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "");
}

function parseUtcDayMs(day: string): number | undefined {
  const year = Number(day.slice(0, 4));
  const month = Number(day.slice(4, 6));
  const dayOfMonth = Number(day.slice(6, 8));
  const ms = Date.UTC(year, month - 1, dayOfMonth);
  const parsed = new Date(ms);
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== dayOfMonth
  ) {
    return undefined;
  }
  return ms;
}

function safeFileSize(file: string): number {
  try {
    const info = lstatSync(file);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

// JSON lines under <userData>/logs, local only. Never log credentials,
// cookies or channel bodies.
export function fileLogger(
  directory: string,
  options: FileLoggerOptions = {},
): Logger {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxRotations = options.maxRotations ?? DEFAULT_MAX_ROTATIONS;
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const now = options.now ?? (() => new Date());

  const activeLogPath = (day: string): string =>
    path.join(directory, `desktop-${day}.log`);
  const rotatedLogPath = (day: string, index: number): string =>
    path.join(directory, `desktop-${day}.${index}.log`);
  const stagingLogPath = (day: string): string =>
    path.join(directory, `desktop-${day}.rotating.tmp`);

  const pruneOldLogs = (date: Date): void => {
    try {
      const entries = readdirSync(directory, { withFileTypes: true });
      const todayUtcMs = Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
      );
      const cutoffMs = todayUtcMs - (maxAgeDays - 1) * DAY_MS;
      for (const entry of entries) {
        if (!entry.isFile() || entry.isSymbolicLink()) continue;
        const tmpMatch = ROTATING_TMP_RE.exec(entry.name);
        if (tmpMatch) {
          if (parseUtcDayMs(tmpMatch[1]!) === undefined) continue;
          try {
            rmSync(path.join(directory, entry.name), { force: true });
          } catch {
            // Best-effort cleanup of stale rotation staging files.
          }
          continue;
        }
        const match = LOG_FILE_RE.exec(entry.name);
        if (!match) continue;
        const fileDayMs = parseUtcDayMs(match[1]!);
        if (fileDayMs === undefined) continue;
        const rotation = match[2] !== undefined ? Number(match[2]) : undefined;
        const expired = fileDayMs < cutoffMs;
        const excessRotation =
          rotation !== undefined && rotation > maxRotations;
        if (!expired && !excessRotation) continue;
        try {
          rmSync(path.join(directory, entry.name), { force: true });
        } catch {
          // Best-effort pruning; continue scanning other log files.
        }
      }
    } catch {
      // Logging must never take the app down.
    }
  };

  let currentDay: string | undefined;
  let currentBytes = 0;
  let nextRotateAttemptMs = 0;

  const seedDay = (date: Date, day: string): void => {
    currentDay = day;
    nextRotateAttemptMs = 0;
    pruneOldLogs(date);
    currentBytes = safeFileSize(activeLogPath(day));
  };

  const rotate = (day: string): void => {
    const activeFile = activeLogPath(day);
    if (maxRotations === 0) {
      rmSync(activeFile, { force: true });
      currentBytes = 0;
      return;
    }

    // Move the active file to a same-directory staging path first so a locked
    // active file fails before any existing rotated backup is touched.
    const stagingFile = stagingLogPath(day);
    try {
      renameSync(activeFile, stagingFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        currentBytes = 0;
        return;
      }
      throw error;
    }

    try {
      for (let index = 1; index <= maxRotations; index += 1) {
        let info;
        try {
          info = lstatSync(rotatedLogPath(day, index));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
        if (!info.isFile()) {
          throw new Error(`Rotated log slot is not a regular file: ${index}`);
        }
      }

      for (let index = maxRotations - 1; index >= 1; index -= 1) {
        try {
          renameSync(
            rotatedLogPath(day, index),
            rotatedLogPath(day, index + 1),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }

      renameSync(stagingFile, rotatedLogPath(day, 1));
      currentBytes = 0;
    } catch (error) {
      try {
        renameSync(stagingFile, activeFile);
      } catch {
        // Best-effort rollback; re-sync byte count from disk below.
      }
      currentBytes = safeFileSize(activeFile);
      throw error;
    }
  };

  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  } catch {
    // Logging must never take the app down.
  }
  const initialDate = now();
  seedDay(initialDate, utcDay(initialDate));

  const write =
    (level: string) =>
    (event: string, fields: Record<string, unknown> = {}): void => {
      const date = now();
      const ts = date.toISOString();
      const line = JSON.stringify({ ts, level, event, ...fields });
      const payload = `${line}\n`;
      const day = utcDay(date);
      const lineBytes = Buffer.byteLength(payload, "utf8");
      try {
        if (day !== currentDay) {
          seedDay(date, day);
        }
      } catch {
        // Logging must never take the app down.
      }
      if (
        currentBytes > 0 &&
        currentBytes + lineBytes > maxFileBytes &&
        date.getTime() >= nextRotateAttemptMs
      ) {
        try {
          rotate(day);
          nextRotateAttemptMs = 0;
        } catch {
          nextRotateAttemptMs = date.getTime() + ROTATION_RETRY_COOLDOWN_MS;
        }
      }
      try {
        appendFileSync(activeLogPath(day), payload, { mode: 0o600 });
        currentBytes += lineBytes;
      } catch {
        // Logging must never take the app down.
      }
      if (options.stderr) process.stderr.write(payload);
    };

  return { info: write("info"), warn: write("warn"), error: write("error") };
}
