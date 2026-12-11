import {
  Add01Icon,
  Cancel01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";

import { Button } from "@/components/ui/button";
import { FormFeedback } from "@/components/ui/form-feedback";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Spinner } from "@/components/ui/spinner";
import { ChannelBrandIcon } from "@/features/rooms/channel-icon";
import {
  ChannelCard,
  type ChannelStatusTone,
} from "@/features/settings/channel-card";
import { QrCodeGraphic } from "@/features/settings/qr-code-graphic";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  useDesktopIMessage,
  type DesktopIMessage,
  type DesktopIMessageError,
  type DesktopIMessageStatus,
} from "./desktop-imessage";
import { desktopIMessageMessages } from "./desktop-imessage.messages";

const m = desktopIMessageMessages;
type T = ReturnType<typeof useT>;

const RUNTIME_ERROR = {
  download_failed: m.downloadFailed,
  checksum_mismatch: m.checksumMismatch,
  extract_failed: m.extractFailed,
  executable_missing: m.executableMissing,
} satisfies Record<NonNullable<DesktopIMessageStatus["runtimeError"]>, unknown>;

const BRIDGE_DETAIL = {
  signed_out: m.signedOut,
  no_another_me: m.noAnotherMe,
  error: m.unreachable,
} satisfies Partial<Record<DesktopIMessageStatus["bridge"], unknown>>;

const ERROR = {
  invalid_handle: m.invalidHandle,
  too_many_handles: m.tooManyHandles,
  failed: m.failed,
} satisfies Record<DesktopIMessageError, unknown>;

export interface IMessageStatusMeta {
  label?: string;
  pending?: boolean;
  tone: ChannelStatusTone;
  detail?: string;
}

export function iMessageStatusMeta(
  status: DesktopIMessageStatus,
  t: T,
): IMessageStatusMeta {
  if (!status.enabled) {
    return { tone: "neutral" };
  }
  switch (status.bridge) {
    case "running":
      // A bridge that runs only to receive a pairing code reaches nobody yet.
      return status.handles.length > 0
        ? { label: t(m.connected), tone: "success" }
        : { label: t(m.setupNeeded), tone: "warning" };
    case "starting":
      return { label: t(m.connecting), pending: true, tone: "info" };
    case "stopped":
      return { label: t(m.setupNeeded), tone: "warning" };
    case "error":
      return {
        label: t(m.statusAttention),
        tone: "danger",
        detail: t(BRIDGE_DETAIL.error),
      };
    case "signed_out":
    case "no_another_me":
      return {
        label: t(m.statusAttention),
        tone: "warning",
        detail: t(BRIDGE_DETAIL[status.bridge]),
      };
  }
}

// Standalone wrapper used by isolated tests and callers outside ChannelsSettingsPage.
export function DesktopIMessageCard() {
  const imessage = useDesktopIMessage();
  if (!imessage?.status) return null;
  return <DesktopIMessageDetail imessage={imessage} status={imessage.status} />;
}

type StepState = "done" | "now" | "later";

interface SetupStep {
  readonly done: boolean;
  readonly title: string;
  readonly detail?: string;
  readonly action?: ReactNode;
}

// The checks still to pass, one at a time: only the first open step offers
// its action, so the next thing to do is always clear.
function SetupSteps({ steps }: { steps: readonly SetupStep[] }) {
  const t = useT();
  const current = steps.findIndex((step) => !step.done);
  if (current === -1) return null;
  return (
    <ol aria-label={t(m.setup)} className="-mx-1">
      {steps.map((step, index) => {
        const state: StepState = step.done
          ? "done"
          : index === current
            ? "now"
            : "later";
        return (
          <li
            aria-current={state === "now" ? "step" : undefined}
            className={cn(
              "flex min-h-12 items-center gap-3 px-1 py-2",
              state === "later" && "opacity-50",
            )}
            key={step.title}
          >
            <span
              className={cn(
                "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold tabular-nums",
                state === "done" &&
                  "bg-[var(--app-status-success-surface)] text-app-success",
                state === "now" && "bg-foreground text-background",
                state === "later" && "bg-muted text-muted-foreground",
              )}
            >
              {state === "done" ? (
                <Icon icon={Tick02Icon} size={13} />
              ) : (
                index + 1
              )}
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium text-foreground">
                {step.title}
              </p>
              {state === "now" && step.detail ? (
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {step.detail}
                </p>
              ) : null}
            </div>
            {state === "now" && step.action ? (
              <div className="shrink-0">{step.action}</div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function setupSteps(
  status: DesktopIMessageStatus,
  imessage: DesktopIMessage,
  t: T,
): SetupStep[] {
  const automationDenied = status.messagesAutomation === "denied";
  return [
    {
      done: status.runtime === "ready",
      title: t(m.component),
      detail:
        status.runtime === "failed"
          ? t(RUNTIME_ERROR[status.runtimeError ?? "download_failed"])
          : undefined,
      action:
        status.runtime === "failed" ? (
          <Button
            onClick={() => {
              void imessage.act("retry_install");
            }}
            size="compact"
            tone="subtle"
          >
            {t(m.retry)}
          </Button>
        ) : (
          <Spinner size={14} />
        ),
    },
    {
      done: status.fullDisk === "granted",
      title: t(m.fullDisk),
      detail:
        status.fullDisk === "messagesNotSetUp"
          ? t(m.messagesNotSetUp)
          : undefined,
      action: (
        <Button
          onClick={() => {
            void imessage.act("open_full_disk_settings");
          }}
          size="compact"
          tone="subtle"
        >
          {t(m.openSettings)}
        </Button>
      ),
    },
    {
      done: status.messagesAutomation === "granted",
      title: t(m.controlMessages),
      action: (
        <Button
          onClick={() => {
            void imessage.act(
              automationDenied
                ? "open_automation_settings"
                : "request_automation",
            );
          }}
          size="compact"
          tone="subtle"
        >
          {t(automationDenied ? m.openSettings : m.allow)}
        </Button>
      ),
    },
    {
      done: status.iMessageSignedIn === "yes",
      title: t(m.signInAgentAccount),
    },
  ];
}

// Messages formats multi-address accounts with " · " between handles.
function splitAccountAddresses(account: string | undefined): string[] {
  if (!account) return [];
  return account
    .split(" · ")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

// Normalizes phone formatting characters (spaces, dashes, parens) so own-account
// comparison and sms: URIs stay consistent with E.164 handles.
function normalizeComparableAddress(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.includes("@")) return trimmed.toLowerCase();
  return trimmed.replace(/[\s().-]+/g, "").toLowerCase();
}

function formatSmsRecipient(address: string): string {
  const trimmed = address.trim();
  return trimmed.includes("@") ? trimmed : trimmed.replace(/[\s().-]+/g, "");
}

function isIMessageSetUp(status: DesktopIMessageStatus): boolean {
  return (
    status.runtime === "ready" &&
    status.fullDisk === "granted" &&
    status.messagesAutomation === "granted" &&
    status.iMessageSignedIn === "yes"
  );
}

// The person texts a one-time code from their iPhone: the QR opens Messages
// addressed to Another Me with the text filled in, and the Mac adds the
// handle it arrives from.
function PairingPanel({
  account,
  imessage,
  onAddManually,
  pairing,
}: {
  account: string;
  imessage: DesktopIMessage;
  onAddManually: () => void;
  pairing: DesktopIMessageStatus["pairing"];
}) {
  const t = useT();
  const [requested, setRequested] = useState(false);
  const mounted = useRef(true);
  // One code per visit, even when Strict Mode runs the effect twice.
  const asked = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (pairing || asked.current) return;
    asked.current = true;
    void imessage.act("start_pairing").finally(() => {
      if (mounted.current) setRequested(true);
    });
  }, [imessage, pairing]);

  // Messages lists every address of the account; any one reaches it.
  const recipient = splitAccountAddresses(account)[0] ?? account;
  const address = formatSmsRecipient(recipient);
  const link = pairing
    ? `sms:${address}&body=${encodeURIComponent(
        t(m.pairingText, { code: pairing.code }),
      )}`
    : undefined;
  return (
    <section className="flex flex-col items-center gap-5 text-center sm:flex-row sm:text-left">
      {link ? (
        <QrCodeGraphic
          className="size-40 shrink-0"
          label={t(m.qrAlt)}
          value={link}
        />
      ) : (
        <div className="grid size-40 shrink-0 place-items-center rounded-xl bg-muted">
          {requested ? (
            <Button
              onClick={() => {
                setRequested(false);
                void imessage.act("start_pairing").finally(() => {
                  if (mounted.current) setRequested(true);
                });
              }}
              size="compact"
              tone="subtle"
            >
              {t(m.refreshCode)}
            </Button>
          ) : (
            <Spinner size={16} />
          )}
        </div>
      )}
      <div className="min-w-0 flex-1">
        <p className="text-[15px] font-medium text-foreground">
          {t(m.pairingTitle)}
        </p>
        {pairing?.sameAppleId ? (
          <div className="mt-2">
            <FormFeedback tone="warning">
              <RichMessage
                message={m.pairingSameAppleId}
                tags={{
                  link: (text) => (
                    <OpenMessagesLink
                      onClick={() => void imessage.act("open_messages")}
                    >
                      {text}
                    </OpenMessagesLink>
                  ),
                }}
              />
            </FormFeedback>
          </div>
        ) : (
          <p className="mt-1 text-xs text-muted-foreground">
            {t(m.pairingAccount, { account: recipient })}
          </p>
        )}
        <Button
          className="mt-2 -ml-2.5"
          onClick={onAddManually}
          size="compact"
          tone="ghost"
        >
          {t(m.addManually)}
        </Button>
      </div>
    </section>
  );
}

function OpenMessagesLink({
  children,
  className,
  onClick,
}: {
  children: ReactNode;
  className?: string;
  onClick: () => void;
}) {
  return (
    <button
      className={cn(
        "rounded font-medium underline underline-offset-4 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      onClick={onClick}
      type="button"
    >
      {children}
    </button>
  );
}

// Explains, before anything is set up, why Messages on this Mac needs an
// Apple ID of Another Me's own and what that costs the person.
function IMessageIntroDialog({
  onCancel,
  onContinue,
  onOpenMessages,
}: {
  onCancel: () => void;
  onContinue: () => void;
  onOpenMessages: () => void;
}) {
  const t = useT();
  return (
    <ModalDialog
      description={
        <>
          <RichMessage
            message={m.introBody}
            tags={{
              link: (text) => (
                <OpenMessagesLink
                  className="text-foreground"
                  onClick={onOpenMessages}
                >
                  {text}
                </OpenMessagesLink>
              ),
            }}
          />
        </>
      }
      footer={
        <>
          <Button onClick={onCancel}>{t(commonMessages.cancel)}</Button>
          <Button data-autofocus="" onClick={onContinue} tone="primary">
            {t(m.continue)}
          </Button>
        </>
      }
      onClose={onCancel}
      size="sm"
      title={t(m.introTitle)}
    >
      {null}
    </ModalDialog>
  );
}

/** Dedicated iMessage channel detail view rendered inside Settings › Channels. */
export function DesktopIMessageDetail({
  defaultAdding = false,
  defaultOpen = false,
  imessage,
  status,
}: {
  /** Show the QR for one more sender right away, as the sidebar's plus asks. */
  defaultAdding?: boolean;
  defaultOpen?: boolean;
  imessage: DesktopIMessage;
  status: DesktopIMessageStatus;
}) {
  const t = useT();
  const [addOpen, setAddOpen] = useState(false);
  const [sendersAddOpen, setSendersAddOpen] = useState(false);
  if (addOpen && !status.enabled) {
    setAddOpen(false);
  }
  if (sendersAddOpen && !status.enabled) {
    setSendersAddOpen(false);
  }
  // Unfinished setup or pairing starts open, so the next step is in view.
  // Adding another sender applies only to someone who already has one; a
  // first pairing finishing must not start a second one.
  const [initialAdding] = useState(
    () => defaultAdding && status.enabled && status.handles.length > 0,
  );
  const [open, setOpen] = useState(
    () =>
      defaultOpen ||
      (status.enabled && (status.handles.length === 0 || !status.ready)),
  );
  const [prevDefaultOpen, setPrevDefaultOpen] = useState(defaultOpen);
  if (prevDefaultOpen !== defaultOpen) {
    setPrevDefaultOpen(defaultOpen);
    if (defaultOpen) setOpen(true);
  }
  const [introOpen, setIntroOpen] = useState(false);
  const statusMeta = iMessageStatusMeta(status, t);
  const activeAddOpen = (addOpen || sendersAddOpen) && status.enabled;
  const generalError =
    !activeAddOpen && imessage.error === "failed" ? t(ERROR.failed) : undefined;
  const handleError = imessage.error ? t(ERROR[imessage.error]) : undefined;
  const steps = setupSteps(status, imessage, t);
  const setUp = isIMessageSetUp(status);
  const account = status.iMessageAccount;
  const accountAddresses = new Set(
    splitAccountAddresses(account).map((entry) =>
      normalizeComparableAddress(entry),
    ),
  );
  const ownAccount = status.handles.some((handle) =>
    accountAddresses.has(normalizeComparableAddress(handle)),
  );

  const notice =
    statusMeta.detail || generalError || ownAccount ? (
      <div className="space-y-2">
        {ownAccount ? (
          <FormFeedback tone="danger">{t(m.ownAccount)}</FormFeedback>
        ) : null}
        {statusMeta.detail ? (
          <FormFeedback tone={statusMeta.tone === "danger" ? "danger" : "info"}>
            {statusMeta.detail}
          </FormFeedback>
        ) : null}
        {generalError ? (
          <FormFeedback tone="danger">{generalError}</FormFeedback>
        ) : null}
      </div>
    ) : undefined;

  function toggle() {
    if (status.enabled) {
      setOpen(false);
      void imessage.set({ enabled: false });
    } else if (status.handles.length === 0) setIntroOpen(true);
    else {
      setOpen(true);
      void imessage.set({ enabled: true });
    }
  }

  return (
    <>
      <ChannelCard
        enabled={status.enabled}
        expanded={open}
        icon={<ChannelBrandIcon channel="imessage" size={32} />}
        notice={notice}
        onToggle={toggle}
        onToggleExpanded={() => setOpen((current) => !current)}
        statusLabel={statusMeta.label}
        statusPending={statusMeta.pending}
        statusTone={statusMeta.tone}
        subtitle={status.enabled ? account : undefined}
        switchDisabled={imessage.pending}
        switchLabel={t(m.useIMessage)}
        title={t(m.label)}
      >
        {status.enabled && !setUp ? <SetupSteps steps={steps} /> : null}

        {status.enabled && setUp && status.handles.length === 0 ? (
          account ? (
            <PairingPanel
              account={account}
              imessage={imessage}
              onAddManually={() => setAddOpen(true)}
              pairing={status.pairing}
            />
          ) : (
            <Button
              className="self-start"
              onClick={() => setAddOpen(true)}
              size="compact"
              tone="subtle"
            >
              {t(m.addManually)}
            </Button>
          )
        ) : null}

        {status.enabled && status.handles.length > 0 ? (
          <IMessageSenders
            defaultAdding={initialAdding}
            imessage={imessage}
            onAddDialogOpenChange={setSendersAddOpen}
            showFailedError={false}
            status={status}
          />
        ) : null}
      </ChannelCard>

      {introOpen ? (
        <IMessageIntroDialog
          onCancel={() => setIntroOpen(false)}
          onOpenMessages={() => void imessage.act("open_messages")}
          onContinue={() => {
            setIntroOpen(false);
            setOpen(true);
            void imessage.set({ enabled: true });
          }}
        />
      ) : null}

      {addOpen && status.enabled ? (
        <IMessageAddHandleDialog
          error={handleError}
          handles={status.handles}
          imessage={imessage}
          onClose={() => setAddOpen(false)}
        />
      ) : null}
    </>
  );
}

/**
 * The handles that can text Another Me, each removable, and Add sender, which
 * shows a fresh QR for one more device inside Settings › Channels › iMessage.
 */
function IMessageSenders({
  defaultAdding = false,
  imessage,
  onAddDialogOpenChange,
  showFailedError = true,
  status,
}: {
  defaultAdding?: boolean;
  imessage: DesktopIMessage;
  onAddDialogOpenChange?: (open: boolean) => void;
  showFailedError?: boolean;
  status: DesktopIMessageStatus;
}) {
  const t = useT();
  const account = status.iMessageAccount;
  const canPair = Boolean(account) && isIMessageSetUp(status);
  const [addOpen, setAddOpen] = useState(false);
  if (addOpen && !status.enabled) {
    setAddOpen(false);
  }
  const activeAddOpen = addOpen && status.enabled;
  useEffect(() => {
    onAddDialogOpenChange?.(activeAddOpen);
    return () => {
      onAddDialogOpenChange?.(false);
    };
  }, [activeAddOpen, onAddDialogOpenChange]);
  const [adding, setAdding] = useState(defaultAdding);
  // A new handle ends adding; the QR folds back into the list.
  const [handleCount, setHandleCount] = useState(status.handles.length);
  if (handleCount !== status.handles.length) {
    setHandleCount(status.handles.length);
    if (status.handles.length > handleCount) setAdding(false);
  }
  const handleError = imessage.error ? t(ERROR[imessage.error]) : undefined;
  return (
    <>
      <section aria-label={t(m.handlesLabel)}>
        <h2 className="mb-1 text-xs font-medium text-muted-foreground">
          {t(m.handlesLabel)}
        </h2>
        {showFailedError && !activeAddOpen && imessage.error === "failed" ? (
          <div className="mb-2">
            <FormFeedback tone="danger">{t(ERROR.failed)}</FormFeedback>
          </div>
        ) : null}
        <ul className="-mx-1">
          {status.handles.map((handle) => (
            <li
              className="flex min-h-10 items-center justify-between gap-3 px-1"
              key={handle}
            >
              <span className="min-w-0 truncate text-sm text-foreground">
                {handle}
              </span>
              <Button
                aria-label={t(m.removeHandle, { handle })}
                data-voice-risk="never"
                disabled={imessage.pending}
                onClick={() =>
                  void imessage.set({
                    handles: status.handles.filter((item) => item !== handle),
                  })
                }
                size="compactIcon"
                tone="ghost"
              >
                <Icon icon={Cancel01Icon} size={13} />
              </Button>
            </li>
          ))}
        </ul>
        {adding && canPair && account ? (
          <div className="mt-3">
            <PairingPanel
              account={account}
              imessage={imessage}
              onAddManually={() => setAddOpen(true)}
              pairing={status.pairing}
            />
          </div>
        ) : (
          <Button
            className="mt-1 -ml-2.5"
            data-voice-risk="never"
            onClick={() => (canPair ? setAdding(true) : setAddOpen(true))}
            size="compact"
            tone="ghost"
          >
            <Icon icon={Add01Icon} size={13} />
            {t(m.addSender)}
          </Button>
        )}
      </section>
      {activeAddOpen ? (
        <IMessageAddHandleDialog
          error={handleError}
          handles={status.handles}
          imessage={imessage}
          onClose={() => setAddOpen(false)}
        />
      ) : null}
    </>
  );
}

function IMessageAddHandleDialog({
  error,
  handles,
  imessage,
  onClose,
}: {
  error?: string;
  handles: readonly string[];
  imessage: DesktopIMessage;
  onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const hasDraft = Boolean(draft.trim());
  const mountedRef = useRef(true);
  const clearErrorRef = useRef(imessage.clearError);
  useEffect(() => {
    clearErrorRef.current = imessage.clearError;
  }, [imessage.clearError]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearErrorRef.current();
    };
  }, []);

  function handleClose() {
    imessage.clearError();
    onClose();
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    if (!hasDraft || imessage.pending) return;
    if (
      (await imessage.set({ handles: [...handles, draft] })) &&
      mountedRef.current
    ) {
      handleClose();
    }
  }

  return (
    <ModalDialog
      closeOnBackdrop
      description={t(m.handlesHint)}
      onClose={handleClose}
      size="sm"
      title={t(m.addNumber)}
    >
      <form
        className="space-y-2 px-5 pt-2 pb-5"
        onSubmit={(event) => void add(event)}
      >
        <div className="flex items-center gap-2">
          <input
            aria-label={t(m.handleInput)}
            className="h-9 min-w-0 flex-1 rounded-md border border-border bg-background px-3 text-sm text-foreground placeholder:text-app-placeholder transition-colors focus:border-foreground/25 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-autofocus=""
            onChange={(event) => {
              if (error) imessage.clearError();
              setDraft(event.target.value);
            }}
            placeholder={t(m.handlePlaceholder)}
            value={draft}
          />
          <Button
            disabled={imessage.pending || !hasDraft}
            size="compact"
            tone={hasDraft ? "primary" : "subtle"}
            type="submit"
          >
            {t(m.add)}
          </Button>
        </div>
        {error ? (
          <p className="text-xs text-app-danger" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </ModalDialog>
  );
}
