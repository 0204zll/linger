import {
  Cancel01Icon,
  Clock01Icon,
  ComputerIcon,
  Cursor01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import {
  actOnComputerPermission,
  type ComputerPermissionAction,
  computerPermissionsQueryKey,
  computerPermissionsQueryOptions,
  type ComputerPermissionStatus,
} from "@/features/local-computer/computer-permissions-api";
import {
  desktopPermissions,
  type DesktopPermissionStep,
  useDesktopComputer,
} from "@/features/local-computer/desktop-computer";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import { CardError } from "./approval-card-parts";
import { receiptToneClass, type ReceiptTone } from "./card-shell";
import { cardsMessages } from "./cards.messages";
import type { DecisionMessageCard } from "./decision-card";

type Subject = ComputerPermissionAction["subject"];
type PermissionId = NonNullable<ComputerPermissionAction["permission"]>;
type Entry =
  ComputerPermissionStatus["subjects"][number]["permissions"][number];
type CardState = "waiting" | "relaunch" | "granted" | "declined" | "expired";
type FinishedState = Extract<CardState, "granted" | "declined" | "expired">;

// The app's name as System Settings lists it, so the owner finds its switch.
const subjectNames: Record<Subject, string> = {
  linger: "Linger",
  computer_use: "CuaDriver",
};
const permissionCopy: Record<
  PermissionId,
  {
    icon: IconSvgElement;
    label: Message<string>;
    purpose: (typeof cardsMessages)[
      | "permissionAccessibilityPurpose"
      | "permissionScreenRecordingPurpose"];
  }
> = {
  accessibility: {
    icon: Cursor01Icon,
    label: cardsMessages.permissionAccessibility,
    purpose: cardsMessages.permissionAccessibilityPurpose,
  },
  screen_recording: {
    icon: ComputerIcon,
    label: cardsMessages.permissionScreenRecording,
    purpose: cardsMessages.permissionScreenRecordingPurpose,
  },
};
const finishedCopy: Record<
  FinishedState,
  { icon: IconSvgElement; text: Message<string>; tone: ReceiptTone }
> = {
  declined: { icon: Cancel01Icon, text: cardsMessages.declined, tone: "muted" },
  expired: { icon: Clock01Icon, text: cardsMessages.expired, tone: "muted" },
  granted: { icon: Tick02Icon, text: cardsMessages.granted, tone: "success" },
};

function cardState(
  card: DecisionMessageCard,
  entries: readonly Entry[],
  now: number,
): CardState {
  if (card.status === "answered") return "granted";
  if (card.status === "denied") return "declined";
  if (
    card.status === "expired" ||
    (card.expires_at !== undefined && Date.parse(card.expires_at) <= now)
  )
    return "expired";
  return entries.some((entry) => entry.relaunch_required)
    ? "relaunch"
    : "waiting";
}

/** The one step that moves a permission forward, or none once granted. */
function nextAction(
  subject: Subject,
  entry: Entry,
  settingsOpened: boolean,
): { action: ComputerPermissionAction; label: Message<string> } | undefined {
  if (entry.state === "granted") return undefined;
  if (entry.relaunch_required && subject === "linger")
    return {
      action: { action: "relaunch", subject },
      label: cardsMessages.relaunchLinger,
    };
  // CuaDriver caches its Screen Recording denial. Once the owner has opened
  // its Settings pane, a relaunch is the step that picks up a grant made
  // there.
  if (
    subject === "computer_use" &&
    entry.id === "screen_recording" &&
    entry.state === "denied" &&
    settingsOpened
  )
    return {
      action: { action: "relaunch", subject },
      label: cardsMessages.relaunchCuaDriver,
    };
  if (entry.prompt === "available" && entry.state === "not_determined")
    return {
      action: { action: "prompt", subject, permission: entry.id },
      label: cardsMessages.allow,
    };
  return {
    action: { action: "open_settings", subject, permission: entry.id },
    label: cardsMessages.openSettings,
  };
}

/** The step as the desktop app can take it on its own Mac, if it can. */
function desktopStep(
  action: ComputerPermissionAction,
): DesktopPermissionStep | undefined {
  const { permission } = action;
  if (action.action === "relaunch")
    return action.subject === "linger"
      ? { action: "relaunch", subject: "linger" }
      : undefined;
  if (!permission) return undefined;
  if (action.action === "open_settings")
    return { action: "open_settings", subject: action.subject, permission };
  return action.subject === "linger"
    ? { action: "prompt", subject: "linger", permission }
    : undefined;
}

/**
 * Asks the owner of an Agent's Local Computer to grant macOS privacy
 * permissions, one small card per permission with the one step that moves it
 * forward. The steps run on that Mac wherever the owner clicks: the desktop
 * app running the Computer takes its own steps over IPC, and every other page
 * sends them through TeamHub to the Computer's daemon. Nothing here answers
 * the card: TeamHub answers it once a permission read sees everything
 * granted, which wakes the Agent.
 */
export function ComputerPermissionDecision({
  card,
  currentActorId,
  tenantId,
}: {
  card: DecisionMessageCard;
  currentActorId?: string;
  tenantId: string;
}) {
  const view = card.computer_permission;
  const computerId = view?.computer_id ?? "";
  const subject: Subject = view?.subject ?? "linger";
  const requested = view?.permissions ?? [];
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const desktop = useDesktopComputer();
  const [now] = useState(Date.now);
  const [error, setError] = useState("");
  // Opening CuaDriver's Settings pane only makes sense once; after it, the
  // useful step is the relaunch that sees the grant the owner made.
  const [settingsOpened, setSettingsOpened] = useState(false);
  const owner = currentActorId === card.decision_owner.id;
  const pending = card.status === "pending";
  const local =
    Boolean(computerId) && desktop?.status?.computerId === computerId;
  const interactive = owner && pending && Boolean(computerId);

  // Each read also lets TeamHub settle the card, so it polls on every page.
  const status = useQuery({
    ...computerPermissionsQueryOptions(client, tenantId, computerId, true),
    enabled: interactive,
  });
  const act = useMutation({
    mutationFn: async (action: ComputerPermissionAction) => {
      const ipc = local ? desktopPermissions() : undefined;
      const step = ipc ? desktopStep(action) : undefined;
      if (!ipc || !step)
        return actOnComputerPermission(client, tenantId, computerId, action);
      await ipc.act(step);
      return undefined;
    },
    onError: (cause) =>
      setError(
        cause instanceof Error
          ? cause.message
          : translate(cardsMessages.stepDidNotRun),
      ),
    onMutate: () => setError(""),
    onSuccess: (next, action) => {
      if (
        action.action === "open_settings" &&
        action.subject === "computer_use" &&
        action.permission === "screen_recording"
      )
        setSettingsOpened(true);
      // A relaunch is the end of that Settings detour: if it did not pick up
      // the grant, the owner can open the pane again.
      if (action.action === "relaunch" && action.subject === "computer_use")
        setSettingsOpened(false);
      const key = computerPermissionsQueryKey(tenantId, computerId);
      if (next) queryClient.setQueryData(key, next);
      else void queryClient.invalidateQueries({ queryKey: key });
    },
  });
  const offline =
    status.error instanceof TeamHubError &&
    status.error.code === "LOCAL_COMPUTER_OFFLINE";
  const statusError =
    status.error && !offline
      ? status.error instanceof Error
        ? status.error.message
        : t(cardsMessages.permissionsUnreadable)
      : "";

  const liveEntries = interactive
    ? (status.data?.subjects.find((item) => item.subject === subject)
        ?.permissions ?? [])
    : [];
  const rows = requested.map((id) => ({
    id,
    entry: liveEntries.find((entry) => entry.id === id),
  }));
  const state = cardState(
    card,
    rows.flatMap(({ entry }) => (entry ? [entry] : [])),
    now,
  );
  const finished =
    state === "granted" || state === "declined" || state === "expired"
      ? finishedCopy[state]
      : null;
  const name = subjectNames[subject];

  return (
    <>
      <div
        aria-label={t(cardsMessages.labelSystemPermission)}
        className="mt-1.5 flex flex-wrap gap-2 [--chat-card-width:360px]"
        role="group"
      >
        {rows.map(({ id, entry }) => {
          const copy = permissionCopy[id];
          const step =
            entry && interactive
              ? nextAction(subject, entry, settingsOpened)
              : undefined;
          const receipt =
            finished ??
            (entry?.state === "granted" ? finishedCopy.granted : null);
          return (
            <section
              aria-label={t(copy.label)}
              className="card-box flex flex-col gap-4"
              key={id}
            >
              <div className="flex min-w-0 items-center gap-3">
                <span className="flex size-11 shrink-0 items-center justify-center rounded-[10px] bg-secondary text-app-ink">
                  <Icon icon={copy.icon} size={22} />
                </span>
                <div className="min-w-0">
                  <h3 className="truncate text-sm font-semibold text-app-ink">
                    {t(copy.label)}
                  </h3>
                  <p className="[overflow-wrap:anywhere] text-xs text-app-muted">
                    {t(copy.purpose, { name })}
                  </p>
                </div>
              </div>
              {receipt ? (
                <p
                  className={`flex h-9 items-center justify-center gap-1.5 text-sm font-medium ${receiptToneClass[receipt.tone]}`}
                >
                  <Icon className="shrink-0" icon={receipt.icon} size={14} />
                  {t(receipt.text)}
                </p>
              ) : step ? (
                <Button
                  className="w-full"
                  disabled={act.isPending}
                  onClick={() => act.mutate(step.action)}
                  size="large"
                  tone="subtle"
                >
                  {t(step.label)}
                </Button>
              ) : null}
            </section>
          );
        })}
      </div>
      {interactive && offline ? (
        <p className="mt-1.5 text-xs text-app-muted">
          {t(cardsMessages.openLingerOnThatMac)}
        </p>
      ) : null}
      {error || statusError ? (
        <div className="mt-1.5">
          <CardError>{error || statusError}</CardError>
        </div>
      ) : null}
    </>
  );
}
