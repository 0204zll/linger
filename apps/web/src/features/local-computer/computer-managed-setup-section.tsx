import { Link01Icon, Loading03Icon } from "@hugeicons/core-free-icons";
import { useQueryClient } from "@tanstack/react-query";
import {
  type FormEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubLocalComputerPage } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import { appNames } from "./computer-readiness";
import {
  actOnLocalComputerRuntimeSetup,
  getLocalComputerRuntimeSetup,
  type ManagedSetupRuntime,
  type RuntimeSetupActionOptions,
  type RuntimeSetupStatus,
} from "./computer-runtime-setup-api";
import { CopyValueButton } from "./computer-setup-instructions";
import { computersMessages } from "./computers.messages";
import { localComputersQueryKey } from "./local-computer-queries";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

const managedSetupPollMs = 2_000;

function formatDownloadBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export interface ManagedSetupSectionProps {
  app: ManagedSetupRuntime;
  availableVersion?: string;
  computer: LocalComputer;
  initiallyInstalled: boolean;
  initiallyReady: boolean;
  needsCheck: boolean;
  onStatusChange: (status: RuntimeSetupStatus | null) => void;
  onUnsupported: () => void;
  outdated: boolean;
  tenantId: string;
}

/**
 * Orchestrates zero-terminal daemon installation, updates, polling, browser
 * OAuth / device-code sign-in, paste-code submission, and cancel-on-unmount
 * for one managed subscription runtime.
 */
export function ManagedSetupSection({
  app,
  availableVersion,
  computer,
  initiallyInstalled,
  initiallyReady,
  needsCheck,
  onStatusChange,
  onUnsupported,
  outdated,
  tenantId,
}: ManagedSetupSectionProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const name = appNames[app];
  const [setup, setSetup] = useState<RuntimeSetupStatus | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [authCode, setAuthCode] = useState("");
  const [submittingCode, setSubmittingCode] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const startedRef = useRef(false);
  const mountedRef = useRef(true);
  const requestEpochRef = useRef(0);
  const actionAbortRef = useRef<AbortController | null>(null);
  const pollAbortRef = useRef<AbortController | null>(null);
  const autoLoginTriggeredRef = useRef(false);
  const lastActionRef = useRef<{
    action: "install" | "update" | "login";
    options?: RuntimeSetupActionOptions;
  }>({
    action: outdated
      ? "update"
      : initiallyInstalled && !needsCheck
        ? "login"
        : "install",
  });

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      startedRef.current = false;
      requestEpochRef.current += 1;
      actionAbortRef.current?.abort();
      pollAbortRef.current?.abort();
    };
  }, []);

  const applyStatus = useCallback(
    (next: RuntimeSetupStatus) => {
      if (!mountedRef.current) return;
      setSetup(next);
      setRequestError(null);
      onStatusChange(next);
      if (next.phase === "ready" || next.phase === "installed") {
        void queryClient.invalidateQueries({
          queryKey: localComputersQueryKey(tenantId),
        });
      }
    },
    [onStatusChange, queryClient, tenantId],
  );

  const handleFailure = useCallback(
    (reason: unknown) => {
      if (!mountedRef.current) return;
      if (
        reason instanceof TeamHubError &&
        reason.code === "RUNTIME_SETUP_UNSUPPORTED"
      ) {
        onUnsupported();
        return;
      }
      setRequestError(
        reason instanceof Error
          ? reason.message
          : t(computersMessages.statusCouldNotCheck),
      );
    },
    [onUnsupported, t],
  );

  const runAction = useCallback(
    async (
      action: "install" | "update" | "login",
      options?: RuntimeSetupActionOptions,
    ) => {
      const epoch = ++requestEpochRef.current;
      actionAbortRef.current?.abort();
      pollAbortRef.current?.abort();
      const controller = new AbortController();
      actionAbortRef.current = controller;

      lastActionRef.current = { action, options };
      if (action === "install" || action === "update") {
        autoLoginTriggeredRef.current = false;
      } else {
        autoLoginTriggeredRef.current = true;
      }
      setStarting(true);
      setRequestError(null);
      setCodeError(null);
      try {
        const next = await actOnLocalComputerRuntimeSetup(
          client,
          tenantId,
          computer.computer_id,
          app,
          action,
          options,
          controller.signal,
        );
        if (
          !mountedRef.current ||
          epoch !== requestEpochRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        applyStatus(next);
      } catch (reason) {
        if (
          !mountedRef.current ||
          epoch !== requestEpochRef.current ||
          controller.signal.aborted
        ) {
          return;
        }
        handleFailure(reason);
      } finally {
        if (mountedRef.current && epoch === requestEpochRef.current) {
          setStarting(false);
        }
      }
    },
    [app, applyStatus, client, computer.computer_id, handleFailure, tenantId],
  );

  useEffect(() => {
    if (startedRef.current || initiallyReady) return;
    startedRef.current = true;
    const action = outdated
      ? "update"
      : initiallyInstalled && !needsCheck
        ? "login"
        : "install";
    void runAction(action);
  }, [initiallyInstalled, initiallyReady, needsCheck, outdated, runAction]);

  const phase = setup?.phase;
  const activeLoginRef = useRef(false);
  useEffect(() => {
    activeLoginRef.current =
      phase === "awaiting_oauth" || phase === "completing";
  }, [phase]);

  // Cancel any in-progress OAuth login when the dialog closes or switches apps
  // so the daemon stops its OAuth subprocess and background polling immediately.
  useEffect(() => {
    return () => {
      if (!activeLoginRef.current) return;
      try {
        void Promise.resolve(
          actOnLocalComputerRuntimeSetup(
            client,
            tenantId,
            computer.computer_id,
            app,
            "cancel",
          ),
        ).catch(() => undefined);
      } catch {
        // Best-effort cleanup during unmount.
      }
    };
  }, [app, client, computer.computer_id, tenantId]);

  // Trigger OAuth login immediately whenever install/update transitions to
  // "installed" (either directly from POST install or from status polling).
  useEffect(() => {
    if (phase === "installed" && !autoLoginTriggeredRef.current && !starting) {
      void runAction("login");
    }
  }, [phase, runAction, starting]);

  const shouldPoll =
    phase === "installing" ||
    phase === "awaiting_oauth" ||
    phase === "completing";

  useEffect(() => {
    if (!shouldPoll) return;
    let active = true;
    let consecutiveFailures = 0;
    const timer = window.setInterval(() => {
      const pollEpoch = requestEpochRef.current;
      pollAbortRef.current?.abort();
      const controller = new AbortController();
      pollAbortRef.current = controller;
      void getLocalComputerRuntimeSetup(
        client,
        tenantId,
        computer.computer_id,
        app,
        controller.signal,
      )
        .then((next) => {
          if (
            !active ||
            !mountedRef.current ||
            pollEpoch !== requestEpochRef.current ||
            controller.signal.aborted
          ) {
            return;
          }
          consecutiveFailures = 0;
          applyStatus(next);
        })
        .catch((reason: unknown) => {
          if (
            !active ||
            !mountedRef.current ||
            pollEpoch !== requestEpochRef.current ||
            controller.signal.aborted
          ) {
            return;
          }
          consecutiveFailures += 1;
          const terminalPollError =
            reason instanceof TeamHubError &&
            (reason.code === "LOCAL_COMPUTER_OFFLINE" ||
              reason.code === "RUNTIME_SETUP_UNSUPPORTED" ||
              reason.code === "LOCAL_COMPUTER_NOT_FOUND");
          if (terminalPollError || consecutiveFailures >= 3) {
            active = false;
            window.clearInterval(timer);
            handleFailure(reason);
          }
        });
    }, managedSetupPollMs);
    return () => {
      active = false;
      pollAbortRef.current?.abort();
      window.clearInterval(timer);
    };
  }, [
    app,
    applyStatus,
    client,
    computer.computer_id,
    handleFailure,
    shouldPoll,
    tenantId,
  ]);

  const handleSubmitAuthCode = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = authCode.trim();
    if (!trimmed || submittingCode) return;
    const epoch = ++requestEpochRef.current;
    actionAbortRef.current?.abort();
    pollAbortRef.current?.abort();
    const controller = new AbortController();
    actionAbortRef.current = controller;

    setSubmittingCode(true);
    setCodeError(null);
    try {
      const next = await actOnLocalComputerRuntimeSetup(
        client,
        tenantId,
        computer.computer_id,
        app,
        "submit_code",
        { code: trimmed },
        controller.signal,
      );
      if (
        !mountedRef.current ||
        epoch !== requestEpochRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      setAuthCode("");
      applyStatus(next);
    } catch (reason) {
      if (
        !mountedRef.current ||
        epoch !== requestEpochRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      setCodeError(
        reason instanceof Error
          ? reason.message
          : t(computersMessages.statusCouldNotCheck),
      );
    } finally {
      if (mountedRef.current && epoch === requestEpochRef.current) {
        setSubmittingCode(false);
      }
    }
  };

  if (initiallyReady || phase === "ready") {
    return null;
  }

  const errorMessage = setup?.error?.message ?? requestError;
  if (errorMessage) {
    return (
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-muted px-3.5 py-2.5">
        <p className="min-w-0 flex-1 text-xs text-app-danger">{errorMessage}</p>
        <Button
          disabled={starting}
          onClick={() => {
            void runAction(
              lastActionRef.current.action,
              lastActionRef.current.options,
            );
          }}
          tone="primary"
        >
          {t(computersMessages.setupRetry)}
        </Button>
      </div>
    );
  }

  if (phase === "awaiting_oauth" && isSafeHttpsUrl(setup?.auth_url)) {
    return (
      <ManagedOAuthPanel
        acceptsCode={Boolean(setup.accepts_code)}
        app={app}
        authCode={authCode}
        authUrl={setup.auth_url}
        codeError={codeError}
        name={name}
        onAuthCodeChange={setAuthCode}
        onSubmitAuthCode={(event) => void handleSubmitAuthCode(event)}
        onSwitchMethod={(method) => void runAction("login", { method })}
        starting={starting}
        submittingCode={submittingCode}
        userCode={setup.user_code}
      />
    );
  }

  return (
    <ManagedProgressPanel
      availableVersion={availableVersion}
      computerName={computer.display_name}
      initiallyInstalled={initiallyInstalled}
      name={name}
      needsCheck={needsCheck}
      outdated={outdated}
      phase={phase}
      progress={phase === "installing" ? setup?.progress : undefined}
    />
  );
}

function isSafeHttpsUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return false;
  }
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

interface ManagedOAuthPanelProps {
  acceptsCode: boolean;
  app: ManagedSetupRuntime;
  authCode: string;
  authUrl: string;
  codeError: string | null;
  name: string;
  onAuthCodeChange: (value: string) => void;
  onSubmitAuthCode: (event: FormEvent<HTMLFormElement>) => void;
  onSwitchMethod: (method: "browser" | "device") => void;
  starting: boolean;
  submittingCode: boolean;
  userCode?: string;
}

function ManagedOAuthPanel({
  acceptsCode,
  app,
  authCode,
  authUrl,
  codeError,
  name,
  onAuthCodeChange,
  onSubmitAuthCode,
  onSwitchMethod,
  starting,
  submittingCode,
  userCode,
}: ManagedOAuthPanelProps) {
  const t = useT();
  const codeRef = useRef<HTMLElement>(null);
  const isDeviceCode = Boolean(userCode);

  return (
    <div className="mt-4 space-y-3 rounded-xl bg-muted p-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          onClick={() => {
            if (isSafeHttpsUrl(authUrl)) {
              window.open(authUrl, "_blank", "noopener,noreferrer");
            }
          }}
          tone="primary"
        >
          <Icon icon={Link01Icon} size={14} />
          {t(computersMessages.openSignInPage, { app: name })}
        </Button>
        {userCode ? (
          <div className="inline-flex items-center gap-2 rounded-lg bg-card px-3 py-1.5 shadow-sm">
            <span className="text-xs text-muted-foreground">
              {t(computersMessages.deviceCodeLabel)}:
            </span>
            <code
              className="font-mono text-xs font-semibold tracking-wider text-foreground"
              ref={codeRef}
            >
              {userCode}
            </code>
            <CopyValueButton selectionTargetRef={codeRef} value={userCode} />
          </div>
        ) : null}
        {app === "codex" ? (
          <button
            className="text-xs text-muted-foreground underline decoration-border-hover underline-offset-2 transition-colors hover:text-foreground disabled:opacity-50"
            disabled={starting}
            onClick={() => onSwitchMethod(isDeviceCode ? "browser" : "device")}
            type="button"
          >
            {t(
              isDeviceCode
                ? computersMessages.useBrowserSignIn
                : computersMessages.useDeviceCode,
            )}
          </button>
        ) : null}
      </div>
      {acceptsCode ? (
        <form
          className="space-y-2 border-t border-border/60 pt-3"
          onSubmit={onSubmitAuthCode}
        >
          <div className="flex items-center gap-2">
            <input
              aria-label={t(computersMessages.pasteAuthCodeLabel)}
              autoComplete="off"
              className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-card px-2.5 font-mono text-xs text-foreground placeholder:text-muted-foreground/70 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onChange={(event) => onAuthCodeChange(event.target.value)}
              placeholder={t(computersMessages.pasteAuthCodePlaceholder)}
              spellCheck={false}
              type="text"
              value={authCode}
            />
            <Button
              data-voice-risk="confirm"
              disabled={!authCode.trim() || submittingCode}
              tone="primary"
              type="submit"
            >
              {submittingCode
                ? t(computersMessages.submittingAuthCode)
                : t(computersMessages.submitAuthCode)}
            </Button>
          </div>
          {codeError ? (
            <p className="text-xs text-app-danger" role="alert">
              {codeError}
            </p>
          ) : null}
        </form>
      ) : null}
    </div>
  );
}

interface ManagedProgressPanelProps {
  availableVersion?: string;
  computerName: string;
  initiallyInstalled: boolean;
  name: string;
  needsCheck: boolean;
  outdated: boolean;
  phase?: RuntimeSetupStatus["phase"];
  progress?: RuntimeSetupStatus["progress"];
}

function ManagedProgressPanel({
  availableVersion,
  computerName,
  initiallyInstalled,
  name,
  needsCheck,
  outdated,
  phase,
  progress,
}: ManagedProgressPanelProps) {
  const t = useT();
  const totalBytes =
    progress?.total !== undefined && progress.total > 0
      ? progress.total
      : undefined;
  const percent =
    progress !== undefined && totalBytes !== undefined
      ? Math.min(100, Math.round((progress.completed / totalBytes) * 100))
      : undefined;
  const showHeader =
    !progress ||
    phase === "installed" ||
    initiallyInstalled ||
    Boolean(outdated && availableVersion);

  return (
    <div className="mt-4 space-y-2 rounded-xl bg-muted px-4 py-3 text-xs text-muted-foreground">
      {showHeader ? (
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <Icon
              className="shrink-0 animate-spin motion-reduce:animate-none"
              icon={Loading03Icon}
              size={14}
            />
            <span>
              {needsCheck && phase !== "installing" && phase !== "installed"
                ? t(computersMessages.checkingApp, { app: name })
                : phase === "installed" || (initiallyInstalled && !needsCheck)
                  ? t(computersMessages.preparingOAuth, { app: name })
                  : outdated && availableVersion
                    ? t(computersMessages.autoUpdateVersionHint, {
                        version: availableVersion,
                      })
                    : t(
                        outdated
                          ? computersMessages.autoUpdateHint
                          : computersMessages.autoInstallHint,
                      )}
            </span>
          </div>
          {progress ? (
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-foreground">
              {percent !== undefined
                ? `${percent}%`
                : formatDownloadBytes(progress.completed)}
            </span>
          ) : null}
        </div>
      ) : null}
      {progress ? (
        <div className="flex items-center gap-3">
          <div
            aria-label={t(
              outdated
                ? computersMessages.autoUpdating
                : computersMessages.autoInstalling,
              { app: name, computer: computerName },
            )}
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={percent}
            className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-background/80"
            role="progressbar"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200"
              style={{ width: `${Math.max(4, percent ?? 25)}%` }}
            />
          </div>
          {!showHeader ? (
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-foreground">
              {percent !== undefined
                ? `${percent}%`
                : formatDownloadBytes(progress.completed)}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
