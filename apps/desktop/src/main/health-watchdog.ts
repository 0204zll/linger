import { sleep } from "@linger/service-kit";

import type { Module, ModuleContext } from "./modules.js";

export interface HealthProbe {
  readonly name: string;
  readonly check: () => Promise<boolean>;
}

export interface HealthGateOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly signal?: AbortSignal;
}

export interface HealthGateResult {
  readonly ok: boolean;
  readonly aborted?: boolean;
  readonly failedProbes: readonly string[];
  readonly elapsedMs: number;
}

export interface CrashObservationOptions {
  readonly appVersion: string;
  readonly windowMs?: number;
  readonly maxCrashes?: number;
  readonly probes?: readonly HealthProbe[];
  readonly pollIntervalMs?: number;
  readonly onRollback: (
    reason: string,
    crashedServices?: readonly string[],
  ) => Promise<void>;
}

const DEFAULT_GATE_TIMEOUT_MS = 60_000;
const DEFAULT_GATE_INTERVAL_MS = 500;
const DEFAULT_OBSERVATION_WINDOW_MS = 120_000;
const DEFAULT_OBSERVATION_POLL_INTERVAL_MS = 15_000;
const DEFAULT_MAX_CRASHES = 2;

/**
 * Two-stage health guard for V2 incremental updates:
 *   1. Switch-time 60s probe gate (Web /healthz, TeamHub /healthz + identity,
 *      Node Services /healthz, process lease verification).
 *   2. Post-commit 2-minute crash observation window: periodic health probes
 *      and external crash reports (`recordCrash`); >= 2 crashes trigger an
 *      automatic rollback to `previous.json` and denylist the faulty version.
 */
export class HealthWatchdogModule implements Module {
  readonly name = "HealthWatchdog";
  readonly dependsOn = ["Config"];
  #ctx: ModuleContext | undefined;
  #observation:
    | {
        readonly appVersion: string;
        readonly maxCrashes: number;
        readonly onRollback: (
          reason: string,
          crashedServices?: readonly string[],
        ) => Promise<void>;
        readonly crashedServices: Set<string>;
        crashes: number;
        triggered: boolean;
        polling: boolean;
        timer: NodeJS.Timeout;
        pollTimer?: NodeJS.Timeout;
      }
    | undefined;

  async start(ctx: ModuleContext): Promise<void> {
    this.#ctx = ctx;
  }

  async stop(): Promise<void> {
    this.stopObservation();
  }

  async waitForHealthy(
    probes: readonly HealthProbe[],
    options: HealthGateOptions = {},
  ): Promise<HealthGateResult> {
    const timeoutMs = options.timeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
    const intervalMs = options.intervalMs ?? DEFAULT_GATE_INTERVAL_MS;
    const signal = options.signal;
    const startedAt = Date.now();
    let lastFailed: string[] = probes.map((p) => p.name);

    while (Date.now() - startedAt <= timeoutMs) {
      if (signal?.aborted) {
        return {
          ok: false,
          aborted: true,
          failedProbes: lastFailed,
          elapsedMs: Date.now() - startedAt,
        };
      }
      const results = await Promise.all(
        probes.map(async (probe) => {
          try {
            return { name: probe.name, ok: await probe.check() };
          } catch {
            return { name: probe.name, ok: false };
          }
        }),
      );
      if (signal?.aborted) {
        return {
          ok: false,
          aborted: true,
          failedProbes: lastFailed,
          elapsedMs: Date.now() - startedAt,
        };
      }
      lastFailed = results.filter((r) => !r.ok).map((r) => r.name);
      if (lastFailed.length === 0) {
        return {
          ok: true,
          failedProbes: [],
          elapsedMs: Date.now() - startedAt,
        };
      }
      const remaining = timeoutMs - (Date.now() - startedAt);
      if (remaining <= 0) break;
      await sleep(Math.min(intervalMs, remaining), signal).catch(
        () => undefined,
      );
    }

    if (signal?.aborted) {
      return {
        ok: false,
        aborted: true,
        failedProbes: lastFailed,
        elapsedMs: Date.now() - startedAt,
      };
    }

    return {
      ok: false,
      failedProbes: lastFailed,
      elapsedMs: Date.now() - startedAt,
    };
  }

  startObservation(options: CrashObservationOptions): void {
    this.stopObservation();
    const windowMs = options.windowMs ?? DEFAULT_OBSERVATION_WINDOW_MS;
    const maxCrashes = options.maxCrashes ?? DEFAULT_MAX_CRASHES;
    const timer = setTimeout(() => {
      if (this.#observation?.pollTimer) {
        clearInterval(this.#observation.pollTimer);
      }
      this.#ctx?.log.info("health_watchdog.observation_passed", {
        appVersion: options.appVersion,
      });
      this.#observation = undefined;
    }, windowMs);
    timer.unref?.();

    const obs = {
      appVersion: options.appVersion,
      maxCrashes,
      onRollback: options.onRollback,
      crashedServices: new Set<string>(),
      crashes: 0,
      triggered: false,
      polling: false,
      timer,
      pollTimer: undefined as NodeJS.Timeout | undefined,
    };

    const probes = options.probes ?? [];
    if (probes.length > 0) {
      const pollIntervalMs =
        options.pollIntervalMs ?? DEFAULT_OBSERVATION_POLL_INTERVAL_MS;
      const pollTimer = setInterval(() => {
        if (this.#observation !== obs || obs.triggered || obs.polling) return;
        obs.polling = true;
        void (async () => {
          try {
            const results = await Promise.all(
              probes.map(async (probe) => {
                try {
                  return { name: probe.name, ok: await probe.check() };
                } catch {
                  return { name: probe.name, ok: false };
                }
              }),
            );
            if (this.#observation !== obs || obs.triggered) return;
            const failed = results.filter((r) => !r.ok).map((r) => r.name);
            if (failed.length > 0) {
              await this.recordCrash(
                failed,
                "Post-commit health probe failed during observation window",
              );
            }
          } finally {
            obs.polling = false;
          }
        })();
      }, pollIntervalMs);
      pollTimer.unref?.();
      obs.pollTimer = pollTimer;
    }

    this.#observation = obs;
  }

  stopObservation(): void {
    if (!this.#observation) return;
    clearTimeout(this.#observation.timer);
    if (this.#observation.pollTimer) {
      clearInterval(this.#observation.pollTimer);
    }
    this.#observation = undefined;
  }

  isObserving(appVersion?: string): boolean {
    if (!this.#observation) return false;
    return appVersion ? this.#observation.appVersion === appVersion : true;
  }

  async recordCrash(
    serviceNames: string | readonly string[],
    reason: string,
  ): Promise<boolean> {
    const obs = this.#observation;
    if (!obs || obs.triggered) return false;
    const names = (
      typeof serviceNames === "string" ? [serviceNames] : serviceNames
    )
      .map((name) => name.trim())
      .filter(Boolean);
    const label = names.length > 0 ? names.join(", ") : "unknown";
    obs.crashes += 1;
    for (const name of names) {
      obs.crashedServices.add(name);
    }
    this.#ctx?.log.warn("health_watchdog.crash_recorded", {
      appVersion: obs.appVersion,
      service: label,
      services: names,
      crashes: obs.crashes,
      maxCrashes: obs.maxCrashes,
      reason,
    });
    if (obs.crashes < obs.maxCrashes) return false;

    obs.triggered = true;
    clearTimeout(obs.timer);
    if (obs.pollTimer) {
      clearInterval(obs.pollTimer);
    }
    this.#observation = undefined;
    await obs.onRollback(
      `${label} crashed ${obs.crashes} times within observation window: ${reason}`,
      [...obs.crashedServices],
    );
    return true;
  }
}
