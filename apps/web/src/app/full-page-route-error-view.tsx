import { Message01Icon, Settings01Icon } from "@hugeicons/core-free-icons";
import { useCallback, useEffect, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate, useParams } from "react-router";

import { BrandMark } from "@/components/ui/brand-mark";
import { Icon } from "@/components/ui/icon";
import { navigationMessages } from "@/features/rooms/room-navigation.messages";
import { settingsMessages } from "@/features/settings/settings.messages";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-client";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import { desktopDiagnostics, desktopLocalServerCheck } from "./desktop-shell";
import {
  autoReloadBudgetExhausted,
  clearAutoReloadRecord,
  probeBackendReady,
  RECOVERY_BACKOFF_MS,
  recordAutoReload,
  TRANSIENT_UNAVAILABLE_STATUSES,
  useRouteErrorContent,
} from "./route-error-content";
import { routePagesMessages } from "./route-pages.messages";
import {
  UnreachableSurface,
  type UnreachableVisualState,
} from "./unreachable-surface";
import { unreachableSurfaceMessages } from "./unreachable-surface.messages";

const PERSISTENT_FAILURE_THRESHOLD = 3;
const RECOVERED_REDIRECT_DELAY_MS = 650;
const TOAST_DURATION_MS = 2_200;

function isLoopbackHost(): boolean {
  if (typeof window === "undefined") return false;
  const host = window.location.hostname;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

function currentEndpoint(): string {
  if (
    typeof window !== "undefined" &&
    window.location.origin &&
    window.location.origin !== "null"
  ) {
    return window.location.origin;
  }
  return "http://127.0.0.1:3000";
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function resolveBaseUnreachableState(
  isLocalServer: boolean,
  status?: number,
): "local" | "unreachable" {
  if (
    isLocalServer &&
    status !== undefined &&
    TRANSIENT_UNAVAILABLE_STATUSES.has(status)
  ) {
    return "local";
  }
  return "unreachable";
}

function resolveInitialVisualState(
  transientUnavailable: boolean,
  baseState: "local" | "unreachable",
  pathname: string,
): UnreachableVisualState {
  if (!transientUnavailable) return "unreachable";
  if (isBrowserOffline()) return "offline";
  if (autoReloadBudgetExhausted(pathname)) return "persistent";
  return baseState;
}

function resolveErrorCode(
  visualState: UnreachableVisualState,
  error: unknown,
  status?: number,
): string {
  if (visualState === "recovered") return "OK_200";
  if (visualState === "offline") return "ERR_INTERNET_DISCONNECTED";
  if (visualState === "reconnecting") return "RECONNECTING";
  if (error instanceof TeamHubError && error.code) return error.code;
  if (error instanceof TeamHubTransportError) return "ERR_CONNECTION_REFUSED";
  if (visualState === "local") {
    return status !== undefined ? `HTTP_${status}` : "LOCAL_SERVICE_STARTING";
  }
  if (status !== undefined) return `HTTP_${status}`;
  return "ERR_UNEXPECTED";
}

export function FullPageRouteErrorView({ tenantId }: { tenantId?: string }) {
  const t = useT();
  const navigate = useNavigate();
  const location = useLocation();
  const { roomId } = useParams();
  const content = useRouteErrorContent(true);
  const [desktopDiag] = useState(desktopDiagnostics);
  const [localServerCheck] = useState(desktopLocalServerCheck);
  const [isLocalServer, setIsLocalServer] = useState(() => isLoopbackHost());
  const baseState = resolveBaseUnreachableState(isLocalServer, content.status);

  const budgetExhaustedOnMount =
    content.transientUnavailable &&
    autoReloadBudgetExhausted(location.pathname);

  const [visualState, setVisualState] = useState<UnreachableVisualState>(() =>
    resolveInitialVisualState(
      content.transientUnavailable,
      resolveBaseUnreachableState(isLoopbackHost(), content.status),
      location.pathname,
    ),
  );
  const [countdownSeconds, setCountdownSeconds] = useState<number>(
    Math.round(RECOVERY_BACKOFF_MS[0] / 1000),
  );
  const [countdownCycle, setCountdownCycle] = useState(0);
  const [paused, setPaused] = useState(false);
  const [attempts, setAttempts] = useState<number>(() =>
    budgetExhaustedOnMount ? PERSISTENT_FAILURE_THRESHOLD : 0,
  );
  const [latencyMs, setLatencyMs] = useState<number | undefined>(undefined);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [shakeNonce, setShakeNonce] = useState(0);
  const [toastMessage, setToastMessage] = useState<string | undefined>(
    undefined,
  );

  const navigateRef = useRef(navigate);
  const tRef = useRef(t);
  const attemptsRef = useRef(attempts);
  const countdownRef = useRef(countdownSeconds);
  const visualStateRef = useRef(visualState);
  const pausedRef = useRef(paused);
  const diagnosticsOpenRef = useRef(diagnosticsOpen);
  const wasHiddenRef = useRef(
    typeof document !== "undefined" && document.visibilityState === "hidden",
  );
  const mountedRef = useRef(true);
  const inFlightControllerRef = useRef<AbortController | null>(null);
  const redirectTimerRef = useRef<number | undefined>(undefined);
  const toastTimerRef = useRef<number | undefined>(undefined);

  const updateCountdown = useCallback((seconds: number) => {
    countdownRef.current = seconds;
    setCountdownSeconds(seconds);
  }, []);

  useEffect(() => {
    navigateRef.current = navigate;
  }, [navigate]);

  useEffect(() => {
    tRef.current = t;
  }, [t]);

  useEffect(() => {
    visualStateRef.current = visualState;
  }, [visualState]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    diagnosticsOpenRef.current = diagnosticsOpen;
  }, [diagnosticsOpen]);

  // Desktop shells can connect to either their built-in local server or a
  // remote TeamHub host; ask the desktop preload rather than assuming every
  // Electron window is local.
  useEffect(() => {
    if (!localServerCheck) return;
    let active = true;
    void localServerCheck()
      .catch(() => isLoopbackHost())
      .then((owned) => {
        if (!active) return;
        setIsLocalServer(owned);
        const nextBase = resolveBaseUnreachableState(owned, content.status);
        setVisualState((current) => {
          if (
            content.transientUnavailable &&
            (current === "local" || current === "unreachable")
          ) {
            return nextBase;
          }
          return current;
        });
      });
    return () => {
      active = false;
    };
  }, [content.status, content.transientUnavailable, localServerCheck]);

  const showToast = useCallback((message: string) => {
    setToastMessage(message);
    if (toastTimerRef.current !== undefined) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      toastTimerRef.current = undefined;
      if (mountedRef.current) {
        setToastMessage(undefined);
      }
    }, TOAST_DURATION_MS);
  }, []);

  const clearRedirectTimer = useCallback(() => {
    if (redirectTimerRef.current !== undefined) {
      window.clearTimeout(redirectTimerRef.current);
      redirectTimerRef.current = undefined;
    }
  }, []);

  const runProbe = useCallback(
    async (trigger: "auto" | "manual") => {
      if (!mountedRef.current) return;
      if (inFlightControllerRef.current) return;

      clearRedirectTimer();
      setVisualState("reconnecting");

      const controller = new AbortController();
      inFlightControllerRef.current = controller;
      const startedAt =
        typeof performance !== "undefined" ? performance.now() : Date.now();

      try {
        const ready = await probeBackendReady(controller.signal);
        if (!mountedRef.current || controller.signal.aborted) return;

        if (ready) {
          const finishedAt =
            typeof performance !== "undefined" ? performance.now() : Date.now();
          const measured = Math.max(1, Math.round(finishedAt - startedAt));
          if (trigger === "manual") {
            clearAutoReloadRecord();
          } else {
            recordAutoReload(location.pathname);
          }
          attemptsRef.current = 0;
          setAttempts(0);
          setLatencyMs(measured);
          setVisualState("recovered");
          showToast(tRef.current(unreachableSurfaceMessages.reconnectedToast));
          redirectTimerRef.current = window.setTimeout(() => {
            redirectTimerRef.current = undefined;
            if (mountedRef.current) {
              void navigateRef.current(0);
            }
          }, RECOVERED_REDIRECT_DELAY_MS);
          return;
        }
      } catch {
        if (!mountedRef.current || controller.signal.aborted) return;
      } finally {
        if (inFlightControllerRef.current === controller) {
          inFlightControllerRef.current = null;
        }
      }

      const nextAttempts = attemptsRef.current + 1;
      attemptsRef.current = nextAttempts;
      setAttempts(nextAttempts);

      if (trigger === "manual") {
        setShakeNonce((current) => current + 1);
        showToast(tRef.current(unreachableSurfaceMessages.retryFailedToast));
      }

      if (isBrowserOffline()) {
        setVisualState("offline");
        return;
      }

      if (nextAttempts >= PERSISTENT_FAILURE_THRESHOLD) {
        setVisualState("persistent");
        return;
      }

      const nextDelayMs =
        RECOVERY_BACKOFF_MS[
          Math.min(nextAttempts, RECOVERY_BACKOFF_MS.length - 1)
        ] ?? 15_000;
      updateCountdown(Math.round(nextDelayMs / 1000));
      setCountdownCycle((cycle) => cycle + 1);
      setVisualState(baseState);
    },
    [
      baseState,
      clearRedirectTimer,
      location.pathname,
      showToast,
      updateCountdown,
    ],
  );

  // Clean up timers, listeners, and in-flight probes on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearRedirectTimer();
      if (toastTimerRef.current !== undefined) {
        window.clearTimeout(toastTimerRef.current);
        toastTimerRef.current = undefined;
      }
      inFlightControllerRef.current?.abort();
      inFlightControllerRef.current = null;
    };
  }, [clearRedirectTimer]);

  // Auto-probe immediately when a hidden window or background tab becomes
  // visible again so a preloaded or backgrounded error surface recovers right away.
  useEffect(() => {
    if (!content.transientUnavailable) return;

    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        wasHiddenRef.current = true;
        return;
      }
      if (!wasHiddenRef.current) return;
      wasHiddenRef.current = false;

      if (
        !mountedRef.current ||
        pausedRef.current ||
        diagnosticsOpenRef.current ||
        inFlightControllerRef.current ||
        isBrowserOffline() ||
        autoReloadBudgetExhausted(location.pathname)
      ) {
        return;
      }
      const state = visualStateRef.current;
      if (state !== "unreachable" && state !== "local" && state !== "offline") {
        return;
      }
      void runProbe("auto");
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [content.transientUnavailable, location.pathname, runProbe]);

  // Countdown tick for auto-recovery in `unreachable` and `local` states.
  useEffect(() => {
    if (
      !content.transientUnavailable ||
      paused ||
      diagnosticsOpen ||
      autoReloadBudgetExhausted(location.pathname) ||
      (visualState !== "unreachable" && visualState !== "local")
    ) {
      return;
    }

    if (countdownRef.current <= 0 && document.visibilityState === "hidden") {
      wasHiddenRef.current = true;
      return;
    }

    const intervalId = window.setInterval(() => {
      const next = countdownRef.current - 1;
      if (next > 0) {
        updateCountdown(next);
        return;
      }
      window.clearInterval(intervalId);
      updateCountdown(0);
      if (document.visibilityState === "hidden") {
        wasHiddenRef.current = true;
      } else {
        void runProbe("auto");
      }
    }, 1_000);

    return () => {
      window.clearInterval(intervalId);
    };
  }, [
    content.transientUnavailable,
    countdownCycle,
    diagnosticsOpen,
    location.pathname,
    paused,
    runProbe,
    updateCountdown,
    visualState,
  ]);

  // React to browser online/offline transitions while on the unreachable surface.
  useEffect(() => {
    if (!content.transientUnavailable) return;

    const handleOffline = () => {
      clearRedirectTimer();
      inFlightControllerRef.current?.abort();
      inFlightControllerRef.current = null;
      setVisualState("offline");
    };

    const handleOnline = () => {
      if (visualStateRef.current !== "offline") return;
      if (autoReloadBudgetExhausted(location.pathname)) {
        setVisualState("persistent");
        return;
      }
      if (document.visibilityState === "hidden") {
        wasHiddenRef.current = true;
        return;
      }
      void runProbe("auto");
    };

    window.addEventListener("offline", handleOffline);
    window.addEventListener("online", handleOnline);
    return () => {
      window.removeEventListener("offline", handleOffline);
      window.removeEventListener("online", handleOnline);
    };
  }, [
    clearRedirectTimer,
    content.transientUnavailable,
    location.pathname,
    runProbe,
  ]);

  const roomsPath = tenantId
    ? roomId
      ? `/t/${tenantId}/rooms/${roomId}/chat`
      : `/t/${tenantId}/rooms`
    : undefined;
  const settingsPath = tenantId ? `/t/${tenantId}/settings` : undefined;
  const canNavigateToApp = content.restricted || visualState === "recovered";

  const endpoint = currentEndpoint();
  const errorCode = resolveErrorCode(
    visualState,
    content.rawError,
    content.status,
  );

  const handleManualRetry = useCallback(() => {
    clearRedirectTimer();
    if (content.restricted) {
      void navigateRef.current("/");
      return;
    }
    if (!content.transientUnavailable) {
      clearAutoReloadRecord();
      void navigateRef.current(0);
      return;
    }
    void runProbe("manual");
  }, [
    clearRedirectTimer,
    content.restricted,
    content.transientUnavailable,
    runProbe,
  ]);

  const handleOpenApp = useCallback(() => {
    clearRedirectTimer();
    clearAutoReloadRecord();
    void navigateRef.current(0);
  }, [clearRedirectTimer]);

  const handleCopyDiagnostics = useCallback(() => {
    const parts = [
      "Linger Diagnostics",
      `state=${visualStateRef.current}`,
      `endpoint=${endpoint}`,
      `code=${errorCode}`,
    ];
    if (content.detail && content.detail !== errorCode) {
      parts.push(`detail=${content.detail}`);
    }
    void writeClipboardText(parts.join(" | "))
      .then(() => {
        if (mountedRef.current) {
          showToast(
            tRef.current(unreachableSurfaceMessages.diagnosticsCopiedToast),
          );
          setDiagnosticsOpen(false);
        }
      })
      .catch(() => {
        if (mountedRef.current) {
          showToast(
            tRef.current(unreachableSurfaceMessages.diagnosticsCopyFailedToast),
          );
        }
      });
  }, [content.detail, endpoint, errorCode, showToast]);

  const handleOpenSettings = useCallback(() => {
    if (canNavigateToApp && settingsPath) {
      void navigateRef.current(settingsPath);
      return;
    }
    setDiagnosticsOpen(true);
  }, [canNavigateToApp, settingsPath]);

  const railSettingsTitle = t(settingsMessages.title);

  return (
    <div className="app-shell flex h-dvh min-h-0 overflow-hidden bg-app-canvas text-app-ink">
      <aside
        aria-label={t(navigationMessages.sidebar)}
        className="app-navigation hidden shrink-0 bg-app-sidebar md:flex"
      >
        <nav
          aria-label={t(navigationMessages.primary)}
          className="app-primary-navigation flex w-(--app-rail-width) flex-col items-center bg-app-rail py-3.5"
        >
          <BrandMark className="size-9 rounded-[9px] shadow-[0_1px_2px_rgba(26,25,23,0.14)]" />
          <div className="mt-3.5 flex w-full flex-1 flex-col items-center gap-2">
            <ErrorRailControl
              active={visualState === "recovered"}
              disabled={!canNavigateToApp}
              icon={<Icon icon={Message01Icon} size={18} />}
              label={t(routePagesMessages.rooms)}
              onClick={
                visualState === "recovered" && !roomsPath
                  ? handleOpenApp
                  : undefined
              }
              to={canNavigateToApp ? roomsPath : undefined}
            />
            <div className="mt-auto">
              <ErrorRailControl
                icon={<Icon icon={Settings01Icon} size={18} />}
                label={railSettingsTitle}
                onClick={
                  canNavigateToApp && settingsPath
                    ? undefined
                    : handleOpenSettings
                }
                to={canNavigateToApp ? settingsPath : undefined}
              />
            </div>
          </div>
        </nav>
      </aside>
      <div className="app-work-surface flex min-w-0 flex-1 flex-col">
        <header className="flex h-(--app-header-height) shrink-0 items-center justify-between border-b border-border/60 bg-app-sidebar px-4 md:hidden">
          <div className="flex items-center">
            <BrandMark className="size-8 rounded-[8px]" />
            <span className="ml-3 text-sm font-medium">Linger</span>
          </div>
          <button
            aria-label={railSettingsTitle}
            className="flex size-8 items-center justify-center rounded-full text-muted-foreground transition-colors duration-150 hover:bg-sidebar-muted hover:text-foreground"
            onClick={handleOpenSettings}
            title={railSettingsTitle}
            type="button"
          >
            <Icon icon={Settings01Icon} size={18} />
          </button>
        </header>
        <UnreachableSurface
          attempts={attempts}
          autoRetryEnabled={
            content.transientUnavailable && !budgetExhaustedOnMount
          }
          countdownSeconds={countdownSeconds}
          descriptionOverride={
            content.restricted || !content.transientUnavailable
              ? content.message
              : undefined
          }
          diagnosticsOpen={diagnosticsOpen}
          endpoint={endpoint}
          errorCode={errorCode}
          errorDetail={content.detail}
          latencyMs={latencyMs}
          onCloseDiagnostics={() => setDiagnosticsOpen(false)}
          onCopyDiagnostics={handleCopyDiagnostics}
          onOpenApp={handleOpenApp}
          onOpenDiagnostics={() => setDiagnosticsOpen(true)}
          onOpenSettings={
            canNavigateToApp && settingsPath
              ? () => {
                  void navigateRef.current(settingsPath);
                }
              : undefined
          }
          onRetry={handleManualRetry}
          onSaveDesktopDiagnostics={
            desktopDiag ? () => desktopDiag.save() : undefined
          }
          onTogglePause={() => setPaused((current) => !current)}
          paused={paused}
          primaryActionLabelOverride={
            content.restricted ? t(routePagesMessages.backToRooms) : undefined
          }
          restricted={content.restricted}
          shakeNonce={shakeNonce}
          titleOverride={
            content.restricted || !content.transientUnavailable
              ? content.title
              : undefined
          }
          toastMessage={toastMessage}
          visualState={visualState}
        />
      </div>
    </div>
  );
}

function ErrorRailControl({
  active = false,
  disabled = false,
  icon,
  label,
  onClick,
  to,
}: {
  active?: boolean;
  disabled?: boolean;
  icon: React.ReactNode;
  label: string;
  onClick?: () => void;
  to?: string;
}) {
  if (disabled || (!to && !onClick)) {
    return (
      <button
        aria-label={label}
        className="flex size-8 cursor-default items-center justify-center rounded-full text-muted-foreground/40"
        disabled
        title={label}
        type="button"
      >
        {icon}
      </button>
    );
  }

  if (to) {
    return (
      <NavLink
        aria-label={label}
        className={({ isActive }) =>
          cn(
            "flex size-8 items-center justify-center rounded-full transition-colors duration-150",
            isActive || active
              ? "bg-sidebar-muted text-foreground"
              : "text-muted-foreground hover:bg-sidebar-muted hover:text-foreground",
          )
        }
        title={label}
        to={to}
      >
        {icon}
      </NavLink>
    );
  }

  return (
    <button
      aria-label={label}
      className={cn(
        "flex size-8 cursor-pointer items-center justify-center rounded-full transition-colors duration-150",
        active
          ? "bg-sidebar-muted text-foreground"
          : "text-muted-foreground hover:bg-sidebar-muted hover:text-foreground",
      )}
      onClick={onClick}
      title={label}
      type="button"
    >
      {icon}
    </button>
  );
}
