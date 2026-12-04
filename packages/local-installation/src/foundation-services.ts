/**
 * Legacy foundation-services hook kept for installer call-site compatibility.
 * Local models and BYOK now connect directly to Pi without a Bifrost or
 * foundations controller, so this only persists GPU-sharing consent and clears
 * any stale `model-services.json` descriptor left by an earlier release.
 */
import path from "node:path";
import { rm } from "node:fs/promises";
import type { Instance } from "./instance.js";
import {
  retireLegacyBifrost,
  type runLocalmodels,
} from "./localmodels-tool.js";
import type { InstallerEvent } from "./events.js";
import type { SetupChoice } from "./setup-plan.js";
import { retireLegacyFoundationsController } from "./model-gateway.js";
import type { WindowsProcess } from "./native-process-identity.js";
import { writeGpuSharing } from "./setup-selection.js";

/** Clears any stale legacy controller descriptor and stops any lingering legacy controller when GPU sharing is revoked. */
export async function revokeFoundationGpuSharing(
  instance: Instance,
  options: { home: string; mainPlan: boolean; signal: AbortSignal },
  _dependencies: { run?: typeof runLocalmodels } = {},
): Promise<void> {
  options.signal.throwIfAborted();
  await retireLegacyFoundationsController(options.home, options.signal);
  await rm(path.join(instance.root, "model-services.json"), { force: true });
}

export async function prepareFoundationServices(
  instance: Instance,
  _choice: SetupChoice,
  options: {
    home: string;
    shareGpu?: boolean;
    mainPlan?: boolean;
    requireController?: boolean;
    lockHeld?: boolean;
    lockWaitMs?: number;
    signal: AbortSignal;
    onEvent?: (event: InstallerEvent) => void;
  },
  dependencies: {
    run?: typeof runLocalmodels;
    listWindowsProcesses?: () => Promise<WindowsProcess[]>;
    killProcess?: (pid: number) => void;
  } = {},
): Promise<void> {
  options.signal.throwIfAborted();
  if (options.shareGpu !== undefined)
    await writeGpuSharing(instance, options.shareGpu);
  await retireLegacyFoundationsController(options.home, options.signal);
  await retireLegacyBifrost(
    options.home,
    { signal: options.signal },
    dependencies,
  );
  await rm(path.join(instance.root, "model-services.json"), { force: true });
}
