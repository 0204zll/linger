// Persistent owner of one native service group. Only redacted lines reach disk.
import { spawn } from "node:child_process";
import { constants, closeSync, existsSync, writeSync } from "node:fs";
import { open, rm } from "node:fs/promises";
import path from "node:path";
import { lineRedactor } from "./redaction.ts";
import {
  nativeLeaseProcesses,
  nativeProcessIdentity,
} from "./native-process-identity.ts";
import {
  WITHOUT_ADMINISTRATORS_SCRIPT,
  windowsCommandLine,
} from "./windows-restricted-token.ts";

const file = process.argv[2];
// Absent for a service nothing restarts; native-process.ts sets the values.
const validRestart = (policy) =>
  policy === undefined ||
  (Array.isArray(policy.delaysMs) &&
    policy.delaysMs.length > 0 &&
    policy.delaysMs.every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) &&
    [policy.windowMs, policy.limit, policy.armAfterMs].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ));
/**
 * Ends what an exited service left running under this lease, SIGTERM first
 * and SIGKILL after five seconds, rechecking each process's lease right
 * before signalling it. Windows links descendants only through their
 * parent, so there the exited service's are already out of reach.
 */
async function endLeftovers(lease) {
  if (process.platform === "win32") return;
  const deadline = Date.now() + 7_000;
  for (let signal = "SIGTERM"; ; ) {
    const owned = await nativeLeaseProcesses(lease).catch(() => []);
    if (!owned.length || Date.now() >= deadline) return;
    for (const { pid, birth } of owned)
      if ((await nativeProcessIdentity(pid, lease, false)) === birth)
        try {
          process.kill(pid, signal);
        } catch {
          // Already gone.
        }
    await new Promise((resolve) => setTimeout(resolve, 200));
    if (Date.now() >= deadline - 2_000) signal = "SIGKILL";
  }
}
// Windows reports neither owner nor mode bits; the native directory ACL,
// repaired by privateDirectory, is what keeps these files private there.
const privateOwner = (info) =>
  process.platform === "win32" ||
  (info.uid === process.getuid?.() && !(info.mode & 0o077));
let output;
try {
  const input = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  let job;
  try {
    const info = await input.stat();
    if (!info.isFile() || !privateOwner(info))
      throw new Error("Unsafe native job");
    job = JSON.parse(await input.readFile("utf8"));
  } finally {
    await input.close();
  }
  await rm(file);
  if (
    typeof job.executable !== "string" ||
    !Array.isArray(job.args) ||
    job.args.some((value) => typeof value !== "string") ||
    typeof job.cwd !== "string" ||
    typeof job.log !== "string" ||
    typeof job.name !== "string" ||
    !/^[a-z-]+$/.test(job.name) ||
    !validRestart(job.restart) ||
    !job.env ||
    job.env.LINGER_NATIVE_PROCESS_LEASE !==
      process.env.LINGER_NATIVE_PROCESS_LEASE ||
    !Array.isArray(job.redactions) ||
    ![undefined, true].includes(job.withoutAdministrators)
  )
    throw new Error("Invalid native job");
  output = await open(
    job.log,
    constants.O_CREAT |
      constants.O_APPEND |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
    0o600,
  );
  const info = await output.stat();
  if (!info.isFile() || !privateOwner(info))
    throw new Error("Unsafe native log");
  const secrets = job.redactions
    .filter((value) => typeof value === "string" && value.length)
    .sort((a, b) => b.length - a.length);
  let dropped = 0;
  const append = (line) => {
    try {
      if (dropped) {
        writeSync(
          output.fd,
          `[linger-supervisor] ${job.name} could not write ${dropped} log lines\n`,
        );
        dropped = 0;
      }
      writeSync(output.fd, line);
    } catch {
      // Keep draining the pipes and retain the process owner even when disk
      // writes fail, and try again with the next line: a full disk frees up.
      // Never fall back to an unredacted stream or crash here.
      dropped++;
    }
  };
  const streams = [0, 1].map(() =>
    lineRedactor((line) => {
      for (const secret of secrets)
        line = line.replaceAll(secret, "[REDACTED]");
      append(line);
    }),
  );
  // One grep-friendly line per supervisor decision, beside the service's own.
  const note = (text) => append(`[linger-supervisor] ${job.name} ${text}\n`);
  // Stay group leader after the service exits: descendants may still be alive.
  process.on("SIGINT", () => {});
  process.on("SIGTERM", () => {});
  const restricted = job.withoutAdministrators && process.platform === "win32";
  // The installer writes this file before it signals an intended stop
  // (stopNativeProcess), so an exit it caused is never restarted.
  const stopRequest = file.replace(/\.job$/, ".stop");
  const stopRequested = () => existsSync(stopRequest);
  const WINDOWS_TASKKILL_WAIT_MS = 2_000;
  const WINDOWS_STDIO_DRAIN_AFTER_EXIT_MS = 1_000;
  const WINDOWS_STOP_RETRY_MS = 1_000;
  let stopObserved = false;
  const launch = () => {
    const child = restricted
      ? spawn(
          path.win32.join(
            process.env.SystemRoot ?? "C:\\Windows",
            "System32",
            "WindowsPowerShell",
            "v1.0",
            "powershell.exe",
          ),
          [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(WITHOUT_ADMINISTRATORS_SCRIPT, "utf16le").toString(
              "base64",
            ),
          ],
          { cwd: job.cwd, env: job.env, windowsHide: true },
        )
      : spawn(job.executable, job.args, {
          cwd: job.cwd,
          env: job.env,
          // This detached supervisor has no console, so on Windows the service
          // would open a visible one that air, PowerShell and go then share.
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
    let exitedSettled = false;
    let exitResult = null;
    let drainTimer;
    let resolveExited;
    const finishExited = (result) => {
      if (exitedSettled) return;
      exitedSettled = true;
      clearTimeout(drainTimer);
      drainTimer = undefined;
      resolveExited(result);
    };
    // On Windows a surviving grandchild holding inherited stdout/stderr pipes
    // prevents Node's `close` event from firing even after `child` has exited.
    // Once a stop has been requested, bound post-exit stdio drain so the
    // supervisor flushes, records the exit, and releases its lease instead of
    // hanging indefinitely.
    const scheduleDrainAfterExit = () => {
      if (
        process.platform !== "win32" ||
        exitedSettled ||
        exitResult === null ||
        drainTimer !== undefined ||
        !(stopObserved || stopRequested())
      )
        return;
      drainTimer = setTimeout(() => {
        if (exitedSettled) return;
        note(`stdio drain timeout after exit pid=${child.pid ?? "unknown"}`);
        child.stdout?.destroy();
        child.stderr?.destroy();
        finishExited(exitResult);
      }, WINDOWS_STDIO_DRAIN_AFTER_EXIT_MS);
    };
    const run = {
      child,
      startedAt: Date.now(),
      hasExited: () => exitResult !== null || exitedSettled,
      onStopRequested: scheduleDrainAfterExit,
      spawned: new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      }),
      exited: new Promise((resolve) => {
        resolveExited = resolve;
        child.once("error", () => finishExited({ code: null, signal: null }));
        child.once("exit", (code, signal) => {
          exitResult = { code, signal };
          scheduleDrainAfterExit();
        });
        child.once("close", (code, signal) => finishExited({ code, signal }));
      }),
    };
    if (restricted)
      child.stdin.end(
        JSON.stringify(windowsCommandLine(job.executable, job.args)),
      );
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => streams[0].write(chunk));
    child.stderr.on("data", (chunk) => streams[1].write(chunk));
    return run;
  };
  let run = launch();
  await run.spawned;
  process.send?.("ready");
  process.on("disconnect", () => {});
  note(`started pid=${run.child.pid}`);
  const lease = process.env.LINGER_NATIVE_PROCESS_LEASE;
  const policy = job.restart;
  const exits = [];
  let armed = false;
  let stopDone;
  let stopReason;
  const killDirectChild = (child) => {
    try {
      child.kill();
    } catch {
      // Already exited.
    }
  };
  const stopChildOnWindows = (child) => {
    if (!child.pid) return Promise.resolve();
    note(`stopping pid=${child.pid} reason=stop_requested`);
    const taskkill = path.win32.join(
      process.env.SystemRoot ?? "C:\\Windows",
      "System32",
      "taskkill.exe",
    );
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const killer = spawn(taskkill, ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      const timer = setTimeout(() => {
        if (settled) return;
        try {
          killer.kill();
        } catch {
          // Already exited.
        }
        if (child.exitCode === null && child.signalCode === null)
          killDirectChild(child);
        finish();
      }, WINDOWS_TASKKILL_WAIT_MS);
      timer.unref();
      killer.once("error", () => {
        if (settled) return;
        killDirectChild(child);
        finish();
      });
      killer.once("close", (exitCode) => {
        if (settled) return;
        if (
          exitCode !== 0 &&
          child.exitCode === null &&
          child.signalCode === null
        )
          killDirectChild(child);
        finish();
      });
    });
  };
  for (;;) {
    // On Windows an unelevated stop cannot signal an elevated supervisor or
    // its children, so poll the lease-keyed `.stop` file and end the child
    // tree with our own token. Keep polling until the child exits so a retry
    // that rewrites `.stop` (or a lingering `.stop`) can re-invoke tree kill.
    let stopPoll;
    let stopInFlight = false;
    let lastStopAttemptAt = 0;
    let stopFileAbsentSinceAttempt = false;
    if (process.platform === "win32") {
      stopPoll = setInterval(() => {
        if (!stopRequested()) {
          if (lastStopAttemptAt > 0) stopFileAbsentSinceAttempt = true;
          return;
        }
        stopObserved = true;
        run.onStopRequested();
        if (stopInFlight || run.hasExited()) return;
        const now = Date.now();
        if (
          lastStopAttemptAt > 0 &&
          !stopFileAbsentSinceAttempt &&
          now - lastStopAttemptAt < WINDOWS_STOP_RETRY_MS
        )
          return;
        stopInFlight = true;
        stopFileAbsentSinceAttempt = false;
        lastStopAttemptAt = now;
        stopDone = stopChildOnWindows(run.child).finally(() => {
          stopInFlight = false;
        });
      }, 250);
      stopPoll.unref();
    }
    const { code, signal } = await run.exited;
    if (stopPoll) clearInterval(stopPoll);
    if (stopDone) await stopDone;
    for (const stream of streams) stream.flush();
    const now = Date.now();
    const exit = `exited code=${code} signal=${signal} uptime_ms=${now - run.startedAt}`;
    // A service that never came up is a startup failure the installer
    // reports; restarts begin once it has run for a while.
    armed ||= !!policy && now - run.startedAt >= policy.armAfterMs;
    let reason;
    if (!policy) reason = "not_supervised";
    else if (stopObserved || stopRequested()) reason = "stop_requested";
    else if (!armed) reason = "startup";
    else {
      exits.push(now);
      while (exits[0] <= now - policy.windowMs) exits.shift();
      if (exits.length >= policy.limit) reason = "crash_loop";
    }
    if (reason) {
      stopReason = reason;
      note(`${exit} restart=no reason=${reason}`);
      if (reason === "crash_loop")
        note(
          `gave up restarting after ${exits.length} exits within ${policy.windowMs} ms`,
        );
      break;
    }
    const wait =
      policy.delaysMs[Math.min(exits.length, policy.delaysMs.length) - 1];
    note(`${exit} restarting_in_ms=${wait}`);
    // Poll briefly for `.stop` during the restart delay so an intended stop
    // cancels and exits cleanly without waiting for the full backoff window.
    const waitUntil = Date.now() + wait;
    while (!stopRequested()) {
      const remaining = waitUntil - Date.now();
      if (remaining <= 0) break;
      await new Promise((resolve) =>
        setTimeout(resolve, Math.min(remaining, 50)),
      );
    }
    if (stopRequested()) {
      stopReason = "stop_requested";
      note("restart cancelled reason=stop_requested");
      break;
    }
    // What the exited service started would hold its port and files.
    await endLeftovers(lease);
    if (stopRequested()) {
      stopReason = "stop_requested";
      note("restart cancelled reason=stop_requested");
      break;
    }
    run = launch();
    try {
      await run.spawned;
      note(`restarted pid=${run.child.pid} attempt=${exits.length}`);
    } catch (error) {
      note(`restart failed error=${error?.code ?? "unknown"}`);
    }
  }
  if (stopReason === "stop_requested" || stopObserved || stopRequested()) {
    // Once `.stop` is on disk, `stopNativeProcess` owns stopping every leased
    // descendant (including separate groups on POSIX and the full tree on
    // Windows), so flush and exit immediately instead of running a slow
    // process-table scan before exiting.
    closeSync(output.fd);
    process.exit(0);
  }
  const check = async () => {
    try {
      // Air and other watchers create new groups. Their inherited lease
      // keeps ownership provable even after their original parent exits.
      if (!(await nativeLeaseProcesses(lease)).length) {
        closeSync(output.fd);
        process.exit(0);
      }
    } catch {
      /* Keep the owner alive when group membership is uncertain. */
    }
    setTimeout(check, 100);
  };
  void check();
} catch {
  process.send?.("failed");
  await output?.close().catch(() => {});
  process.exit(1);
}
