import {
  applySteadyDownload,
  steadyModelDownload,
  type MonotonicDownloadInput,
  type SteadyModelDownload,
} from "@linger/service-kit/steady-download";
import { useState } from "react";

export {
  applySteadyDownload,
  steadyModelDownload,
  type MonotonicDownloadInput,
  type SteadyModelDownload,
};

interface KeyedSteadyState {
  readonly key: string;
  readonly steady: SteadyModelDownload | null;
}

/** Tracks monotonic download progress for one model row keyed by model/computer key. */
export function useSteadyModelDownload<T extends MonotonicDownloadInput>(
  modelKey: string,
  state: string,
  download: T | undefined,
): {
  readonly download: T | undefined;
  readonly steady: SteadyModelDownload | null;
} {
  const [tracked, setTracked] = useState<KeyedSteadyState>({
    key: modelKey,
    steady: null,
  });
  const previous = tracked.key === modelKey ? tracked.steady : null;
  const next = steadyModelDownload(previous, state, download);
  if (tracked.key !== modelKey || next !== tracked.steady) {
    setTracked({ key: modelKey, steady: next });
  }
  return {
    download: applySteadyDownload(download, next),
    steady: next,
  };
}

export interface SteadyModelListItem<T extends MonotonicDownloadInput> {
  readonly download?: T;
  readonly id: string;
  readonly state: string;
}

interface ScopedSteadyMap {
  readonly entries: Readonly<Record<string, SteadyModelDownload>>;
  readonly scopeKey: string;
}

/**
 * Tracks monotonic download progress independently per model ID in a list,
 * resetting automatically when `scopeKey` (such as a Computer ID) changes.
 */
export function useSteadyModelDownloads<T extends MonotonicDownloadInput>(
  models: readonly SteadyModelListItem<T>[],
  scopeKey = "",
): Readonly<Record<string, SteadyModelDownload>> {
  const [tracked, setTracked] = useState<ScopedSteadyMap>({
    entries: {},
    scopeKey,
  });

  const previousMap = tracked.scopeKey === scopeKey ? tracked.entries : {};
  let changed = tracked.scopeKey !== scopeKey;
  const next: Record<string, SteadyModelDownload> = {};
  const seen = new Set<string>();
  for (const model of models) {
    seen.add(model.id);
    const prev = previousMap[model.id] ?? null;
    const merged = steadyModelDownload(prev, model.state, model.download);
    if (merged) {
      next[model.id] = merged;
      if (merged !== prev) changed = true;
    } else if (prev !== null) {
      changed = true;
    }
  }
  if (!changed) {
    for (const id of Object.keys(previousMap)) {
      if (!seen.has(id)) {
        changed = true;
        break;
      }
    }
  }
  if (changed) {
    setTracked({ entries: next, scopeKey });
  }
  return changed ? next : previousMap;
}
