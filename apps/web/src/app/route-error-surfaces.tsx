import {
  Component,
  useCallback,
  useEffect,
  useEffectEvent,
  useState,
  type ReactNode,
} from "react";
import { useLocation, useNavigate, useParams } from "react-router";

import { Button } from "@/components/ui/button";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";

import {
  autoReloadBudgetExhausted,
  clearAutoReloadRecord,
  type FullPageRouteErrorViewComponent,
  getCachedFullPageRouteErrorView,
  loadFullPageRouteErrorView,
  probeBackendReady,
  RECOVERY_BACKOFF_MS,
  recordAutoReload,
  useRouteErrorContent,
} from "./route-error-content";
import { routePagesMessages } from "./route-pages.messages";

export function FullPageRouteErrorSurface() {
  const { tenantId } = useParams();
  const location = useLocation();
  const resetKey = location.key ?? location.pathname;
  const [loadedView, setLoadedView] =
    useState<FullPageRouteErrorViewComponent | null>(() =>
      getCachedFullPageRouteErrorView(),
    );
  const [loadFailed, setLoadFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);

  const retryChunkLoad = useCallback(() => {
    setRetryNonce((count) => count + 1);
  }, []);

  useEffect(() => {
    if (loadedView) return;
    let cancelled = false;
    void loadFullPageRouteErrorView().then(
      (component) => {
        if (!cancelled) {
          setLoadFailed(false);
          setLoadedView(() => component);
        }
      },
      () => {
        if (!cancelled) {
          setLoadFailed(true);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [loadedView, resetKey, retryNonce]);

  if (loadFailed) {
    return <InlineFallbackErrorSurface onRetryChunk={retryChunkLoad} />;
  }

  if (!loadedView) {
    return <InlineLoadingShell />;
  }

  const LoadedView = loadedView;
  return (
    <ErrorSurfaceChunkBoundary
      fallback={<InlineFallbackErrorSurface onRetryChunk={retryChunkLoad} />}
      resetKey={resetKey}
    >
      <LoadedView key={resetKey} tenantId={tenantId} />
    </ErrorSurfaceChunkBoundary>
  );
}

export function PanelRouteErrorSurface() {
  return <PanelRouteErrorContent />;
}

function PanelRouteErrorContent() {
  const t = useT();
  const content = useRouteErrorContent(false);
  const navigate = useNavigate();

  return (
    <main
      aria-label={t(routePagesMessages.loadingError)}
      className="app-work-surface flex min-h-0 flex-1 items-center justify-center bg-app-surface px-6 py-12 text-center"
      role="alert"
    >
      <ErrorMessage
        actionLabel={t(
          content.restricted
            ? routePagesMessages.backToRooms
            : commonMessages.tryAgain,
        )}
        detail={content.detail}
        message={content.message}
        onRetry={() => {
          void (content.restricted ? navigate("/") : navigate(0));
        }}
        title={content.title}
      />
    </main>
  );
}

function InlineLoadingShell() {
  const t = useT();
  return (
    <main
      aria-label={t(routePagesMessages.loadingError)}
      className="flex h-dvh min-h-0 flex-1 items-center justify-center bg-app-canvas"
      data-route-error-surface="true"
    />
  );
}

function startFallbackRecovery({
  onReload,
  onRetryChunk,
  pathname,
}: {
  onReload: () => void;
  onRetryChunk: () => void;
  pathname: string;
}): () => void {
  let cancelled = false;
  let attemptIndex = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let activeController: AbortController | undefined;
  let wasHidden = document.visibilityState === "hidden";

  const clearPending = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (activeController) {
      activeController.abort();
      activeController = undefined;
    }
  };

  const scheduleNext = () => {
    if (cancelled) return;
    if (autoReloadBudgetExhausted(pathname)) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }
    if (document.visibilityState === "hidden") return;
    const delayMs =
      RECOVERY_BACKOFF_MS[
        Math.min(attemptIndex, RECOVERY_BACKOFF_MS.length - 1)
      ] ?? RECOVERY_BACKOFF_MS[RECOVERY_BACKOFF_MS.length - 1];
    timer = setTimeout(() => {
      timer = undefined;
      void runProbe();
    }, delayMs);
  };

  const runProbe = async () => {
    if (cancelled || autoReloadBudgetExhausted(pathname)) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }
    const controller = new AbortController();
    activeController = controller;
    try {
      const ready = await probeBackendReady(controller.signal);
      if (cancelled || controller.signal.aborted) return;
      if (ready) {
        recordAutoReload(pathname);
        onReload();
        return;
      }
    } catch {
      // Still unreachable; keep backing off.
    } finally {
      if (activeController === controller) {
        activeController = undefined;
      }
    }
    if (cancelled || controller.signal.aborted) return;
    attemptIndex += 1;
    scheduleNext();
  };

  const handleOnline = () => {
    onRetryChunk();
    clearPending();
    void runProbe();
  };

  const handleVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      wasHidden = true;
      clearPending();
      return;
    }
    if (!wasHidden) return;
    wasHidden = false;
    if (autoReloadBudgetExhausted(pathname)) return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      return;
    }
    onRetryChunk();
    clearPending();
    void runProbe();
  };

  window.addEventListener("online", handleOnline);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  scheduleNext();

  return () => {
    cancelled = true;
    clearPending();
    window.removeEventListener("online", handleOnline);
    document.removeEventListener("visibilitychange", handleVisibilityChange);
  };
}

function InlineFallbackErrorSurface({
  onRetryChunk,
}: {
  onRetryChunk: () => void;
}) {
  const t = useT();
  const content = useRouteErrorContent(true);
  const location = useLocation();
  const navigate = useNavigate();
  const reloadRoute = useEffectEvent(() => {
    void navigate(0);
  });
  const retryChunk = useEffectEvent(() => {
    onRetryChunk();
  });

  useEffect(() => {
    if (content.restricted || !content.transientUnavailable) return;
    return startFallbackRecovery({
      onReload: reloadRoute,
      onRetryChunk: retryChunk,
      pathname: location.pathname,
    });
  }, [content.restricted, content.transientUnavailable, location.pathname]);

  return (
    <main
      aria-label={t(routePagesMessages.loadingError)}
      className="flex h-dvh min-h-0 flex-1 items-center justify-center bg-app-canvas px-6 py-12 text-center text-app-ink"
      data-route-error-surface="true"
      role="alert"
    >
      <ErrorMessage
        actionLabel={t(
          content.restricted
            ? routePagesMessages.backToRooms
            : commonMessages.tryAgain,
        )}
        detail={content.detail}
        message={content.message}
        onRetry={() => {
          clearAutoReloadRecord();
          onRetryChunk();
          if (content.restricted) {
            void navigate("/");
            return;
          }
          void navigate(0);
        }}
        title={content.title}
      />
    </main>
  );
}

class ErrorSurfaceChunkBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; resetKey: string },
  { failed: boolean; prevResetKey: string }
> {
  constructor(props: {
    children: ReactNode;
    fallback: ReactNode;
    resetKey: string;
  }) {
    super(props);
    this.state = { failed: false, prevResetKey: props.resetKey };
  }

  static getDerivedStateFromError() {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    props: { resetKey: string },
    state: { failed: boolean; prevResetKey: string },
  ) {
    if (props.resetKey !== state.prevResetKey) {
      return { failed: false, prevResetKey: props.resetKey };
    }
    return null;
  }

  override render() {
    if (this.state.failed) return this.props.fallback;
    return this.props.children;
  }
}

function ErrorMessage({
  actionLabel,
  detail,
  message,
  onRetry,
  title,
}: {
  actionLabel: string;
  detail?: string;
  message: string;
  onRetry: () => void;
  title: string;
}) {
  return (
    <div className="max-w-md">
      <h1 className="text-lg">{title}</h1>
      <p className="mt-2 text-sm leading-6 text-app-muted" title={detail}>
        {message}
      </p>
      <Button className="mt-5" onClick={onRetry}>
        {actionLabel}
      </Button>
    </div>
  );
}
