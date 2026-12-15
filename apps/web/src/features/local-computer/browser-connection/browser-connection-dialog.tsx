import { LinkSquare02Icon } from "@hugeicons/core-free-icons";
import { Icon } from "@/components/ui/icon";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useReducer } from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubBrowserConnectionStatus } from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";

import { ChromeBrandIcon } from "../computer-app-brand-icon";
import { StatusDot } from "../computer-row";
import { computersMessages } from "../computers.messages";
import { localComputersQueryOptions } from "../local-computer-queries";
import {
  browserConnectionQueryKey,
  browserConnectionQueryOptions,
  cancelBrowserPairing,
  disconnectBrowserConnection,
  startBrowserPairing,
} from "./browser-connection-api";
import {
  browserConnectionErrorMessage,
  browserConnectionStateCopy,
  LINGER_EXTENSION_URL,
} from "./browser-connection-copy";

type PendingAction = "disconnect" | "start_pairing" | "cancel_pairing" | null;

interface DialogState {
  awaitingExtensionInstall: boolean;
  editing: boolean;
  failure: { error: unknown } | null;
  pending: PendingAction;
  requestedComputerId: string | undefined;
}

type DialogAction =
  | { computerId: string; type: "select_computer" }
  | { type: "begin_replace" }
  | { type: "cancel_editing" }
  | { type: "await_extension_install" }
  | { action: Exclude<PendingAction, null>; type: "start_request" }
  | { type: "request_succeeded" }
  | { error: unknown; type: "request_failed" };

function dialogReducer(state: DialogState, action: DialogAction): DialogState {
  switch (action.type) {
    case "select_computer":
      return {
        ...state,
        awaitingExtensionInstall: false,
        editing: false,
        failure: null,
        requestedComputerId: action.computerId,
      };
    case "begin_replace":
      return { ...state, editing: true, failure: null };
    case "cancel_editing":
      return {
        ...state,
        awaitingExtensionInstall: false,
        editing: false,
        failure: null,
      };
    case "await_extension_install":
      return { ...state, awaitingExtensionInstall: true, failure: null };
    case "start_request":
      return {
        ...state,
        awaitingExtensionInstall: false,
        failure: null,
        pending: action.action,
      };
    case "request_succeeded":
      return { ...state, editing: false, pending: null };
    case "request_failed":
      return { ...state, failure: { error: action.error }, pending: null };
  }
}

/**
 * Connects browser tools on one of the user's Local Computers to their own
 * Chrome through the Linger Chrome Extension pairing flow.
 */
export function BrowserConnectionDialog({
  computerId: lockedComputerId,
  onClose,
  tenantId,
}: {
  /** Connects only this Computer, such as the one a chat card names. */
  computerId?: string;
  onClose: () => void;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const inventory = useQuery(localComputersQueryOptions(client, tenantId));
  const computers = inventory.data?.items ?? [];
  const [state, dispatch] = useReducer(dialogReducer, {
    awaitingExtensionInstall: false,
    editing: false,
    failure: null,
    pending: null,
    requestedComputerId: lockedComputerId,
  });
  const {
    awaitingExtensionInstall,
    editing,
    failure,
    pending,
    requestedComputerId,
  } = state;
  // A locked Computer never falls back to another one.
  const computer = lockedComputerId
    ? computers.find(({ computer_id }) => computer_id === lockedComputerId)
    : (computers.find(
        ({ computer_id }) => computer_id === requestedComputerId,
      ) ??
      computers.find(({ status }) => status === "online") ??
      computers[0]);
  const computerId = computer?.computer_id;
  const online = computer?.status === "online";
  const status = useQuery({
    ...browserConnectionQueryOptions(client, tenantId, computerId ?? ""),
    enabled: Boolean(computerId && online),
    refetchInterval: (query) => {
      const data = query.state.data;
      const pairingState = data?.pairing?.state;
      if (pairingState === "pending" || pairingState === "verifying") {
        return 2_000;
      }
      return awaitingExtensionInstall && data?.extension_installed === false
        ? 2_000
        : false;
    },
    refetchIntervalInBackground: true,
    refetchOnMount: "always",
    refetchOnWindowFocus: (query) =>
      query.state.data?.extension_installed === false ? "always" : true,
    // Always re-check extension_installed when the dialog activates or switches
    // Computers, even if the Computers row cached a fresh status seconds ago.
    staleTime: 0,
  });

  useRefreshMissingExtensionOnFocus(queryClient, tenantId, computerId, online);

  function selectComputer(computerId: string) {
    dispatch({ computerId, type: "select_computer" });
  }

  async function run(
    action: Exclude<PendingAction, null>,
    send: () => Promise<TeamHubBrowserConnectionStatus>,
  ) {
    if (!computer) return;
    const computerId = computer.computer_id;
    const queryKey = browserConnectionQueryKey(tenantId, computerId);
    dispatch({ action, type: "start_request" });
    try {
      // Cancel in-flight status polls before mutating so an older response
      // cannot overwrite fresh pending pairing state and stop polling.
      await queryClient.cancelQueries({ queryKey });
      const next = await send();
      queryClient.setQueryData(queryKey, next);
      dispatch({ type: "request_succeeded" });
    } catch (error) {
      dispatch({ error, type: "request_failed" });
    }
  }

  function requestClose() {
    if (!pending) onClose();
  }

  const current = status.data;
  const unsupported = current?.state === "unsupported";
  // A damaged saved connection fails the status read; starting pairing replaces it.
  const savedConnectionInvalid =
    status.error instanceof TeamHubError &&
    status.error.code === "BROWSER_CONNECTION_INVALID";
  const linked = online && !unsupported && isLinked(current);
  const activePairing =
    current?.pairing?.state === "pending" ||
    current?.pairing?.state === "verifying";
  const canConnect =
    online &&
    (status.isSuccess || savedConnectionInvalid) &&
    !unsupported &&
    (editing || !linked || activePairing);
  const pairingUnavailable =
    canConnect &&
    !savedConnectionInvalid &&
    current?.pairing_supported !== true;
  const showPairing = canConnect && !pairingUnavailable;
  const failureText = failure
    ? browserConnectionErrorMessage(failure.error, t)
    : null;

  const needsExtensionInstall =
    !savedConnectionInvalid && current?.extension_installed === false;
  const pairing = current?.pairing;
  const pairingFailure =
    pairing && (pairing.state === "failed" || pairing.state === "expired")
      ? pairing.error_code
        ? browserConnectionErrorMessage(
            new TeamHubError({
              code: pairing.error_code,
              message: pairing.message ?? "",
              status: 502,
            }),
            t,
          )
        : (pairing.message ?? t(computersMessages.browserConnectFailed))
      : null;

  function handleCancelPairing() {
    if (!computer) return;
    void run("cancel_pairing", () =>
      cancelBrowserPairing(client, tenantId, computer.computer_id),
    );
  }

  function handleInstallExtension() {
    dispatch({ type: "await_extension_install" });
    window.open(LINGER_EXTENSION_URL, "_blank", "noopener,noreferrer");
  }

  function handleStartPairing() {
    if (!computer) return;
    void run("start_pairing", () =>
      startBrowserPairing(client, tenantId, computer.computer_id),
    );
  }

  const footer =
    !inventory.isPending &&
    !inventory.isError &&
    computer &&
    (showPairing || (pairingUnavailable && editing)) ? (
      <BrowserConnectionFooter
        activePairing={activePairing}
        editing={editing}
        needsExtensionInstall={needsExtensionInstall}
        onCancelEditing={() => dispatch({ type: "cancel_editing" })}
        onCancelPairing={handleCancelPairing}
        onInstallExtension={handleInstallExtension}
        onStartPairing={handleStartPairing}
        pairingFailure={pairingFailure}
        pairingUnavailable={pairingUnavailable}
        pending={pending}
      />
    ) : undefined;

  const hasBodyContent =
    inventory.isPending ||
    inventory.isError ||
    !computer ||
    (!lockedComputerId && computers.length > 1) ||
    !online ||
    (online && status.isPending) ||
    status.isError ||
    !current ||
    unsupported ||
    (linked && !editing && !activePairing) ||
    pairingUnavailable ||
    (showPairing &&
      (activePairing ||
        needsExtensionInstall ||
        Boolean(failureText) ||
        Boolean(pairingFailure))) ||
    Boolean(failureText);

  return (
    <ModalDialog
      description={
        computer ? (
          <RichMessage
            message={computersMessages.connectChromeIntro}
            tags={{
              name: (text) => (
                <span className="font-medium text-foreground">{text}</span>
              ),
            }}
            values={{ computer: computer.display_name }}
          />
        ) : undefined
      }
      footer={footer}
      onClose={requestClose}
      size="sm"
      title={t(computersMessages.connectChrome)}
    >
      {hasBodyContent ? (
        <div
          className={`space-y-3 px-5 ${footer !== undefined ? "pb-1" : "pb-5"}`}
        >
          {inventory.isPending ? (
            <p className="text-sm text-muted-foreground" role="status">
              {t(computersMessages.loadingComputers)}
            </p>
          ) : inventory.isError ? (
            <FormFeedback tone="danger">
              {t(computersMessages.cannotLoadComputers)}
            </FormFeedback>
          ) : !computer ? (
            <FormFeedback tone="info">
              {lockedComputerId
                ? t(computersMessages.computerNoLongerConnected)
                : t(computersMessages.noLocalComputerYet)}
            </FormFeedback>
          ) : (
            <>
              {/* The subtitle already names the only Computer there is. */}
              {!lockedComputerId && computers.length > 1 ? (
                <Select
                  aria-label={t(computersMessages.computer)}
                  className="ui-field-control w-full text-sm"
                  disabled={pending !== null}
                  onValueChange={selectComputer}
                  value={computer.computer_id}
                >
                  {computers.map((item) => (
                    <SelectItem key={item.computer_id} value={item.computer_id}>
                      {item.status === "online"
                        ? item.display_name
                        : t(computersMessages.computerOfflineOption, {
                            computer: item.display_name,
                          })}
                    </SelectItem>
                  ))}
                </Select>
              ) : null}

              <BrowserConnectionNotice
                current={current}
                error={status.error}
                loading={online && status.isPending}
                online={online}
              />

              {linked && current && !editing && !activePairing ? (
                <LinkedBrowser
                  disconnecting={pending === "disconnect"}
                  disabled={pending !== null}
                  onDisconnect={() =>
                    void run("disconnect", () =>
                      disconnectBrowserConnection(
                        client,
                        tenantId,
                        computer.computer_id,
                      ),
                    )
                  }
                  onReplace={() => dispatch({ type: "begin_replace" })}
                  status={current}
                />
              ) : null}

              {pairingUnavailable ? (
                <FormFeedback tone="info">
                  {t(computersMessages.browserOutdated)}
                </FormFeedback>
              ) : null}

              {showPairing ? (
                <BrowserPairingPanel
                  failureText={failureText}
                  needsExtensionInstall={needsExtensionInstall}
                  pairingFailure={pairingFailure}
                  status={current}
                />
              ) : failureText ? (
                <FormFeedback tone="danger">{failureText}</FormFeedback>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </ModalDialog>
  );
}

/** Right-aligned standard dialog footer actions for the active connection step. */
function BrowserConnectionFooter({
  activePairing,
  editing,
  needsExtensionInstall,
  onCancelEditing,
  onCancelPairing,
  onInstallExtension,
  onStartPairing,
  pairingFailure,
  pairingUnavailable,
  pending,
}: {
  activePairing: boolean;
  editing: boolean;
  needsExtensionInstall: boolean;
  onCancelEditing: () => void;
  onCancelPairing: () => void;
  onInstallExtension: () => void;
  onStartPairing: () => void;
  pairingFailure: string | null;
  pairingUnavailable: boolean;
  pending: PendingAction;
}) {
  const t = useT();
  if (pairingUnavailable) {
    return (
      <Button
        disabled={pending !== null}
        onClick={onCancelEditing}
        tone="secondary"
      >
        {t(commonMessages.cancel)}
      </Button>
    );
  }
  if (activePairing) {
    return (
      <Button
        disabled={pending !== null}
        loading={pending === "cancel_pairing"}
        onClick={onCancelPairing}
        tone="secondary"
      >
        {pending === "cancel_pairing"
          ? t(computersMessages.cancellingPairing)
          : t(commonMessages.cancel)}
      </Button>
    );
  }
  return (
    <>
      {editing ? (
        <Button
          disabled={pending !== null}
          onClick={onCancelEditing}
          tone="secondary"
        >
          {t(commonMessages.cancel)}
        </Button>
      ) : null}
      {needsExtensionInstall ? (
        <Button
          disabled={pending !== null}
          onClick={onInstallExtension}
          tone="primary"
        >
          {t(computersMessages.installExtensionAction)}
          <Icon icon={LinkSquare02Icon} size={14} />
        </Button>
      ) : (
        <Button
          disabled={pending !== null}
          loading={pending === "start_pairing"}
          onClick={onStartPairing}
          tone="primary"
        >
          {pending === "start_pairing"
            ? t(computersMessages.startingPairing)
            : pairingFailure
              ? t(computersMessages.startPairingAgain)
              : t(computersMessages.connectChrome)}
        </Button>
      )}
    </>
  );
}

/** Asynchronous 4-digit pairing body through the Linger Chrome Extension. */
function BrowserPairingPanel({
  failureText,
  needsExtensionInstall,
  pairingFailure,
  status,
}: {
  failureText: string | null;
  needsExtensionInstall: boolean;
  pairingFailure: string | null;
  status: TeamHubBrowserConnectionStatus | undefined;
}) {
  const t = useT();
  const pairing = status?.pairing;
  const active = pairing?.state === "pending" || pairing?.state === "verifying";

  if (active && pairing) {
    return (
      <div className="space-y-3">
        {pairing.code ? (
          <div className="rounded-lg bg-muted px-4 py-3 text-center">
            <p className="text-xs font-medium text-muted-foreground">
              {t(computersMessages.pairingCodeLabel)}
            </p>
            <p className="mt-1 font-mono text-2xl font-semibold tracking-[0.28em] text-foreground">
              {pairing.code}
            </p>
          </div>
        ) : null}
        <p className="text-sm text-muted-foreground" role="status">
          {pairing.state === "verifying"
            ? t(computersMessages.pairingVerifying)
            : t(computersMessages.pairingWaitingForChrome)}
        </p>
        {failureText ? (
          <FormFeedback tone="danger">{failureText}</FormFeedback>
        ) : null}
      </div>
    );
  }

  if (needsExtensionInstall) {
    return (
      <div className="space-y-3">
        {failureText ? (
          <FormFeedback tone="danger">{failureText}</FormFeedback>
        ) : pairingFailure ? (
          <FormFeedback tone="danger">{pairingFailure}</FormFeedback>
        ) : null}
        <div className="flex items-center gap-2.5 rounded-lg bg-muted px-3 py-2.5 text-sm text-foreground">
          <ChromeBrandIcon size={16} />
          <span className="min-w-0">
            {t(computersMessages.installLingerExtensionFirst)}
          </span>
        </div>
      </div>
    );
  }

  if (failureText) {
    return <FormFeedback tone="danger">{failureText}</FormFeedback>;
  }
  if (pairingFailure) {
    return <FormFeedback tone="danger">{pairingFailure}</FormFeedback>;
  }
  return null;
}

/**
 * What stands in the way of a connection. A Computer that can simply be
 * connected shows nothing: the button below is the whole message.
 */
function BrowserConnectionNotice({
  current,
  error,
  loading,
  online,
}: {
  current: TeamHubBrowserConnectionStatus | undefined;
  error: unknown;
  loading: boolean;
  online: boolean;
}) {
  const t = useT();
  if (!online) {
    return (
      <FormFeedback tone="info">
        {t(computersMessages.browserComputerOffline)}
      </FormFeedback>
    );
  }
  if (loading) {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        {t(computersMessages.checkingBrowserStatus)}
      </p>
    );
  }
  if (!current || error) {
    return (
      <FormFeedback tone="danger">
        {browserConnectionErrorMessage(error, t)}
      </FormFeedback>
    );
  }
  if (current.state === "unsupported") {
    return (
      <p className="text-sm text-muted-foreground" role="status">
        {browserConnectionStateCopy(current.state, t).label}
      </p>
    );
  }
  return null;
}

/** A saved user Chrome connection, healthy or not, with its two actions. */
function LinkedBrowser({
  disabled,
  disconnecting,
  onDisconnect,
  onReplace,
  status,
}: {
  disabled: boolean;
  disconnecting: boolean;
  onDisconnect: () => void;
  onReplace: () => void;
  status: TeamHubBrowserConnectionStatus;
}) {
  const t = useT();
  const copy = browserConnectionStateCopy(status.state, t);
  const healthy = copy.tone === "success";
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 rounded-lg bg-muted py-1.5 pr-1.5 pl-3">
        <span
          className="flex items-center gap-2 text-sm text-foreground"
          role="status"
        >
          <StatusDot tone={copy.tone} />
          {copy.short}
        </span>
        <span className="flex gap-1">
          <Button
            disabled={disabled}
            onClick={onReplace}
            size="compact"
            tone="ghost"
          >
            {t(computersMessages.reconnect)}
          </Button>
          <Button
            disabled={disabled}
            onClick={onDisconnect}
            size="compact"
            tone="ghost"
          >
            {disconnecting
              ? t(computersMessages.disconnecting)
              : t(computersMessages.disconnect)}
          </Button>
        </span>
      </div>
      {/* A healthy connection needs no explanation; a broken one says what to do. */}
      {healthy ? null : (
        <p className="text-sm text-muted-foreground">{copy.label}</p>
      )}
      {healthy &&
      status.extension === "linger" &&
      status.file_access_allowed === false ? (
        <p className="text-xs text-muted-foreground">
          {t(computersMessages.fileAccessHint)}
        </p>
      ) : null}
      {!healthy && status.message ? (
        <p className="text-sm text-muted-foreground">{status.message}</p>
      ) : null}
    </div>
  );
}

// TanStack Query's default focusManager only listens to visibilitychange,
// which does not fire in Electron Desktop or side-by-side windows when the
// user clicks back after installing the extension in Chrome.
function useRefreshMissingExtensionOnFocus(
  queryClient: ReturnType<typeof useQueryClient>,
  tenantId: string,
  computerId: string | undefined,
  online: boolean,
) {
  useEffect(() => {
    if (!computerId || !online) return;
    const queryKey = browserConnectionQueryKey(tenantId, computerId);
    function handleWindowFocus() {
      const cached =
        queryClient.getQueryData<TeamHubBrowserConnectionStatus>(queryKey);
      if (cached?.extension_installed === false) {
        void queryClient.refetchQueries({ queryKey }, { cancelRefetch: false });
      }
    }
    window.addEventListener("focus", handleWindowFocus);
    return () => window.removeEventListener("focus", handleWindowFocus);
  }, [computerId, online, queryClient, tenantId]);
}

// A user Chrome connection exists, even when the Computer reports a problem.
function isLinked(status: TeamHubBrowserConnectionStatus | undefined) {
  return status?.mode === "user_chrome";
}
