import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// The iMessage part of the desktop shell API (`window.lingerDesktop.imessage`),
// present only in the macOS desktop app.
export interface DesktopIMessageStatus {
  readonly enabled: boolean;
  readonly handles: readonly string[];
  readonly runtime: "missing" | "installing" | "ready" | "failed";
  readonly runtimeError?:
    | "download_failed"
    | "checksum_mismatch"
    | "extract_failed"
    | "executable_missing";
  readonly fullDisk: "granted" | "denied" | "unknown" | "messagesNotSetUp";
  readonly messagesAutomation: "granted" | "denied" | "unknown";
  readonly iMessageSignedIn: "yes" | "no" | "unknown";
  readonly iMessageAccount?: string;
  readonly ready: boolean;
  // A one-time code the person texts from their phone; the handle it comes
  // from is added. Present until it is used or expires.
  readonly pairing?: { readonly code: string; readonly expiresAt: string };
  readonly bridge:
    | "stopped"
    | "starting"
    | "running"
    | "signed_out"
    | "no_another_me"
    | "error";
}

export interface DesktopIMessagePatch {
  readonly enabled?: boolean;
  readonly handles?: readonly string[];
}

export type DesktopIMessageSetResult =
  | { readonly ok: true; readonly status: DesktopIMessageStatus }
  | {
      readonly ok: false;
      readonly code: "invalid_handle" | "too_many_handles";
      readonly message: string;
    };

// Why the last change or action did not go through, worded by the page.
export type DesktopIMessageError =
  | "invalid_handle"
  | "too_many_handles"
  | "failed";

export type DesktopIMessageAction =
  | "request_automation"
  | "open_full_disk_settings"
  | "open_automation_settings"
  | "retry_install"
  | "start_pairing";

export interface DesktopIMessageApi {
  getStatus(): Promise<DesktopIMessageStatus>;
  onStatus(callback: (status: DesktopIMessageStatus) => void): () => void;
  set(patch: DesktopIMessagePatch): Promise<DesktopIMessageSetResult>;
  act(action: DesktopIMessageAction): Promise<DesktopIMessageStatus>;
}

function desktopIMessageApi(): DesktopIMessageApi | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: { imessage?: DesktopIMessageApi } })
        .lingerDesktop?.imessage;
}

/** True only inside the macOS Desktop shell where the local iMessage bridge exists. */
export function hasDesktopIMessageApi(): boolean {
  return desktopIMessageApi() !== undefined;
}

export interface DesktopIMessage {
  readonly status: DesktopIMessageStatus | undefined;
  readonly error: DesktopIMessageError | undefined;
  readonly pending: boolean;
  set(patch: DesktopIMessagePatch): Promise<boolean>;
  act(action: DesktopIMessageAction): Promise<void>;
  clearError(): void;
}

// iMessage on this Mac, or undefined in a browser and off macOS. The main
// process checks again on every status read, so the status refreshes on
// mount and whenever the window regains focus (after System Settings).
export function useDesktopIMessage(): DesktopIMessage | undefined {
  const [api] = useState(desktopIMessageApi);
  const [status, setStatus] = useState<DesktopIMessageStatus>();
  const [error, setError] = useState<DesktopIMessageError>();
  const [pending, setPending] = useState(false);
  const mountedRef = useRef(true);
  const pendingCountRef = useRef(0);
  const inFlightActions = useRef(
    new Map<DesktopIMessageAction, Promise<void>>(),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    const refresh = (): void => {
      void api
        .getStatus()
        .then((next) => {
          if (active) setStatus(next);
        })
        .catch(() => undefined);
    };
    refresh();
    const off = api.onStatus((next) => {
      if (active) setStatus(next);
    });
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      off();
      window.removeEventListener("focus", refresh);
    };
  }, [api]);

  const clearError = useCallback(() => {
    if (mountedRef.current) setError(undefined);
  }, []);

  const set = useCallback(
    async (patch: DesktopIMessagePatch): Promise<boolean> => {
      if (!api) return false;
      pendingCountRef.current += 1;
      if (mountedRef.current) {
        setPending(true);
        setError(undefined);
      }
      try {
        const result = await api.set(patch);
        if (!result.ok) {
          if (mountedRef.current) setError(result.code);
          return false;
        }
        if (mountedRef.current) setStatus(result.status);
        return true;
      } catch {
        if (mountedRef.current) setError("failed");
        return false;
      } finally {
        pendingCountRef.current -= 1;
        if (pendingCountRef.current === 0 && mountedRef.current) {
          setPending(false);
        }
      }
    },
    [api],
  );

  const act = useCallback(
    (action: DesktopIMessageAction): Promise<void> => {
      if (!api) return Promise.resolve();
      const existing = inFlightActions.current.get(action);
      if (existing) return existing;
      if (mountedRef.current) setError(undefined);
      const promise = api
        .act(action)
        .then((next) => {
          if (mountedRef.current) setStatus(next);
        })
        .catch(() => {
          if (mountedRef.current) setError("failed");
        })
        .finally(() => {
          inFlightActions.current.delete(action);
        });
      inFlightActions.current.set(action, promise);
      return promise;
    },
    [api],
  );

  return useMemo(
    () => (api ? { status, error, pending, set, act, clearError } : undefined),
    [api, status, error, pending, set, act, clearError],
  );
}
