/**
 * linux_fixtures.mjs — Local X11 / GTK3 / AT-SPI fixture lifecycle and binary
 * verification helpers for Linux daily CUA scenarios (`L1-L8`).
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const LINUX_GTK_FIXTURES_PY = path.resolve(
  HERE,
  "../suites/linux_gtk_fixtures.py",
);

const activeFixtures = new Map();

function resolveLinuxGtkPython() {
  const candidates = ["/usr/bin/python3", "python3"];
  for (const bin of candidates) {
    try {
      execFileSync(
        bin,
        [
          "-B",
          "-c",
          "import gi; gi.require_version('Gtk','3.0'); from gi.repository import Gtk; import pyatspi",
        ],
        {
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 5_000,
        },
      );
      return bin;
    } catch {
      // try next candidate
    }
  }
  return "";
}

export function preflightLinuxDesktop() {
  if (process.platform !== "linux") {
    return { ok: false, skipReason: "SKIP_LINUX_ONLY" };
  }
  if (!process.env.DISPLAY) {
    return { ok: false, skipReason: "SKIP_LINUX_NO_DISPLAY" };
  }
  if (!fs.existsSync(LINUX_GTK_FIXTURES_PY)) {
    return { ok: false, skipReason: "SKIP_MISSING_GTK_FIXTURE_SCRIPT" };
  }
  if (!resolveLinuxGtkPython()) {
    return { ok: false, skipReason: "SKIP_MISSING_GTK3_OR_PYATSPI" };
  }
  return { ok: true };
}

export async function startLinuxGtkFixture(key, subcommand, extraArgs = []) {
  await stopLinuxGtkFixture(key);
  const pyBin = resolveLinuxGtkPython() || "python3";
  const stateDir = fs.mkdtempSync(
    path.join(
      os.tmpdir(),
      `linger-gtk-fix-${key.replace(/[^A-Za-z0-9_-]/g, "_")}-`,
    ),
  );
  const child = spawn(
    pyBin,
    ["-B", LINUX_GTK_FIXTURES_PY, subcommand, stateDir, ...extraArgs],
    {
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: "1",
        GTK_MODULES: process.env.GTK_MODULES || "gail:atk-bridge",
        NO_AT_BRIDGE: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stdoutBuf = "";
  let stderrBuf = "";
  let readyInfo;
  try {
    readyInfo = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(
          new Error(
            `Linux GTK fixture (${subcommand}) timed out waiting for ready JSON: ${stderrBuf.slice(-300)}`,
          ),
        );
      }, 12_000);

      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        const nl = stdoutBuf.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(timer);
          const firstLine = stdoutBuf.slice(0, nl).trim();
          try {
            resolve(JSON.parse(firstLine));
          } catch (err) {
            reject(err);
          }
        }
      });
      child.stderr.on("data", (chunk) => {
        stderrBuf += chunk.toString("utf8");
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Linux GTK fixture (${subcommand}) exited early (${code}): ${stderrBuf.slice(-300)}`,
          ),
        );
      });
    });
  } catch (err) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
    try {
      fs.rmSync(stateDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }

  const handle = { child, stateDir, readyInfo };
  activeFixtures.set(key, handle);
  return handle;
}

export async function stopLinuxGtkFixture(key) {
  const handle = activeFixtures.get(key);
  if (!handle) return;
  activeFixtures.delete(key);

  try {
    fs.writeFileSync(path.join(handle.stateDir, ".fixture-stop"), "stop\n");
  } catch {
    // ignore
  }

  if (handle.child.exitCode === null && handle.child.signalCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          handle.child.kill("SIGKILL");
        } catch {
          // ignore
        }
        resolve();
      }, 3_000);
      handle.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  try {
    fs.rmSync(handle.stateDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
}

export function computePngMeanLuma(filePath) {
  const raw = fs.readFileSync(filePath);
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (raw.length < 24 || !raw.subarray(0, 8).equals(PNG_SIG)) {
    throw new Error(`Invalid PNG file: ${filePath}`);
  }
  const idatChunks = [];
  let pos = 8;
  while (pos + 8 <= raw.length) {
    const chunkLen = raw.readUInt32BE(pos);
    const chunkType = raw.subarray(pos + 4, pos + 8).toString("ascii");
    const dataStart = pos + 8;
    const dataEnd = dataStart + chunkLen;
    if (dataEnd > raw.length) break;
    if (chunkType === "IDAT") {
      idatChunks.push(raw.subarray(dataStart, dataEnd));
    }
    pos = dataEnd + 4;
  }
  if (idatChunks.length === 0) return 0;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  if (inflated.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < inflated.length; i++) {
    sum += inflated[i];
  }
  return sum / inflated.length;
}
