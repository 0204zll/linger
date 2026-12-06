import { minNvidiaDriverForCuda } from "@linger/service-kit/nvidia-driver";
import type { components } from "@linger/wire-contracts/teamhub-public/types";

import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { engineBadgeCopy } from "./local-model-engine";
import { localModelsMessages as m } from "./local-models.messages";
import {
  formatGigabytes,
  joinList,
  loadNoRoomShortfallBytes,
  postureSummary,
  type HostBlockerReason,
  type LocalModelRefusalDetails,
} from "./local-models-rules";

type Schemas = components["schemas"];

/**
 * Every code the Local models page shows, as the message that words it. The
 * page branches on codes only; diagnostic `detail` text from the Computer is
 * shown only where the contract explicitly exposes it for the owner (BYOK
 * endpoint refusals and local BYOK gateway failures). Typing each map by its
 * generated code set makes a new code a type error here until it has copy.
 */

const actionRefusals: Record<
  Schemas["LocalModelsErrorCode"],
  Message<string>
> = {
  AGENT_HAS_ACTIVE_RUNS: m.refusalAgentHasActiveRuns,
  ENGINE_UPGRADE_UNSUPPORTED: m.refusalEngineUpgradeUnsupported,
  LOCAL_COMPUTER_OFFLINE: m.refusalOffline,
  LOCAL_MODEL_ACTION_FAILED: m.refusalActionFailed,
  LOCAL_MODEL_ACTION_UNCONFIRMED: m.refusalUnconfirmed,
  LOCAL_MODEL_ACTION_FORBIDDEN: m.refusalForbidden,
  LOCAL_MODEL_DISK_INSUFFICIENT: m.refusalDiskInsufficient,
  LOCAL_MODEL_DRIVER_UPDATE_REQUIRED: m.refusalDriverUpdateRequired,
  LOCAL_MODEL_GPU_UNSUPPORTED: m.refusalGpuUnsupported,
  LOCAL_MODEL_INVALID_STATE: m.refusalInvalidState,
  LOCAL_MODEL_JOB_RUNNING: m.refusalJobRunning,
  LOCAL_MODEL_MEMORY_INSUFFICIENT: m.refusalMemoryInsufficient,
  LOCAL_MODEL_NO_ROOM: m.refusalNoRoom,
  LOCAL_MODEL_PLATFORM_UNSUPPORTED: m.refusalPlatformUnsupported,
  LOCAL_MODEL_RUNTIME_DEPENDENCY_MISSING: m.refusalRuntimeDependencyMissing,
  LOCAL_MODEL_UNKNOWN: m.refusalModelUnknown,
  LOCAL_MODELS_SERVICE_UNAVAILABLE: m.refusalServiceUnavailable,
  LOCAL_MODELS_UNAVAILABLE: m.refusalToolsUnavailable,
  MODEL_BUSY: m.refusalModelBusy,
};

/** Why an action or a read failed: a TeamHub error code, or anything else. */
export function actionErrorCopy(
  code: string | undefined,
  t: Translate,
  detail?: string,
) {
  if (code === "LOCAL_COMPUTER_NOT_FOUND") {
    return t(m.refusalComputerNotFound);
  }
  const trimmedDetail = detail?.trim();
  if (code === "LOCAL_MODEL_INVALID_STATE" && trimmedDetail) {
    return trimmedDetail;
  }
  return t(
    code && Object.hasOwn(actionRefusals, code)
      ? actionRefusals[code as keyof typeof actionRefusals]
      : m.somethingWentWrong,
  );
}

const modelErrors: Record<Schemas["LocalModelErrorCode"], Message<string>> = {
  CANCELLED: m.errorCancelled,
  CHECKSUM_MISMATCH: m.errorChecksumMismatch,
  DISK_INSUFFICIENT: m.errorDiskInsufficient,
  DOWNLOAD_FAILED: m.errorDownloadFailed,
  DRIVER_UPDATE_REQUIRED: m.errorDriverUpdateRequired,
  ENGINE_START_FAILED: m.errorEngineStartFailed,
  GATEWAY_REGISTRATION_FAILED: m.errorGatewayRegistrationFailed,
  GPU_UNSUPPORTED: m.errorGpuUnsupported,
  HEALTH_CHECK_FAILED: m.errorHealthCheckFailed,
  INVALID_STATE: m.errorInvalidState,
  JOB_RUNNING: m.errorJobRunning,
  LOAD_NO_ROOM: m.errorLoadNoRoom,
  MEMORY_INSUFFICIENT: m.errorMemoryInsufficient,
  MODEL_FILES_MISSING: m.errorModelFilesMissing,
  MODEL_UNKNOWN: m.errorModelUnknown,
  NETWORK_UNAVAILABLE: m.errorNetworkUnavailable,
  OUT_OF_MEMORY: m.errorOutOfMemory,
  PLATFORM_UNSUPPORTED: m.refusalPlatformUnsupported,
  RUNTIME_DEPENDENCY_MISSING: m.errorRuntimeDependencyMissing,
  UNKNOWN_ERROR: m.errorUnknownError,
};

const modelErrorCauses = {
  GATEWAY_HOME_NOT_PRIVATE: {
    withPath: m.errorGatewayHomeNotPrivatePath,
    withoutPath: m.errorGatewayHomeNotPrivate,
  },
} satisfies Record<
  NonNullable<Schemas["LocalModelError"]["cause"]>,
  { withPath: Message; withoutPath: Message }
>;

const modelErrorsShort: Record<
  Schemas["LocalModelErrorCode"],
  Message<string> | undefined
> = {
  CANCELLED: m.shortCancelled,
  CHECKSUM_MISMATCH: m.shortChecksumMismatch,
  DISK_INSUFFICIENT: m.shortDiskInsufficient,
  DOWNLOAD_FAILED: undefined,
  DRIVER_UPDATE_REQUIRED: m.shortDriverUpdateRequired,
  ENGINE_START_FAILED: m.shortEngineStartFailed,
  GATEWAY_REGISTRATION_FAILED: m.shortGatewayRegistrationFailed,
  GPU_UNSUPPORTED: m.shortGpuUnsupported,
  HEALTH_CHECK_FAILED: m.shortHealthCheckFailed,
  INVALID_STATE: m.shortBusy,
  JOB_RUNNING: m.shortBusy,
  LOAD_NO_ROOM: m.shortLoadNoRoom,
  MEMORY_INSUFFICIENT: m.shortMemoryInsufficient,
  MODEL_FILES_MISSING: m.shortModelFilesMissing,
  MODEL_UNKNOWN: m.shortModelUnknown,
  NETWORK_UNAVAILABLE: m.shortNetworkUnavailable,
  OUT_OF_MEMORY: m.shortOutOfMemory,
  PLATFORM_UNSUPPORTED: m.shortNotForComputer,
  RUNTIME_DEPENDENCY_MISSING: m.shortRuntimeDependencyMissing,
  UNKNOWN_ERROR: m.shortUnknownError,
};

/** Whether an async model error code represents a memory headroom load failure. */
export function isMemoryLoadErrorCode(
  code: Schemas["LocalModelError"]["code"] | undefined,
): boolean {
  return code === "LOAD_NO_ROOM" || code === "MEMORY_INSUFFICIENT";
}

function formatLoadShortfallCopy(
  input: LocalModelRefusalDetails | undefined,
  t: Translate,
): string | undefined {
  const shortfall = loadNoRoomShortfallBytes(input);
  if (shortfall === undefined) return undefined;
  if (input?.freeBytes !== undefined && input.needBytes !== undefined) {
    return t(m.errorLoadNoRoomShortfall, {
      free: formatGigabytes(input.freeBytes, t),
      need: formatGigabytes(input.needBytes, t),
      shortfall: formatGigabytes(shortfall, t),
    });
  }
  return t(m.errorLoadNoRoomShortfallOnly, {
    shortfall: formatGigabytes(shortfall, t),
  });
}

/** Short failure summary for a collapsed model row; undefined when the status label suffices. */
export function modelErrorShortCopy(
  error: Schemas["LocalModelError"] | undefined,
  t: Translate,
) {
  if (!error) return undefined;
  if (error.code === "INVALID_STATE" && error.detail?.trim()) {
    return error.detail.trim();
  }
  if (isMemoryLoadErrorCode(error.code)) {
    const shortfall = loadNoRoomShortfallBytes({
      freeBytes: error.free_bytes,
      needBytes: error.need_bytes,
      shortfallBytes: error.shortfall_bytes,
    });
    if (shortfall !== undefined) {
      return t(m.shortLoadNoRoomShortfall, {
        shortfall: formatGigabytes(shortfall, t),
      });
    }
  }
  const message = Object.hasOwn(modelErrorsShort, error.code)
    ? modelErrorsShort[error.code]
    : m.shortUnknownError;
  return message ? t(message) : undefined;
}

/**
 * Why the last load or download of a model failed. A cause names the fix;
 * its path reaches only the Computer's owner.
 */
export function modelErrorCopy(
  error: Schemas["LocalModelError"],
  t: Translate,
) {
  if (error.cause && Object.hasOwn(modelErrorCauses, error.cause)) {
    const cause = modelErrorCauses[error.cause];
    return error.path
      ? t(cause.withPath, { path: error.path })
      : t(cause.withoutPath);
  }
  if (error.code === "INVALID_STATE" && error.detail?.trim()) {
    return error.detail.trim();
  }
  if (isMemoryLoadErrorCode(error.code)) {
    const shortfallCopy = formatLoadShortfallCopy(
      {
        freeBytes: error.free_bytes,
        needBytes: error.need_bytes,
        shortfallBytes: error.shortfall_bytes,
      },
      t,
    );
    if (shortfallCopy) return shortfallCopy;
  }
  return t(
    Object.hasOwn(modelErrors, error.code)
      ? modelErrors[error.code]
      : m.errorUnknownError,
  );
}

/** Exact shortfall copy for a 409 LOCAL_MODEL_NO_ROOM action refusal. */
export function loadNoRoomRefusalCopy(
  refusal: LocalModelRefusalDetails | undefined,
  t: Translate,
): string {
  return formatLoadShortfallCopy(refusal, t) ?? t(m.refusalNoRoom);
}

/** Exact shortfall copy for a 409 LOCAL_MODEL_MEMORY_INSUFFICIENT action refusal. */
export function memoryInsufficientRefusalCopy(
  refusal: LocalModelRefusalDetails | undefined,
  t: Translate,
): string {
  return formatLoadShortfallCopy(refusal, t) ?? t(m.refusalMemoryInsufficient);
}

/** Compact pill and tooltip for a loaded model running on a lower-memory posture. */
export function degradedBadgeCopy(
  model: Schemas["LocalModel"],
  t: Translate,
): { label: string; title?: string } | undefined {
  if (model.state !== "loaded" || !model.degraded) return undefined;
  const effective = model.effective_posture
    ? postureSummary(model.effective_posture, t)
    : undefined;
  const requested = model.requested_posture
    ? postureSummary(model.requested_posture, t)
    : undefined;
  return {
    label: effective
      ? t(m.lowMemoryModePillPosture, { posture: effective })
      : t(m.lowMemoryModePill),
    ...(effective && requested
      ? {
          title: t(m.degradedPostureTooltip, { effective, requested }),
        }
      : {}),
  };
}

/** Expanded details explanation for a loaded model running in low-memory mode. */
export function degradedDetailCopy(
  model: Schemas["LocalModel"],
  t: Translate,
): string | undefined {
  if (model.state !== "loaded" || !model.degraded) return undefined;
  if (model.effective_posture && model.requested_posture) {
    return t(m.degradedPostureDetail, {
      effective: postureSummary(model.effective_posture, t),
      requested: postureSummary(model.requested_posture, t),
    });
  }
  return t(m.degradedPostureDetailSimple);
}

/** Subtle status-line indicator and details explanation for tight memory pressure. */
export function pressureWarningCopy(
  warning: Schemas["LocalModelPressureWarning"] | undefined,
  t: Translate,
): { detail: string; label: string } | undefined {
  if (!warning) return undefined;
  return {
    detail: t(
      warning.level === "high" ? m.tightMemoryHighDetail : m.tightMemoryDetail,
    ),
    label: t(m.tightMemoryIndicator),
  };
}

const notes = {
  NO_ROOM_TO_LOAD: m.noteNoRoomToLoad,
} satisfies Record<Schemas["LocalModelNote"]["code"], Message>;

/** Why a finished download did not load by itself; `place` names its memory. */
export function modelNoteCopy(
  code: Schemas["LocalModelNote"]["code"],
  place: string | undefined,
  t: Translate,
) {
  if (!Object.hasOwn(notes, code)) return t(m.somethingWentWrong);
  return t(notes[code], { place: place ?? t(m.placeMemory) });
}

type MemoryShortfallSource = Pick<
  Schemas["LocalModel"],
  "availability" | "memory_bytes"
>;

function memoryShortfallNeedBytes(
  model: MemoryShortfallSource,
): number | undefined {
  const reason = model.availability.reason;
  if (
    reason?.code === "MEMORY_INSUFFICIENT" &&
    reason.need_bytes !== undefined
  ) {
    return reason.need_bytes;
  }
  return model.memory_bytes > 0 ? model.memory_bytes : undefined;
}

/**
 * Short warning label for a model that cannot currently fit in VRAM/RAM,
 * shared by download-only rows and standby rows awaiting memory headroom.
 */
export function memoryLoadShortfallShortCopy(
  model: MemoryShortfallSource,
  t: Translate,
): string {
  const reason =
    model.availability.reason?.code === "MEMORY_INSUFFICIENT"
      ? model.availability.reason
      : undefined;
  const needBytes = memoryShortfallNeedBytes(model);
  if (reason?.memory_kind === "vram") {
    return needBytes === undefined
      ? t(m.shortLoadNeedsVram)
      : t(m.shortLoadNeedsVramSize, { need: formatGigabytes(needBytes, t) });
  }
  if (reason?.memory_kind === "ram") {
    return needBytes === undefined
      ? t(m.shortLoadNeedsRam)
      : t(m.shortLoadNeedsRamSize, { need: formatGigabytes(needBytes, t) });
  }
  return needBytes === undefined
    ? t(m.shortLoadNeedsMemory)
    : t(m.shortLoadNeedsMemorySize, { need: formatGigabytes(needBytes, t) });
}

type MemoryNeedMessage = Message<`${string}{need}${string}`>;
type MemorySizesMessage = Message<`${string}{need}${string}{have}${string}`>;

interface MemoryShortfallDetailMessages {
  memory: Message<string>;
  memoryNeedOnly: MemoryNeedMessage;
  memorySizes: MemorySizesMessage;
  ram: Message<string>;
  ramSizes: MemorySizesMessage;
  vram: Message<string>;
  vramSizes: MemorySizesMessage;
}

const downloadOnlyDetailMessages: MemoryShortfallDetailMessages = {
  memory: m.downloadOnlyMemory,
  memoryNeedOnly: m.downloadOnlyMemoryNeedOnly,
  memorySizes: m.downloadOnlyMemorySizes,
  ram: m.downloadOnlyRam,
  ramSizes: m.downloadOnlyRamSizes,
  vram: m.downloadOnlyVram,
  vramSizes: m.downloadOnlyVramSizes,
};

const standbyShortfallDetailMessages: MemoryShortfallDetailMessages = {
  memory: m.standbyShortfallMemory,
  memoryNeedOnly: m.standbyShortfallMemoryNeedOnly,
  memorySizes: m.standbyShortfallMemorySizes,
  ram: m.standbyShortfallRam,
  ramSizes: m.standbyShortfallRamSizes,
  vram: m.standbyShortfallVram,
  vramSizes: m.standbyShortfallVramSizes,
};

function memoryShortfallDetailCopy(
  model: MemoryShortfallSource,
  messages: MemoryShortfallDetailMessages,
  t: Translate,
): string {
  const reason =
    model.availability.reason?.code === "MEMORY_INSUFFICIENT"
      ? model.availability.reason
      : undefined;
  const needBytes = memoryShortfallNeedBytes(model);
  const sizes =
    needBytes !== undefined && reason?.have_bytes !== undefined
      ? {
          have: formatGigabytes(reason.have_bytes, t),
          need: formatGigabytes(needBytes, t),
        }
      : undefined;
  if (reason?.memory_kind === "vram") {
    return sizes ? t(messages.vramSizes, sizes) : t(messages.vram);
  }
  if (reason?.memory_kind === "ram") {
    return sizes ? t(messages.ramSizes, sizes) : t(messages.ram);
  }
  if (sizes) return t(messages.memorySizes, sizes);
  if (needBytes !== undefined) {
    return t(messages.memoryNeedOnly, {
      need: formatGigabytes(needBytes, t),
    });
  }
  return t(messages.memory);
}

/** Full amber warning explaining why a downloadable model downloads to standby only. */
export function downloadOnlyDetailCopy(
  model: MemoryShortfallSource,
  t: Translate,
): string {
  return memoryShortfallDetailCopy(model, downloadOnlyDetailMessages, t);
}

/** Full amber standby callout for an on-disk `idle` model currently short on VRAM/RAM. */
export function standbyMemoryShortfallCopy(
  model: MemoryShortfallSource,
  t: Translate,
): string {
  return memoryShortfallDetailCopy(model, standbyShortfallDetailMessages, t);
}

type AvailabilityReason = Schemas["LocalModelAvailabilityReason"];

/** The short reason on a row that can't be downloaded. */
export function unavailableShortCopy(
  reason: AvailabilityReason | undefined,
  t: Translate,
) {
  if (!reason || reason.code === "PLATFORM_UNSUPPORTED")
    return t(m.shortNotForComputer);
  switch (reason.code) {
    case "GPU_UNSUPPORTED":
      return t(m.shortGpuUnsupported);
    case "DRIVER_UPDATE_REQUIRED":
      return t(m.shortDriverUpdateRequired);
    case "RUNTIME_DEPENDENCY_MISSING":
      return t(m.shortRuntimeDependencyMissing);
    case "UNAVAILABLE":
      return t(m.shortUnavailable);
    case "DISK_INSUFFICIENT":
      return reason.need_bytes === undefined
        ? t(m.shortNeedsDisk)
        : t(m.shortNeedsDiskSize, {
            need: formatGigabytes(reason.need_bytes, t),
          });
    case "MEMORY_INSUFFICIENT":
      if (reason.memory_kind === "ram") {
        return reason.need_bytes === undefined
          ? t(m.shortNeedsSystemMemory)
          : t(m.shortNeedsSystemMemorySize, {
              need: formatGigabytes(reason.need_bytes, t),
            });
      }
      if (reason.memory_kind === "vram") {
        return reason.need_bytes === undefined
          ? t(m.shortNeedsVram)
          : t(m.shortNeedsVramSize, {
              need: formatGigabytes(reason.need_bytes, t),
            });
      }
      return reason.need_bytes === undefined
        ? t(m.shortNeedsMemory)
        : t(m.shortNeedsSize, { need: formatGigabytes(reason.need_bytes, t) });
    default:
      return t(m.shortUnavailable);
  }
}

/** The full reason a model can't be downloaded, shown in its details. */
export function unavailableCopy(
  reason: AvailabilityReason | undefined,
  reclaimable: boolean,
  t: Translate,
  engine?: string,
) {
  const sizes =
    reason?.need_bytes === undefined || reason.have_bytes === undefined
      ? undefined
      : {
          have: formatGigabytes(reason.have_bytes, t),
          need: formatGigabytes(reason.need_bytes, t),
        };
  switch (reason?.code) {
    case "MEMORY_INSUFFICIENT":
      if (reason.memory_kind === "ram") {
        if (sizes)
          return t(
            reclaimable
              ? m.unavailableSystemMemorySizesReclaimable
              : m.unavailableSystemMemorySizes,
            sizes,
          );
        return t(
          reclaimable
            ? m.unavailableSystemMemoryReclaimable
            : m.unavailableSystemMemory,
        );
      }
      if (reason.memory_kind === "vram") {
        if (sizes)
          return t(
            reclaimable
              ? m.unavailableVramSizesReclaimable
              : m.unavailableVramSizes,
            sizes,
          );
        return t(
          reclaimable ? m.unavailableVramReclaimable : m.unavailableVram,
        );
      }
      if (sizes)
        return t(
          reclaimable
            ? m.unavailableMemorySizesReclaimable
            : m.unavailableMemorySizes,
          sizes,
        );
      return t(
        reclaimable ? m.unavailableMemoryReclaimable : m.unavailableMemory,
      );
    case "DISK_INSUFFICIENT":
      return sizes ? t(m.unavailableDiskSizes, sizes) : t(m.unavailableDisk);
    case "GPU_UNSUPPORTED":
      if (reason.gpu_vendor === "amd") return t(m.unavailableGpuAmd);
      if (reason.gpu_vendor === "intel") return t(m.unavailableGpuIntel);
      return t(m.unavailableGpuNone);
    case "DRIVER_UPDATE_REQUIRED": {
      const driver = minNvidiaDriverForCuda(reason.required_cuda);
      if (engine) {
        if (reason.detected_cuda && reason.required_cuda) {
          if (driver) {
            return t(m.unavailableDriverEngineVersionsDriver, {
              detected: reason.detected_cuda,
              driver,
              engine,
              required: reason.required_cuda,
            });
          }
          return t(m.unavailableDriverEngineVersions, {
            detected: reason.detected_cuda,
            engine,
            required: reason.required_cuda,
          });
        }
        if (reason.required_cuda) {
          if (driver) {
            return t(m.unavailableDriverEngineRequiredDriver, {
              driver,
              engine,
              required: reason.required_cuda,
            });
          }
          return t(m.unavailableDriverEngineRequiredOnly, {
            engine,
            required: reason.required_cuda,
          });
        }
      }
      if (reason.detected_cuda && reason.required_cuda) {
        if (driver) {
          return t(m.unavailableDriverUpdateVersionsDriver, {
            detected: reason.detected_cuda,
            driver,
            required: reason.required_cuda,
          });
        }
        return t(m.unavailableDriverUpdateVersions, {
          detected: reason.detected_cuda,
          required: reason.required_cuda,
        });
      }
      if (reason.required_cuda) {
        return t(m.unavailableDriverUpdateRequiredOnly, {
          required: reason.required_cuda,
        });
      }
      return t(m.unavailableDriverUpdateUnknown);
    }
    case "RUNTIME_DEPENDENCY_MISSING":
      if (reason.missing_libraries?.length) {
        return t(m.unavailableMissingLibraries, {
          libraries: joinList(reason.missing_libraries, t),
        });
      }
      if (reason.detected_glibc && reason.required_glibc) {
        return t(m.unavailableGlibcVersions, {
          detected: reason.detected_glibc,
          required: reason.required_glibc,
        });
      }
      return t(m.unavailableRuntimeDependency);
    case "UNAVAILABLE":
      return t(m.unavailableGeneric);
    case "PLATFORM_UNSUPPORTED":
    case undefined:
      return t(m.refusalPlatformUnsupported);
    default:
      return t(m.unavailableGeneric);
  }
}

/** Banner explaining a host-wide requirement blocking local model downloads. */
export function hostBlockerCopy(blocker: HostBlockerReason, t: Translate) {
  switch (blocker.code) {
    case "GPU_UNSUPPORTED":
      return {
        body: t(
          blocker.gpu_vendor === "amd"
            ? m.hostBlockerGpuAmdBody
            : blocker.gpu_vendor === "intel"
              ? m.hostBlockerGpuIntelBody
              : m.hostBlockerGpuNoneBody,
        ),
        title: t(m.hostBlockerGpuTitle),
      };
    case "DRIVER_UPDATE_REQUIRED":
      return {
        body:
          blocker.detected_cuda && blocker.required_cuda
            ? t(m.hostBlockerDriverBody, {
                detected: blocker.detected_cuda,
                required: blocker.required_cuda,
              })
            : blocker.required_cuda
              ? t(m.hostBlockerDriverRequiredOnlyBody, {
                  required: blocker.required_cuda,
                })
              : t(m.hostBlockerDriverUnknownBody),
        title: t(m.hostBlockerDriverTitle),
      };
    case "RUNTIME_DEPENDENCY_MISSING":
      return {
        body: blocker.missing_libraries?.length
          ? t(m.hostBlockerRuntimeLibrariesBody, {
              libraries: joinList(blocker.missing_libraries, t),
            })
          : blocker.detected_glibc && blocker.required_glibc
            ? t(m.hostBlockerRuntimeGlibcBody, {
                detected: blocker.detected_glibc,
                required: blocker.required_glibc,
              })
            : t(m.hostBlockerRuntimeGenericBody),
        title: t(m.hostBlockerRuntimeTitle),
      };
  }
}

/** Warning banner explaining that localmodels debug mode is overriding the catalog. */
export function debugBannerCopy(
  debug: Schemas["LocalModelsDebugInfo"],
  t: Translate,
) {
  const title = t(
    debug.mode === "simulate"
      ? m.debugBannerSimulateTitle
      : m.debugBannerTinyTitle,
  );
  if (debug.source === "env") {
    return { body: t(m.debugBannerEnvBody), title };
  }
  return {
    body: debug.config_path
      ? t(m.debugBannerConfigBody, { path: debug.config_path })
      : t(m.debugBannerConfigBodyHidden),
    title,
  };
}

const libraryUnavailable = {
  NOT_REPORTED: {
    body: m.libraryNotReportedBody,
    title: m.libraryNotReportedTitle,
  },
  TOOL_FAILED: {
    body: m.libraryToolFailedBody,
    title: m.libraryToolFailedTitle,
  },
  TOOL_NOT_INSTALLED: {
    body: m.libraryToolNotInstalledBody,
    title: m.libraryToolNotInstalledTitle,
  },
} satisfies Record<
  Schemas["LocalModelsViewUnavailableReason"]["code"],
  { body: Message<string>; title: Message }
>;

/** Why a Computer reports no model library. */
export function libraryUnavailableCopy(
  code: Schemas["LocalModelsViewUnavailableReason"]["code"] | undefined,
  computer: string,
  t: Translate,
) {
  const copy =
    code && Object.hasOwn(libraryUnavailable, code)
      ? libraryUnavailable[code]
      : libraryUnavailable.NOT_REPORTED;
  return { body: t(copy.body), title: t(copy.title, { computer }) };
}

const capabilityLabels: Record<
  Schemas["LocalModelCapability"],
  Message<string>
> = {
  coding: m.capabilityCoding,
  multilingual: m.capabilityMultilingual,
  reasoning: m.capabilityReasoning,
  tool_use: m.capabilityToolUse,
  vision: m.capabilityVision,
};

/** Human-readable badge label for a verified model capability. */
export function capabilityCopy(
  capability: Schemas["LocalModelCapability"],
  t: Translate,
) {
  return Object.hasOwn(capabilityLabels, capability)
    ? t(capabilityLabels[capability])
    : capability;
}

const architectureLabels: Record<
  Schemas["LocalModelArchitecture"],
  Message<string>
> = {
  dense: m.architectureDense,
  moe: m.architectureMoe,
};

/** Human-readable architecture label for display in model details. */
export function architectureCopy(
  architecture: Schemas["LocalModelArchitecture"],
  t: Translate,
) {
  return Object.hasOwn(architectureLabels, architecture)
    ? t(architectureLabels[architecture])
    : architecture;
}

export { engineBadgeCopy };

/** Concise explanation of how this inference engine uses memory, for details. */
export function engineHintCopy(
  engine: Schemas["LocalModelEngine"] | undefined,
  fit: Schemas["LocalModelFit"],
  t: Translate,
  platform?: Schemas["LocalModelHost"]["platform"],
): string | undefined {
  const unified =
    fit === "unified" || (fit === "none" && platform === "darwin");
  switch (engine) {
    case "polystrata":
      return t(
        unified ? m.engineHintPolystrataUnified : m.engineHintPolystrata,
      );
    case "strata":
      return t(unified ? m.engineHintStrataUnified : m.engineHintStrata);
    case "llama.cpp":
      if (fit === "gpu") return t(m.engineHintLlamaCpp);
      if (fit === "unified") return t(m.engineHintLlamaCppUnified);
      if (fit === "system") return t(m.engineHintLlamaCppSystem);
      return undefined;
    default:
      return undefined;
  }
}

/** Human-readable concurrency slot summary from the structured `concurrency` field. */
export function concurrencyCopy(
  concurrency: number | undefined,
  t: Translate,
): string | undefined {
  if (concurrency === undefined || concurrency < 1) return undefined;
  return concurrency === 1
    ? t(m.concurrencySingle)
    : t(m.concurrencyMultiple, { count: concurrency });
}

const modelSourceRefusals: Record<
  Schemas["ModelSourceErrorCode"],
  Message<string>
> = {
  AGENT_HAS_ACTIVE_RUNS: m.sourceAgentsWorking,
  BYOK_AUTH_FAILED: m.sourceByokAuthFailed,
  BYOK_GATEWAY_FAILED: m.sourceByokGatewayFailed,
  BYOK_INVALID_CONFIG: m.sourceByokInvalidConfig,
  BYOK_NOT_FOUND: m.sourceByokNotFound,
  BYOK_UNREACHABLE: m.sourceByokUnreachable,
  BYOK_UPSTREAM_REJECTED: m.sourceByokUpstreamRejected,
  LOCAL_COMPUTER_OFFLINE: m.refusalOffline,
  LOCAL_MODEL_NO_ROOM: m.sourceNoRoom,
  LOCAL_MODEL_UNKNOWN: m.refusalModelUnknown,
  MODEL_SOURCE_FAILED: m.sourceSwitchFailed,
  MODEL_SOURCE_FORBIDDEN: m.sourceForbidden,
  MODEL_SOURCE_SERVICE_UNAVAILABLE: m.refusalServiceUnavailable,
  MODEL_SOURCE_UNAVAILABLE: m.sourceUnavailable,
  MODEL_SOURCE_UNCONFIRMED: m.sourceUnconfirmed,
  RUNTIME_NOT_ENABLED: m.sourceRuntimeNotEnabled,
};

/** Why a model-source switch or endpoint test failed. */
export function modelSourceErrorCopy(code: string | undefined, t: Translate) {
  return t(
    code && Object.hasOwn(modelSourceRefusals, code)
      ? modelSourceRefusals[code as keyof typeof modelSourceRefusals]
      : m.somethingWentWrong,
  );
}

// For these the Computer's own message names the address it sent to and the
// endpoint's HTTP status, so it is shown as it is.
const byokEndpointRefusals = new Set([
  "BYOK_AUTH_FAILED",
  "BYOK_NOT_FOUND",
  "BYOK_UNREACHABLE",
  "BYOK_UPSTREAM_REJECTED",
]);

/** Structured failure returned by TeamHub's model-source endpoints. */
export interface ModelSourceFailure {
  code?: string;
  details?: readonly { field: string; reason: string }[];
  message?: string;
}

/**
 * Why a model-source switch failed, preserving owner-visible Computer detail
 * when the contract provides it.
 */
export function modelSourceFailureCopy(
  error: ModelSourceFailure | undefined,
  t: Translate,
) {
  if (error?.code === "BYOK_GATEWAY_FAILED") {
    const detail = error.details
      ?.find((entry) => entry.field === "gateway")
      ?.reason.trim();
    return detail
      ? t(m.sourceByokGatewayFailedDetail, { detail })
      : t(m.sourceByokGatewayFailed);
  }
  if (error?.code === "MODEL_SOURCE_UNCONFIRMED") {
    return modelSourceErrorCopy(error.code, t);
  }
  return byokFailureCopy(error?.code, error?.message ?? "", t);
}

/** Why a request to a BYOK endpoint (a test or a model listing) failed. */
export function byokFailureCopy(
  code: string | undefined,
  message: string,
  t: Translate,
) {
  if (code === "MODEL_SOURCE_UNCONFIRMED") {
    return t(m.sourceByokProbeUnconfirmed);
  }
  return code && byokEndpointRefusals.has(code) && message
    ? message
    : modelSourceErrorCopy(code, t);
}

/** Why reading a Computer's model source failed. */
export function modelSourceReadErrorCopy(
  code: string | undefined,
  t: Translate,
) {
  if (code === "MODEL_SOURCE_SERVICE_UNAVAILABLE") {
    return t(modelSourceRefusals.MODEL_SOURCE_SERVICE_UNAVAILABLE);
  }
  if (code === "MODEL_SOURCE_UNCONFIRMED") {
    return t(m.sourceReadUnconfirmed);
  }
  return t(m.sourceReadFailed);
}

export const modelSourceModeLabels: Record<
  Schemas["ModelSourceMode"],
  Message<string>
> = {
  byok: m.modeByok,
  local: m.modeLocal,
  subscription: m.modeSubscription,
};

/** Product and protocol names read the same in every language. */
export const modelSourceRuntimeLabels: Record<
  Schemas["ModelSourceRuntime"],
  string
> = { claude: "Claude Code", codex: "Codex", pi: "Pi" };

export const byokProtocolLabels: Record<Schemas["ByokProtocol"], string> = {
  anthropic: "Anthropic Messages",
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
};

const quantFidelityLabels: Record<
  Schemas["LocalModelQuantFidelity"],
  Message<string>
> = {
  balanced: m.quantFidelityBalanced,
  compact: m.quantFidelityCompact,
  high_fidelity_compact: m.quantFidelityHighFidelityCompact,
  near_lossless: m.quantFidelityNearLossless,
  ultra_compact: m.quantFidelityUltraCompact,
};

/**
 * Plain-language quantization tier from the Computer's structured
 * `quant_fidelity`, so a compact quantization reads by what it keeps rather
 * than by its bit width. Undefined when the Computer did not say.
 */
export function quantFidelityCopy(
  fidelity: Schemas["LocalModelQuantFidelity"] | undefined,
  t: Translate,
): string | undefined {
  if (!fidelity || !Object.hasOwn(quantFidelityLabels, fidelity)) {
    return undefined;
  }
  return t(quantFidelityLabels[fidelity]);
}

/** The quantization written for people: "High-fidelity compact · GSQ-RCO-IQ3_S", else the raw quant. */
export function quantDisplayCopy(
  model: Pick<Schemas["LocalModel"], "quant" | "quant_fidelity">,
  t: Translate,
): string {
  const fidelity = quantFidelityCopy(model.quant_fidelity, t);
  return fidelity
    ? t(m.quantFidelityWithQuant, { fidelity, quant: model.quant })
    : model.quant;
}

/**
 * The savings against the larger Q4-class sibling localmodels compared this
 * build with: "Saves 5.8 GB download · 5.1 GB VRAM vs UD-Q4_K_XL".
 */
export function baselineSavingsCopy(
  model: Pick<Schemas["LocalModel"], "baseline_comparison" | "offload_mode">,
  t: Translate,
): string | undefined {
  const comparison = model.baseline_comparison;
  if (
    !comparison ||
    (comparison.download_saved_bytes <= 0 && comparison.memory_saved_bytes <= 0)
  ) {
    return undefined;
  }
  const values = {
    download: formatGigabytes(comparison.download_saved_bytes, t),
    memory: formatGigabytes(comparison.memory_saved_bytes, t),
    reference: comparison.reference_quant,
  };
  const unifiedOrCpu =
    model.offload_mode === "unified" || model.offload_mode === "cpu";
  if (comparison.download_saved_bytes <= 0) {
    return t(
      unifiedOrCpu ? m.baselineSavingsMemoryOnly : m.baselineSavingsVramOnly,
      values,
    );
  }
  if (comparison.memory_saved_bytes <= 0) {
    return t(m.baselineSavingsDownload, values);
  }
  return t(
    unifiedOrCpu ? m.baselineSavingsMemory : m.baselineSavingsVram,
    values,
  );
}

/**
 * Short explanation for GSQ-RCO quantization without promising near-lossless
 * unless localmodels reported `quant_fidelity === "near_lossless"`.
 */
export function quantMethodHintCopy(
  model: Pick<Schemas["LocalModel"], "quant_fidelity" | "quant_method">,
  t: Translate,
): string | undefined {
  if (model.quant_method !== "gsq_rco") return undefined;
  return t(
    model.quant_fidelity === "near_lossless"
      ? m.quantHintGsqRcoNearLossless
      : m.quantHintGsqRcoCompact,
  );
}

const offloadModeLabels: Record<
  Schemas["LocalModelOffloadMode"],
  Message<string>
> = {
  cpu: m.offloadCpu,
  gpu_resident: m.offloadGpuResident,
  hybrid_gpu_ram: m.offloadHybridGpuRam,
  unified: m.offloadUnified,
};

/**
 * How the model holds memory, with its request slots when known:
 * "Full GPU · 2 slots" or "Hybrid GPU + RAM · 1 slot".
 */
export function offloadModeCopy(
  model: Pick<
    Schemas["LocalModel"],
    "concurrency" | "effective_posture" | "offload_mode"
  >,
  t: Translate,
): string | undefined {
  const mode = model.offload_mode;
  if (!mode || !Object.hasOwn(offloadModeLabels, mode)) return undefined;
  const label = t(offloadModeLabels[mode]);
  const slots = model.effective_posture?.slots ?? model.concurrency;
  return slots
    ? t(m.offloadWithSlots, {
        mode: label,
        slots: t(m.postureSlotCount, { count: slots }),
      })
    : label;
}

/**
 * Short labels for the reasons localmodels gives for a pick. The fidelity
 * reasons are worded by `quantFidelityCopy` instead, so they map to nothing.
 */
const recommendationReasonLabels: Record<
  Schemas["LocalModelRecommendationReason"],
  Message<string> | undefined
> = {
  best_quality_for_hardware: m.reasonBestForHardware,
  fits_low_vram: m.reasonFitsLowVram,
  high_fidelity_compact_quant: undefined,
  hybrid_gpu_ram_offload: m.reasonHybridOffload,
  long_context: m.reasonLongContext,
  near_lossless_quant: undefined,
  polystrata_engine: m.reasonPolystrataEngine,
  prefix_cache: m.reasonPrefixCache,
  smaller_footprint: m.reasonSmallerFootprint,
};

/**
 * One scannable line of why the Computer picked this build, at most four
 * items: the best-for-host reason, the fidelity tier, then the engine and the
 * remaining reasons in the order localmodels gave them.
 */
export function recommendationStripItems(
  model: Pick<
    Schemas["LocalModel"],
    "best_for_host" | "quant_fidelity" | "recommendation_reasons"
  >,
  t: Translate,
): string[] {
  const reasons = model.recommendation_reasons ?? [];
  const items: string[] = [];
  if (model.best_for_host || reasons.includes("best_quality_for_hardware")) {
    items.push(t(m.reasonBestForHardware));
  }
  const fidelity = quantFidelityCopy(model.quant_fidelity, t);
  if (fidelity) items.push(fidelity);
  for (const reason of reasons) {
    if (reason === "best_quality_for_hardware") continue;
    const label = Object.hasOwn(recommendationReasonLabels, reason)
      ? recommendationReasonLabels[reason]
      : undefined;
    if (label) items.push(t(label));
  }
  return items.slice(0, 4);
}
