import { useEffect, useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { settingsMessages } from "@/features/settings/settings.messages";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { routePagesMessages } from "./route-pages.messages";
import { unreachableSurfaceMessages } from "./unreachable-surface.messages";

export type UnreachableVisualState =
  | "unreachable"
  | "reconnecting"
  | "local"
  | "offline"
  | "persistent"
  | "recovered";

export interface UnreachableSurfaceProps {
  attempts: number;
  autoRetryEnabled: boolean;
  countdownSeconds: number;
  descriptionOverride?: string;
  diagnosticsOpen: boolean;
  endpoint: string;
  errorCode: string;
  errorDetail?: string;
  latencyMs?: number;
  onCloseDiagnostics: () => void;
  onCopyDiagnostics: () => void;
  onOpenApp: () => void;
  onOpenDiagnostics: () => void;
  onOpenSettings?: () => void;
  onRetry: () => void;
  onSaveDesktopDiagnostics?: () => Promise<void>;
  onTogglePause: () => void;
  paused: boolean;
  primaryActionLabelOverride?: string;
  restricted?: boolean;
  shakeNonce: number;
  titleOverride?: string;
  toastMessage?: string;
  visualState: UnreachableVisualState;
}

const META_LINK_CLASS =
  "cursor-pointer rounded-sm border-0 bg-transparent px-1 py-0.5 text-xs font-medium text-muted-foreground/90 transition-[color,background-color] duration-150 hover:bg-muted/85 hover:text-app-ink motion-reduce:transition-none";

function isEditableOrInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    tag === "BUTTON" ||
    tag === "A"
  );
}

function isTextEntryTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

export function UnreachableSurface({
  attempts,
  autoRetryEnabled,
  countdownSeconds,
  descriptionOverride,
  diagnosticsOpen,
  endpoint,
  errorCode,
  errorDetail,
  latencyMs,
  onCloseDiagnostics,
  onCopyDiagnostics,
  onOpenApp,
  onOpenDiagnostics,
  onOpenSettings,
  onRetry,
  onSaveDesktopDiagnostics,
  onTogglePause,
  paused,
  primaryActionLabelOverride,
  restricted = false,
  shakeNonce,
  titleOverride,
  toastMessage,
  visualState,
}: UnreachableSurfaceProps) {
  const t = useT();
  const gradientId = useId();
  const [shaking, setShaking] = useState(false);
  const [savingDiagnostics, setSavingDiagnostics] = useState(false);
  const [saveDiagnosticsFailed, setSaveDiagnosticsFailed] = useState(false);

  useEffect(() => {
    if (shakeNonce === 0) return;
    setShaking(true);
    const timer = window.setTimeout(() => {
      setShaking(false);
    }, 300);
    return () => {
      window.clearTimeout(timer);
    };
  }, [shakeNonce]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        diagnosticsOpen
      ) {
        return;
      }
      if (event.key === "Enter") {
        if (isEditableOrInteractiveTarget(event.target)) return;
        if (visualState === "reconnecting") return;
        event.preventDefault();
        if (visualState === "recovered") {
          onOpenApp();
        } else {
          onRetry();
        }
        return;
      }
      if (!restricted && (event.key === "r" || event.key === "R")) {
        if (isTextEntryTarget(event.target)) return;
        if (visualState === "reconnecting" || visualState === "recovered") {
          return;
        }
        event.preventDefault();
        onRetry();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [diagnosticsOpen, onOpenApp, onRetry, restricted, visualState]);

  const title = titleOverride ?? resolveStateTitle(visualState, t);
  const description =
    descriptionOverride ?? resolveStateDescription(visualState, t);
  const effectiveAttempts = Math.max(3, attempts);
  const measuredLatency = latencyMs ?? 12;

  const handleSaveDesktopDiagnostics = () => {
    if (!onSaveDesktopDiagnostics || savingDiagnostics) return;
    setSaveDiagnosticsFailed(false);
    setSavingDiagnostics(true);
    void onSaveDesktopDiagnostics()
      .catch(() => {
        setSaveDiagnosticsFailed(true);
      })
      .finally(() => {
        setSavingDiagnostics(false);
      });
  };

  return (
    <>
      <main
        aria-label={t(routePagesMessages.loadingError)}
        className="unreachable-stage relative flex min-h-0 min-w-0 flex-1 flex-col items-center justify-center overflow-hidden bg-app-canvas px-6 pt-6 pb-[10vh] md:border-l md:border-app-border"
        data-route-error-surface={
          visualState !== "recovered" ? "true" : undefined
        }
        data-state={visualState}
        role={visualState === "recovered" ? "status" : "alert"}
      >
        <div
          aria-hidden="true"
          className="unreachable-halo pointer-events-none absolute top-[44%] left-1/2 h-[min(640px,90vw)] w-[min(640px,90vw)] -translate-x-1/2 -translate-y-1/2 rounded-full"
        />

        <div
          aria-live="polite"
          className={cn(
            "pointer-events-none absolute top-5 left-1/2 z-30 -translate-x-1/2 whitespace-nowrap rounded-xl bg-app-surface px-4 py-2.5 text-sm text-app-ink shadow-lg transition-[opacity,transform] duration-150 motion-reduce:transition-none",
            toastMessage
              ? "translate-y-0 scale-100 opacity-100"
              : "-translate-y-1.5 scale-[0.96] opacity-0",
          )}
          role="status"
        >
          {toastMessage ?? ""}
        </div>

        <section
          className={cn(
            "relative z-[2] flex w-[min(440px,100%)] flex-col items-center text-center",
            shaking && "unreachable-shake",
          )}
        >
          <div
            aria-hidden="true"
            className="relative mb-4 grid size-[120px] place-items-center"
          >
            <svg
              className="size-[118px] overflow-visible"
              fill="none"
              viewBox="0 0 120 120"
            >
              <defs>
                <linearGradient
                  gradientUnits="userSpaceOnUse"
                  id={gradientId}
                  x1="20"
                  x2="104"
                  y1="16"
                  y2="104"
                >
                  <stop
                    offset="0%"
                    stopColor="var(--app-sculpt-stroke-start)"
                  />
                  <stop offset="52%" stopColor="var(--app-sculpt-stroke-mid)" />
                  <stop
                    offset="100%"
                    stopColor="var(--app-sculpt-stroke-end)"
                  />
                </linearGradient>
              </defs>
              <path
                className="unreachable-sculpt-body"
                d="M22 26 C22 20 26.8 15.5 32.5 15.5 C38.2 15.5 42.5 20 42.5 26 L42.5 30 C42.5 58.5 64 79.5 92.5 79.5 L94.5 79.5 C99.8 79.5 104 83.7 104 89 C104 94.3 99.8 98.5 94.5 98.5 L34 98.5 C27.4 98.5 22 93.1 22 86.5 Z"
                stroke={`url(#${gradientId})`}
              />
              <path
                className="unreachable-sculpt-trace"
                d="M42.5 30 C42.5 58.5 64 79.5 92.5 79.5 L94.5 79.5"
              />
              <circle
                className="unreachable-sculpt-orb"
                cx="78"
                cy="46"
                r="16.5"
              />
              <line
                className="unreachable-sculpt-slash"
                x1="63"
                x2="93"
                y1="61"
                y2="31"
              />
            </svg>
          </div>

          <h1 className="m-0 mb-2 text-2xl leading-[1.35] font-semibold tracking-[-0.6px] text-balance text-app-ink">
            {title}
          </h1>
          <p
            className="m-0 mb-7 max-w-[min(420px,100%)] text-sm leading-[1.6] font-normal text-balance text-app-muted"
            title={errorDetail}
          >
            {description}
          </p>

          <div className="flex flex-wrap items-center justify-center gap-2.5">
            {visualState === "reconnecting" ? (
              <Button
                className="h-10 min-w-[152px] rounded-xl px-[22px] tracking-[0.01em] disabled:opacity-90"
                loading
                size="large"
                tone="primary"
              >
                <span>{t(unreachableSurfaceMessages.connectingAction)}</span>
              </Button>
            ) : visualState === "recovered" ? (
              <Button
                className="h-10 min-w-[152px] rounded-xl px-[22px] tracking-[0.01em]"
                onClick={onOpenApp}
                size="large"
                tone="primary"
              >
                <span>{t(unreachableSurfaceMessages.openLingerAction)}</span>
                <span
                  aria-hidden="true"
                  className="inline-flex size-[18px] items-center justify-center rounded-[5px] border border-primary-foreground/25 font-sans text-[10px] leading-none text-primary-foreground/80"
                >
                  ↵
                </span>
              </Button>
            ) : (
              <>
                <Button
                  className="h-10 min-w-[152px] rounded-xl px-[22px] tracking-[0.01em]"
                  onClick={onRetry}
                  size="large"
                  tone="primary"
                >
                  <span>
                    {primaryActionLabelOverride ??
                      t(unreachableSurfaceMessages.retryAction)}
                  </span>
                  <span
                    aria-hidden="true"
                    className="inline-flex size-[18px] items-center justify-center rounded-[5px] border border-primary-foreground/25 font-sans text-[10px] leading-none text-primary-foreground/80"
                  >
                    ↵
                  </span>
                </Button>
                {!restricted && visualState === "persistent" ? (
                  <Button
                    className="h-10 rounded-xl px-[18px]"
                    onClick={onOpenDiagnostics}
                    size="large"
                    tone="surface"
                  >
                    {t(unreachableSurfaceMessages.viewDiagnosticsAction)}
                  </Button>
                ) : null}
              </>
            )}
          </div>

          {!restricted ? (
            <div className="mt-[18px] flex min-h-5 flex-wrap items-center justify-center gap-2 text-xs text-muted-foreground/85 tabular-nums">
              {renderMetaLine({
                autoRetryEnabled,
                countdownSeconds,
                effectiveAttempts,
                measuredLatency,
                onCopyDiagnostics,
                onOpenDiagnostics,
                onTogglePause,
                paused,
                t,
                visualState,
              })}
            </div>
          ) : null}
        </section>
      </main>

      {diagnosticsOpen ? (
        <ModalDialog
          closeOnBackdrop
          description={t(unreachableSurfaceMessages.diagnosticsDescription)}
          footer={
            <>
              {onSaveDesktopDiagnostics ? (
                <Button
                  loading={savingDiagnostics}
                  onClick={handleSaveDesktopDiagnostics}
                  tone="surface"
                >
                  <span>{t(settingsMessages.saveDiagnostics)}</span>
                </Button>
              ) : onOpenSettings ? (
                <Button
                  onClick={() => {
                    onCloseDiagnostics();
                    onOpenSettings();
                  }}
                  tone="surface"
                >
                  {t(unreachableSurfaceMessages.openSettingsAction)}
                </Button>
              ) : null}
              <Button onClick={onCopyDiagnostics} tone="primary">
                {t(unreachableSurfaceMessages.copyDiagnosticsAction)}
              </Button>
            </>
          }
          onClose={onCloseDiagnostics}
          size="sm"
          title={t(unreachableSurfaceMessages.diagnosticsTitle)}
        >
          <div className="px-5 pt-1 pb-2">
            <div className="overflow-hidden rounded-[10px] bg-app-canvas shadow-outline">
              <div className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-[13px]">
                <span className="shrink-0 text-app-muted">
                  {t(unreachableSurfaceMessages.diagnosticsEndpointLabel)}
                </span>
                <code className="max-w-full truncate rounded-sm bg-app-surface px-1.5 py-0.5 font-(family-name:--app-font-mono) text-xs text-app-ink shadow-outline">
                  {endpoint}
                </code>
              </div>
              <div className="flex items-center justify-between gap-3 border-t border-app-border px-3.5 py-2.5 text-[13px]">
                <span className="shrink-0 text-app-muted">
                  {t(unreachableSurfaceMessages.diagnosticsStatusLabel)}
                </span>
                <span className="min-w-0 text-right [overflow-wrap:anywhere] text-app-ink">
                  {resolveDiagnosticsStatus(
                    visualState,
                    effectiveAttempts,
                    measuredLatency,
                    t,
                  )}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3 border-t border-app-border px-3.5 py-2.5 text-[13px]">
                <span className="shrink-0 text-app-muted">
                  {t(unreachableSurfaceMessages.diagnosticsErrorCodeLabel)}
                </span>
                <code className="max-w-full truncate rounded-sm bg-app-surface px-1.5 py-0.5 font-(family-name:--app-font-mono) text-xs text-app-ink shadow-outline">
                  {errorCode}
                </code>
              </div>
              {errorDetail && errorDetail !== errorCode ? (
                <div className="flex items-center justify-between gap-3 border-t border-app-border px-3.5 py-2.5 text-[13px]">
                  <span className="shrink-0 text-app-muted">
                    {t(unreachableSurfaceMessages.diagnosticsDetailLabel)}
                  </span>
                  <span className="min-w-0 text-right [overflow-wrap:anywhere] text-app-ink">
                    {errorDetail}
                  </span>
                </div>
              ) : null}
            </div>
            {saveDiagnosticsFailed ? (
              <p className="mt-2 text-xs text-app-danger" role="alert">
                {t(settingsMessages.saveDiagnosticsFailed)}
              </p>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}
    </>
  );
}

function renderMetaLine({
  autoRetryEnabled,
  countdownSeconds,
  effectiveAttempts,
  measuredLatency,
  onCopyDiagnostics,
  onOpenDiagnostics,
  onTogglePause,
  paused,
  t,
  visualState,
}: {
  autoRetryEnabled: boolean;
  countdownSeconds: number;
  effectiveAttempts: number;
  measuredLatency: number;
  onCopyDiagnostics: () => void;
  onOpenDiagnostics: () => void;
  onTogglePause: () => void;
  paused: boolean;
  t: ReturnType<typeof useT>;
  visualState: UnreachableVisualState;
}) {
  if (visualState === "recovered") {
    return (
      <>
        <i
          aria-hidden="true"
          className="inline-block size-1.5 rounded-full bg-app-success"
        />
        <span>
          {t(unreachableSurfaceMessages.recoveredMeta, { ms: measuredLatency })}
        </span>
      </>
    );
  }

  if (visualState === "reconnecting") {
    return (
      <button
        className={META_LINK_CLASS}
        onClick={onOpenDiagnostics}
        type="button"
      >
        {t(unreachableSurfaceMessages.detailsAction)}
      </button>
    );
  }

  if (visualState === "offline") {
    return (
      <>
        <span>{t(unreachableSurfaceMessages.offlineAutoRetry)}</span>
        <span aria-hidden="true" className="opacity-40 select-none">
          ·
        </span>
        <button
          className={META_LINK_CLASS}
          onClick={onOpenDiagnostics}
          type="button"
        >
          {t(unreachableSurfaceMessages.detailsAction)}
        </button>
      </>
    );
  }

  if (visualState === "persistent") {
    return (
      <>
        <span>
          {t(unreachableSurfaceMessages.triedCount, {
            count: effectiveAttempts,
          })}
        </span>
        <span aria-hidden="true" className="opacity-40 select-none">
          ·
        </span>
        <button
          className={META_LINK_CLASS}
          onClick={onCopyDiagnostics}
          type="button"
        >
          {t(unreachableSurfaceMessages.copyDiagnosticsAction)}
        </button>
      </>
    );
  }

  if (!autoRetryEnabled) {
    return (
      <button
        className={META_LINK_CLASS}
        onClick={onOpenDiagnostics}
        type="button"
      >
        {t(unreachableSurfaceMessages.detailsAction)}
      </button>
    );
  }

  return (
    <>
      <span aria-live="off">
        {paused
          ? t(unreachableSurfaceMessages.autoRetryPaused)
          : t(unreachableSurfaceMessages.retryingIn, {
              seconds: Math.max(1, countdownSeconds),
            })}
      </span>
      <span aria-hidden="true" className="opacity-40 select-none">
        ·
      </span>
      <button className={META_LINK_CLASS} onClick={onTogglePause} type="button">
        {t(
          paused
            ? unreachableSurfaceMessages.resumeAction
            : unreachableSurfaceMessages.pauseAction,
        )}
      </button>
      <span aria-hidden="true" className="opacity-40 select-none">
        ·
      </span>
      <button
        className={META_LINK_CLASS}
        onClick={onOpenDiagnostics}
        type="button"
      >
        {t(unreachableSurfaceMessages.detailsAction)}
      </button>
    </>
  );
}

function resolveStateTitle(
  visualState: UnreachableVisualState,
  t: ReturnType<typeof useT>,
): string {
  switch (visualState) {
    case "reconnecting":
      return t(unreachableSurfaceMessages.reconnectingTitle);
    case "local":
      return t(unreachableSurfaceMessages.localServiceTitle);
    case "offline":
      return t(unreachableSurfaceMessages.offlineTitle);
    case "persistent":
      return t(unreachableSurfaceMessages.persistentTitle);
    case "recovered":
      return t(unreachableSurfaceMessages.recoveredTitle);
    case "unreachable":
      return t(routePagesMessages.teamHubUnavailableTitle);
  }
}

function resolveStateDescription(
  visualState: UnreachableVisualState,
  t: ReturnType<typeof useT>,
): string {
  switch (visualState) {
    case "reconnecting":
      return t(unreachableSurfaceMessages.reconnectingDescription);
    case "local":
      return t(unreachableSurfaceMessages.localServiceDescription);
    case "offline":
      return t(unreachableSurfaceMessages.offlineDescription);
    case "persistent":
      return t(unreachableSurfaceMessages.persistentDescription);
    case "recovered":
      return t(unreachableSurfaceMessages.recoveredDescription);
    case "unreachable":
      return t(unreachableSurfaceMessages.unreachableDescription);
  }
}

function resolveDiagnosticsStatus(
  visualState: UnreachableVisualState,
  attempts: number,
  latencyMs: number,
  t: ReturnType<typeof useT>,
): string {
  switch (visualState) {
    case "reconnecting":
      return t(unreachableSurfaceMessages.diagnosticsStatusReconnecting);
    case "local":
      return t(unreachableSurfaceMessages.diagnosticsStatusLocal);
    case "offline":
      return t(unreachableSurfaceMessages.diagnosticsStatusOffline);
    case "persistent":
      return t(unreachableSurfaceMessages.diagnosticsStatusPersistent, {
        count: attempts,
      });
    case "recovered":
      return t(unreachableSurfaceMessages.diagnosticsStatusRecovered, {
        ms: latencyMs,
      });
    case "unreachable":
      return t(unreachableSurfaceMessages.diagnosticsStatusUnreachable);
  }
}
