import { useCallback, useEffect, useState } from "react";

// The desktop app's settings bridge (`window.lingerDesktop.settings`); absent
// in a browser and missing `preventSleep` in desktop builds that predate it.
export interface DesktopSettingsSnapshot {
  readonly preventSleep?: boolean;
}

export interface DesktopSettingsApi {
  get(): Promise<DesktopSettingsSnapshot>;
  set(patch: { preventSleep: boolean }): Promise<DesktopSettingsSnapshot>;
  onChange?(callback: (settings: DesktopSettingsSnapshot) => void): () => void;
}

const syncListenersByApi = new WeakMap<
  DesktopSettingsApi,
  Set<(value: boolean) => void>
>();

function desktopSettingsApi(): DesktopSettingsApi | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { settings?: DesktopSettingsApi } })
        .lingerDesktop?.settings;
}

function notifyLocalListeners(api: DesktopSettingsApi, value: boolean) {
  const listeners = syncListenersByApi.get(api);
  if (!listeners) return;
  for (const listener of listeners) listener(value);
}

/**
 * Mirrors the desktop tray's Prevent Sleep setting and keeps every mounted
 * switch (tray, AccountMenu popover, General preferences, Computer detail)
 * synced in both directions.
 */
export function useDesktopPreventSleep() {
  const [api] = useState(desktopSettingsApi);
  const [preventSleep, setPreventSleep] = useState<boolean>();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (typeof api?.get !== "function" || typeof api.set !== "function") return;
    let active = true;
    let receivedUpdate = false;
    const applyUpdate = (value: boolean) => {
      if (!active) return;
      receivedUpdate = true;
      setPreventSleep(value);
      setFailed(false);
    };

    let listeners = syncListenersByApi.get(api);
    if (!listeners) {
      listeners = new Set();
      syncListenersByApi.set(api, listeners);
    }
    listeners.add(applyUpdate);

    void api
      .get()
      .then((next) => {
        if (
          active &&
          !receivedUpdate &&
          typeof next?.preventSleep === "boolean"
        ) {
          setPreventSleep(next.preventSleep);
        }
      })
      .catch(() => undefined);

    const off =
      typeof api.onChange === "function"
        ? api.onChange((next) => {
            if (typeof next?.preventSleep === "boolean") {
              applyUpdate(next.preventSleep);
            }
          })
        : undefined;

    return () => {
      active = false;
      listeners.delete(applyUpdate);
      off?.();
    };
  }, [api]);

  const toggle = useCallback(
    (next: boolean) => {
      if (typeof api?.set !== "function") return;
      setFailed(false);
      setSaving(true);
      api
        .set({ preventSleep: next })
        .then((updated) => {
          const resolved =
            typeof updated?.preventSleep === "boolean"
              ? updated.preventSleep
              : next;
          notifyLocalListeners(api, resolved);
        })
        .catch(() => setFailed(true))
        .finally(() => setSaving(false));
    },
    [api],
  );

  const available =
    preventSleep !== undefined && typeof api?.set === "function";

  return {
    available,
    failed,
    preventSleep: preventSleep ?? false,
    saving,
    toggle,
  };
}
