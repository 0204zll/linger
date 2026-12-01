import { contextHostRoot } from "../paths.js";
import { localTimeZone } from "./date.js";
import { serviceCredential } from "@linger/service-kit/node";

export interface MemoryScheduleConfig {
  readonly concurrency: number;
  /** The process time zone; days and the hourly calendar turn over in it. */
  readonly timeZone: string;
  readonly weeklyDay: number;
}

export interface MemoryConfig {
  readonly dataRoot: string;
  readonly schedule: MemoryScheduleConfig;
  readonly serviceToken: string;
}

export function readMemoryConfig(
  environment: NodeJS.ProcessEnv = process.env,
): MemoryConfig {
  return Object.freeze({
    dataRoot: contextHostRoot(environment),
    schedule: Object.freeze({
      concurrency: 4,
      timeZone: localTimeZone(),
      weeklyDay: 1,
    }),
    serviceToken: requiredServiceCredential(environment),
  });
}

/** A per-attempt override within the Runner's model invocation bounds. */
export function readDailyModelTimeoutMs(
  environment: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const seconds = environment.MEMORY_DAILY_MODEL_TIMEOUT_SECONDS?.trim();
  if (!seconds) return undefined;
  const duration = Number(seconds);
  if (!/^\d+$/.test(seconds) || duration < 1 || duration > 14_400) {
    throw new TypeError(
      "MEMORY_DAILY_MODEL_TIMEOUT_SECONDS must be an integer from 1 to 14400",
    );
  }
  return duration * 1_000;
}

function requiredServiceCredential(environment: NodeJS.ProcessEnv): string {
  const credential = serviceCredential("node-services-internal", environment);
  if (!credential) throw new TypeError("LINGER_SECRET_SEED is required");
  return credential;
}
