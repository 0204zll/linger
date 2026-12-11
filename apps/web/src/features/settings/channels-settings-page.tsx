import {
  Delete02Icon,
  InformationCircleIcon,
} from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useSearchParams } from "react-router";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { Hint } from "@/features/local-computer/computer-hint";
import { useDesktopIMessage } from "@/features/local-computer/desktop-imessage";
import { DesktopIMessageDetail } from "@/features/local-computer/desktop-imessage-card";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";

import { ChannelCard, type ChannelStatusTone } from "./channel-card";
import { channelsMessages } from "./channels.messages";
import { QrCodeGraphic } from "./qr-code-graphic";
import { SettingsCard } from "./settings-ui";

type IMChannelBinding = components["schemas"]["IMChannelBinding"];
type IMChannelListResponse = components["schemas"]["IMChannelListResponse"];
type IMChannelPairingSession = components["schemas"]["IMChannelPairingSession"];

const CHANNELS_QUERY_KEY = ["teamhub", "im-channels"] as const;
const PAIRING_POLL_INTERVAL_MS = 1_500;

interface WeChatStatusMeta {
  label?: string;
  pending?: boolean;
  tone: ChannelStatusTone;
}

function weChatStatusMeta(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): WeChatStatusMeta {
  if (!binding) return { tone: "neutral" };
  if (!binding.enabled) {
    return { label: t(channelsMessages.statusDisconnected), tone: "neutral" };
  }
  switch (binding.runtime_status) {
    case "connected":
      return { label: t(channelsMessages.statusConnected), tone: "success" };
    case "starting":
      return {
        label: t(channelsMessages.statusStarting),
        pending: true,
        tone: "info",
      };
    case "cooldown":
      return { label: t(channelsMessages.statusCooldown), tone: "warning" };
    case "conflict":
      return { label: t(channelsMessages.statusConflict), tone: "danger" };
    case "auth_expired":
      return { label: t(channelsMessages.statusAuthExpired), tone: "danger" };
    case "disconnected":
      return { label: t(channelsMessages.statusDisconnected), tone: "neutral" };
    case "error":
      return { label: t(channelsMessages.statusError), tone: "danger" };
  }
}

function bindingErrorHint(
  binding: IMChannelBinding | undefined,
  t: ReturnType<typeof useT>,
): string | undefined {
  if (!binding || !binding.enabled) return undefined;
  switch (binding.runtime_error_code) {
    case "WECHAT_SESSION_COOLDOWN":
      return t(channelsMessages.errorCooldown);
    case "WECHAT_CONFLICT":
      return t(channelsMessages.errorConflict);
    case "NO_ANOTHER_ME":
      return t(channelsMessages.errorNoAnotherMe);
    default:
      return binding.runtime_status === "error" ||
        binding.runtime_status === "auth_expired"
        ? t(channelsMessages.errorGeneric)
        : undefined;
  }
}

function WeChatPairingSessionBody({
  onConnected,
  onRefresh,
}: {
  onConnected: () => void;
  onRefresh: () => void;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const [session, setSession] = useState<IMChannelPairingSession | undefined>();
  const [starting, setStarting] = useState(true);
  const [error, setError] = useState(false);
  const [verifyCode, setVerifyCode] = useState("");
  const [verifyError, setVerifyError] = useState<"invalid" | "failed" | null>(
    null,
  );
  const [verifying, setVerifying] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  const activePairingIdRef = useRef<string | undefined>(undefined);
  const verifyControllerRef = useRef<AbortController | undefined>(undefined);

  function updateSession(next: IMChannelPairingSession) {
    activePairingIdRef.current = next.pairing_id;
    setSession(next);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      verifyControllerRef.current?.abort();
      if (copyTimer.current !== undefined) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    void teamHubData(
      client.api.POST("/v0/channels/{provider}/pairings", {
        params: { path: { provider: "wechat" } },
        signal: controller.signal,
      }),
    )
      .then((next) => {
        if (!active) return;
        updateSession(next);
        setStarting(false);
      })
      .catch(() => {
        if (!active) return;
        setError(true);
        setStarting(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [client.api]);

  const onConnectedRef = useRef(onConnected);
  useEffect(() => {
    onConnectedRef.current = onConnected;
  }, [onConnected]);

  const pairingId = session?.pairing_id;
  const pairingStatus = session?.status;
  const shouldPoll =
    Boolean(pairingId) &&
    (pairingStatus === "waiting_scan" || pairingStatus === "scanned");

  useEffect(() => {
    if (!shouldPoll || !pairingId) return;
    let active = true;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const next = await teamHubData(
          client.api.GET("/v0/channels/pairings/{pairingId}", {
            params: { path: { pairingId } },
            signal: controller.signal,
          }),
        );
        if (!active) return;
        updateSession(next);
        if (next.status === "confirmed") {
          onConnectedRef.current();
          return;
        }
        if (next.status === "waiting_scan" || next.status === "scanned") {
          timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS);
        }
      } catch (pollError) {
        if (!active) return;
        const isTerminalClientError =
          pollError instanceof TeamHubError &&
          pollError.status >= 400 &&
          pollError.status < 500 &&
          pollError.status !== 408 &&
          pollError.status !== 429;
        if (isTerminalClientError) {
          setError(true);
          setSession((current) =>
            current ? { ...current, status: "failed" } : current,
          );
          return;
        }
        timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS * 2);
      }
    };

    timer = setTimeout(() => void poll(), PAIRING_POLL_INTERVAL_MS);
    return () => {
      active = false;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [client.api, pairingId, shouldPoll]);

  async function handleSubmitVerifyCode(event: FormEvent) {
    event.preventDefault();
    const trimmed = verifyCode.trim();
    const submittedPairingId = pairingId;
    if (!trimmed || !submittedPairingId || verifying) return;
    verifyControllerRef.current?.abort();
    const controller = new AbortController();
    verifyControllerRef.current = controller;
    setVerifying(true);
    setVerifyError(null);
    try {
      const next = await teamHubData(
        client.api.POST("/v0/channels/pairings/{pairingId}/verify-code", {
          params: { path: { pairingId: submittedPairingId } },
          body: { verify_code: trimmed },
          signal: controller.signal,
        }),
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        activePairingIdRef.current !== submittedPairingId
      ) {
        return;
      }
      updateSession(next);
      setVerifyCode("");
      if (next.status === "confirmed") {
        onConnected();
      } else if (next.status === "need_verify_code") {
        setVerifyError("invalid");
      }
    } catch (submitError) {
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        activePairingIdRef.current !== submittedPairingId
      ) {
        return;
      }
      if (
        submitError instanceof TeamHubError &&
        (submitError.status === 404 || submitError.status === 409)
      ) {
        setError(true);
        setSession((current) =>
          current ? { ...current, status: "failed" } : current,
        );
      } else {
        setVerifyError("failed");
      }
    } finally {
      if (
        mountedRef.current &&
        !controller.signal.aborted &&
        activePairingIdRef.current === submittedPairingId
      ) {
        setVerifying(false);
      }
    }
  }

  function handleCopyLink() {
    if (!session?.qr_code_url) return;
    void writeClipboardText(session.qr_code_url)
      .then(() => {
        if (!mountedRef.current) return;
        setCopied(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          if (mountedRef.current) setCopied(false);
        }, 2_000);
      })
      .catch(() => undefined);
  }

  const showRefresh =
    error ||
    pairingStatus === "expired" ||
    pairingStatus === "failed" ||
    pairingStatus === "verify_code_blocked";

  const showLiveQr =
    !starting &&
    !error &&
    Boolean(session?.qr_code_url) &&
    (pairingStatus === "waiting_scan" ||
      pairingStatus === "scanned" ||
      pairingStatus === "need_verify_code");

  return (
    <div className="flex flex-col items-center gap-4 px-5 pt-2 pb-5 text-center">
      {starting ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground">
          <Spinner />
          <span>{t(channelsMessages.pairingStarting)}</span>
        </div>
      ) : null}

      {showLiveQr && session?.qr_code_url ? (
        <>
          <QrCodeGraphic
            label={t(channelsMessages.qrAlt)}
            value={session.qr_code_url}
          />
          <Button
            onClick={handleCopyLink}
            size="compact"
            tone="ghost"
            type="button"
          >
            {copied
              ? t(channelsMessages.pairingLinkCopied)
              : t(channelsMessages.pairingCopyLink)}
          </Button>
        </>
      ) : null}

      {!error && pairingStatus === "waiting_scan" ? (
        <p className="text-sm text-muted-foreground">
          {t(channelsMessages.pairingWaitingScan)}
        </p>
      ) : null}

      {!error && pairingStatus === "scanned" ? (
        <p className="text-sm text-foreground">
          {t(channelsMessages.pairingScanned)}
        </p>
      ) : null}

      {!error && pairingStatus === "need_verify_code" ? (
        <form
          className="flex w-full max-w-xs flex-col gap-2"
          onSubmit={(event) => {
            void handleSubmitVerifyCode(event);
          }}
        >
          <label
            className="text-sm text-foreground"
            htmlFor="wechat-verify-code"
          >
            {t(channelsMessages.pairingNeedVerifyCode)}
          </label>
          <div className="flex gap-2">
            <input
              autoComplete="one-time-code"
              className="h-9 min-w-0 flex-1 rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-app-placeholder focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              id="wechat-verify-code"
              maxLength={32}
              onChange={(event) => {
                if (verifyError) setVerifyError(null);
                setVerifyCode(event.target.value);
              }}
              placeholder={t(channelsMessages.pairingVerifyPlaceholder)}
              value={verifyCode}
            />
            <Button
              className="px-3"
              disabled={verifying || !verifyCode.trim()}
              size="compact"
              tone="primary"
              type="submit"
            >
              {verifying
                ? t(channelsMessages.pairingVerifySubmitting)
                : t(channelsMessages.pairingVerifySubmit)}
            </Button>
          </div>
          {verifyError ? (
            <p className="text-xs text-app-danger" role="alert">
              {t(
                verifyError === "invalid"
                  ? channelsMessages.pairingVerifyInvalid
                  : channelsMessages.actionFailed,
              )}
            </p>
          ) : null}
        </form>
      ) : null}

      {pairingStatus === "verify_code_blocked" ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(channelsMessages.pairingVerifyBlocked)}
        </p>
      ) : null}

      {pairingStatus === "expired" ? (
        <p className="text-sm text-muted-foreground">
          {t(channelsMessages.pairingExpired)}
        </p>
      ) : null}

      {pairingStatus === "confirmed" ? (
        <p className="text-sm text-foreground">
          {t(channelsMessages.pairingConfirmed)}
        </p>
      ) : null}

      {error || pairingStatus === "failed" ? (
        <p className="text-sm text-app-danger" role="alert">
          {t(channelsMessages.pairingFailed)}
        </p>
      ) : null}

      {showRefresh ? (
        <Button
          className="px-3"
          onClick={onRefresh}
          size="compact"
          tone="primary"
          type="button"
        >
          {t(channelsMessages.pairingRefresh)}
        </Button>
      ) : null}
    </div>
  );
}

function WeChatPairingDialog({
  onClose,
  onConnected,
}: {
  onClose: () => void;
  onConnected: () => void;
}) {
  const t = useT();
  const [attempt, setAttempt] = useState(0);

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(channelsMessages.pairingDescription)}
      onClose={onClose}
      size="sm"
      title={t(channelsMessages.pairingTitle)}
    >
      <WeChatPairingSessionBody
        key={attempt}
        onConnected={onConnected}
        onRefresh={() => setAttempt((count) => count + 1)}
      />
    </ModalDialog>
  );
}

function WeChatChannelCard({
  actionError,
  available,
  binding,
  busy,
  defaultOpen = false,
  disconnecting,
  loading,
  onConnect,
  onDisconnect,
  onToggle,
  status,
  statusError,
}: {
  actionError: boolean;
  available: boolean;
  binding: IMChannelBinding | undefined;
  busy: boolean;
  defaultOpen?: boolean;
  disconnecting: boolean;
  loading: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onToggle: (enabled: boolean) => void;
  status: WeChatStatusMeta;
  statusError: string | undefined;
}) {
  const t = useT();
  const hasError = Boolean(statusError || actionError);
  const [open, setOpen] = useState(defaultOpen || hasError);
  const [prevDefaultOpen, setPrevDefaultOpen] = useState(defaultOpen);
  if (prevDefaultOpen !== defaultOpen) {
    setPrevDefaultOpen(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  const [hadError, setHadError] = useState(hasError);
  if (hadError !== hasError) {
    setHadError(hasError);
    if (hasError) setOpen(true);
  }
  const [copiedId, setCopiedId] = useState(false);
  const copyTimer = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimer.current !== undefined) {
        window.clearTimeout(copyTimer.current);
      }
    };
  }, []);

  function handleCopyId(id: string) {
    void writeClipboardText(id)
      .then(() => {
        if (!mountedRef.current) return;
        setCopiedId(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          if (mountedRef.current) setCopiedId(false);
        }, 1_500);
      })
      .catch(() => undefined);
  }

  const enabled = Boolean(binding?.enabled);

  const notice =
    statusError || actionError ? (
      <div className="flex flex-col gap-2">
        {statusError ? (
          <FormFeedback tone="danger">{statusError}</FormFeedback>
        ) : null}
        {actionError ? (
          <FormFeedback tone="danger">
            {t(channelsMessages.actionFailed)}
          </FormFeedback>
        ) : null}
      </div>
    ) : undefined;

  return (
    <ChannelCard
      collapsible={Boolean(binding)}
      enabled={enabled}
      expanded={open}
      icon={<ChannelBrandIcon channel="wechat" size={32} />}
      notice={notice}
      onToggle={() => {
        if (!binding) {
          onConnect();
          return;
        }
        const nextEnabled = !binding.enabled;
        setOpen(nextEnabled);
        onToggle(nextEnabled);
      }}
      onToggleExpanded={() => setOpen((current) => !current)}
      statusLabel={status.label}
      statusPending={status.pending}
      statusTone={status.tone}
      subtitle={binding?.remote_user_id}
      switchDisabled={
        binding
          ? busy || (!binding.enabled && !available)
          : !available || loading || busy
      }
      switchLabel={t(channelsMessages.useWeChat)}
      title={t(channelsMessages.wechatName)}
    >
      {binding?.remote_user_id ? (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">
              {t(channelsMessages.accountId)}
            </p>
            <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
              {binding.remote_user_id}
            </p>
          </div>
          <Button
            className="shrink-0 px-3"
            onClick={() => handleCopyId(binding.remote_user_id!)}
            size="compact"
            tone="subtle"
            type="button"
          >
            {copiedId
              ? t(channelsMessages.pairingLinkCopied)
              : t(channelsMessages.copyId)}
          </Button>
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            {t(channelsMessages.reconnectWeChat)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(channelsMessages.reconnectDescription)}
          </p>
        </div>
        <Button
          className="shrink-0 px-3"
          disabled={!available || busy}
          onClick={onConnect}
          size="compact"
          tone="subtle"
          type="button"
        >
          {t(channelsMessages.reconnectWeChat)}
        </Button>
      </div>

      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground">
            {t(channelsMessages.disconnect)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(channelsMessages.disconnectDescription)}
          </p>
        </div>
        <Button
          className="shrink-0 border-transparent"
          data-voice-risk="never"
          disabled={busy}
          loading={disconnecting}
          onClick={onDisconnect}
          size="compact"
          tone="danger"
          type="button"
        >
          <Icon icon={Delete02Icon} size={13} />
          {disconnecting
            ? t(channelsMessages.disconnecting)
            : t(channelsMessages.disconnect)}
        </Button>
      </div>
    </ChannelCard>
  );
}

/** Settings › Channels: external messaging channels bridged to Another Me. */
export function ChannelsSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const [searchParams] = useSearchParams();
  const [pairingOpen, setPairingOpen] = useState(false);
  const [actionError, setActionError] = useState(false);
  const imessage = useDesktopIMessage();
  const imessageStatus = imessage?.status;

  const openParam = searchParams.get("open");
  const openIMessage = openParam === "imessage";
  const openWeChat = openParam === "wechat";

  const channelsQuery = useQuery<IMChannelListResponse>({
    queryFn: () => teamHubData(client.api.GET("/v0/channels")),
    queryKey: CHANNELS_QUERY_KEY,
    refetchInterval: (query) =>
      query.state.data?.bindings.some(
        (binding) => binding.enabled && binding.runtime_status === "starting",
      )
        ? PAIRING_POLL_INTERVAL_MS
        : false,
    retry: false,
  });

  const toggleMutation = useMutation({
    mutationFn: (enabled: boolean) =>
      teamHubData(
        client.api.PATCH("/v0/channels/{provider}", {
          params: { path: { provider: "wechat" } },
          body: { enabled },
        }),
      ),
    onMutate: () => setActionError(false),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY }),
    onError: () => setActionError(true),
  });

  const disconnectMutation = useMutation({
    mutationFn: () =>
      teamHubDone(
        client.api.DELETE("/v0/channels/{provider}", {
          params: { path: { provider: "wechat" } },
        }),
      ),
    onMutate: () => setActionError(false),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY }),
    onError: () => setActionError(true),
  });

  const handleWeChatConnected = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: CHANNELS_QUERY_KEY });
  }, [queryClient]);

  const data = channelsQuery.data;
  const wechatBinding = data?.bindings.find(
    (binding) => binding.provider === "wechat",
  );
  const wechatStatus = weChatStatusMeta(wechatBinding, t);
  const wechatError = bindingErrorHint(wechatBinding, t);
  const busy = toggleMutation.isPending || disconnectMutation.isPending;

  return (
    <main className="mx-auto flex min-h-0 w-full max-w-(--app-settings-width) flex-col pb-10">
      <header className="flex items-center gap-2">
        <h1 className="text-2xl text-foreground">
          {t(channelsMessages.title)}
        </h1>
        <Hint
          align="start"
          className="rounded-full"
          focusable
          placement="bottom"
          text={t(channelsMessages.hint)}
        >
          <span className="inline-flex text-muted-foreground/55 transition-colors hover:text-muted-foreground">
            <Icon icon={InformationCircleIcon} size={15} />
          </span>
        </Hint>
      </header>

      <div className="mt-6 flex min-w-0 flex-col gap-4">
        {channelsQuery.isError ? (
          <FormFeedback tone="danger">
            {t(channelsMessages.loadFailed)}
          </FormFeedback>
        ) : null}

        {data && !data.available ? (
          <p className="rounded-2xl bg-card px-4 py-3 text-xs text-muted-foreground shadow-outline">
            {t(channelsMessages.unavailable)}
          </p>
        ) : null}

        <SettingsCard>
          {imessage && imessageStatus ? (
            <DesktopIMessageDetail
              defaultAdding={openIMessage}
              defaultOpen={openIMessage}
              imessage={imessage}
              status={imessageStatus}
            />
          ) : null}

          <WeChatChannelCard
            actionError={actionError}
            available={Boolean(data?.available)}
            binding={wechatBinding}
            busy={busy}
            defaultOpen={openWeChat}
            disconnecting={disconnectMutation.isPending}
            loading={channelsQuery.isPending}
            onConnect={() => setPairingOpen(true)}
            onDisconnect={() => disconnectMutation.mutate()}
            onToggle={(enabled) => toggleMutation.mutate(enabled)}
            status={wechatStatus}
            statusError={wechatError}
          />
        </SettingsCard>
      </div>

      {pairingOpen ? (
        <WeChatPairingDialog
          onClose={() => setPairingOpen(false)}
          onConnected={handleWeChatConnected}
        />
      ) : null}
    </main>
  );
}
