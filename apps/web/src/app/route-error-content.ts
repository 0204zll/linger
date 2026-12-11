import type { ComponentType } from "react";
import { isRouteErrorResponse, useLocation, useRouteError } from "react-router";

import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";

import { routePagesMessages } from "./route-pages.messages";
import { withVitePreloadRecoverySuppressed } from "./vite-preload-recovery";

export const TRANSIENT_UNAVAILABLE_STATUSES = new Set([408, 502, 503, 504]);
export const TRANSIENT_UNAVAILABLE_ERROR_CODES = new Set([
  "AUTHENTICATION_TIMEOUT",
]);
export const RECOVERY_BACKOFF_MS = [5_000, 10_000, 15_000] as const;
export const RECOVERY_PROBE_TIMEOUT_MS = 5_000;

const AUTO_RELOAD_STORAGE_KEY = "linger:route-error-auto-reload";
const AUTO_RELOAD_WINDOW_MS = 60_000;
const AUTO_RELOAD_MAX_ATTEMPTS = 2;

interface AutoReloadRecord {
  at: number;
  count: number;
  path: string;
}

export type FullPageRouteErrorViewComponent = ComponentType<{
  tenantId?: string;
}>;

export const fullPageErrorViewImporter = {
  load: () => import("./full-page-route-error-view"),
};

let cachedFullPageErrorView: FullPageRouteErrorViewComponent | null = null;
let inFlightFullPageErrorViewLoad: Promise<FullPageRouteErrorViewComponent> | null =
  null;

export function getCachedFullPageRouteErrorView(): FullPageRouteErrorViewComponent | null {
  return cachedFullPageErrorView;
}

export function loadFullPageRouteErrorView(): Promise<FullPageRouteErrorViewComponent> {
  if (cachedFullPageErrorView) {
    return Promise.resolve(cachedFullPageErrorView);
  }
  if (!inFlightFullPageErrorViewLoad) {
    inFlightFullPageErrorViewLoad = withVitePreloadRecoverySuppressed(() =>
      fullPageErrorViewImporter.load(),
    )
      .then((module) => {
        cachedFullPageErrorView = module.FullPageRouteErrorView;
        return cachedFullPageErrorView;
      })
      .finally(() => {
        inFlightFullPageErrorViewLoad = null;
      });
  }
  return inFlightFullPageErrorViewLoad;
}

export async function probeBackendReady(signal: AbortSignal): Promise<boolean> {
  const timeout = new AbortController();
  const timerId = globalThis.setTimeout(() => {
    timeout.abort();
  }, RECOVERY_PROBE_TIMEOUT_MS);
  const probeSignal = AbortSignal.any([signal, timeout.signal]);
  try {
    const response = await fetch("/readyz", {
      method: "HEAD",
      cache: "no-store",
      signal: probeSignal,
    });
    if (response.body) {
      await response.body.cancel().catch(() => {});
    }
    if (response.ok) return true;
    if (response.status !== 404) return false;
    // Older servers without /readyz fall back to /v0/me; any non-5xx reply
    // (such as 200 or 401) confirms TeamHub is reachable again.
    const fallback = await fetch("/v0/me", {
      method: "GET",
      cache: "no-store",
      signal: probeSignal,
    });
    if (fallback.body) {
      await fallback.body.cancel().catch(() => {});
    }
    return fallback.status < 500 && fallback.status !== 408;
  } finally {
    globalThis.clearTimeout(timerId);
  }
}

export function preloadFullPageRouteErrorView(): void {
  void loadFullPageRouteErrorView().catch(() => {
    // Opportunistic warm-up: chunk fetch retries if the error surface mounts later.
  });
}

function readAutoReloadRecord(pathname: string): AutoReloadRecord | undefined {
  try {
    const raw = window.sessionStorage.getItem(AUTO_RELOAD_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<AutoReloadRecord>;
    if (
      parsed.path !== pathname ||
      typeof parsed.count !== "number" ||
      typeof parsed.at !== "number" ||
      Date.now() - parsed.at >= AUTO_RELOAD_WINDOW_MS
    ) {
      return undefined;
    }
    return { path: parsed.path, count: parsed.count, at: parsed.at };
  } catch {
    return undefined;
  }
}

export function autoReloadBudgetExhausted(pathname: string): boolean {
  const record = readAutoReloadRecord(pathname);
  return record !== undefined && record.count >= AUTO_RELOAD_MAX_ATTEMPTS;
}

export function recordAutoReload(pathname: string): void {
  try {
    const previous = readAutoReloadRecord(pathname);
    const next: AutoReloadRecord = {
      path: pathname,
      count: (previous?.count ?? 0) + 1,
      at: Date.now(),
    };
    window.sessionStorage.setItem(
      AUTO_RELOAD_STORAGE_KEY,
      JSON.stringify(next),
    );
  } catch {
    // Ignore storage failures in restricted browsing contexts.
  }
}

export function clearAutoReloadRecord(): void {
  try {
    window.sessionStorage.removeItem(AUTO_RELOAD_STORAGE_KEY);
  } catch {
    // Ignore storage failures in restricted browsing contexts.
  }
}

export function isTransientUnavailableError(error: unknown): boolean {
  if (error instanceof TeamHubTransportError) return true;
  if (error instanceof TeamHubError) {
    return (
      TRANSIENT_UNAVAILABLE_STATUSES.has(error.status) ||
      TRANSIENT_UNAVAILABLE_ERROR_CODES.has(error.code)
    );
  }
  if (isRouteErrorResponse(error)) {
    return TRANSIENT_UNAVAILABLE_STATUSES.has(error.status);
  }
  return false;
}

export function useRouteErrorContent(fullPage: boolean) {
  const t = useT();
  const error = useRouteError();
  const status =
    isRouteErrorResponse(error) || error instanceof TeamHubError
      ? error.status
      : undefined;
  const { pathname } = useLocation();
  const restricted = status === 403 || status === 404;
  if (restricted) {
    return {
      rawError: error,
      restricted: true,
      status,
      transientUnavailable: false,
      title: t(
        pathname.includes("/rooms/")
          ? routePagesMessages.roomRestrictedTitle
          : routePagesMessages.pageRestrictedTitle,
      ),
      message: t(routePagesMessages.restrictedBody),
    };
  }
  // The reader gets a generic body; the raw error stays available in diagnostics.
  const detail = isRouteErrorResponse(error)
    ? `${error.status} ${error.statusText}`.trim()
    : error instanceof Error
      ? error.message
      : undefined;

  return {
    rawError: error,
    restricted: false,
    status,
    transientUnavailable: isTransientUnavailableError(error),
    detail,
    message: t(routePagesMessages.loadFailedBody),
    title: t(
      fullPage
        ? routePagesMessages.teamHubUnavailableTitle
        : routePagesMessages.viewLoadFailedTitle,
    ),
  };
}
