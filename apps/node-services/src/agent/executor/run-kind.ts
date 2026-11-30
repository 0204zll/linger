import { isRecord } from "@linger/service-kit";
import { runPriorities, type RunKind } from "../../model-tasks.js";
import type { ExecutionContextRef } from "./context-ref.js";
import type { Message, RunVisibilityKind } from "./types.js";

/** The fields of one queued Inbox Message that say what it is. */
interface QueuedMessageOrigin {
  readonly authorType?: string;
  readonly messageKind?: string;
  readonly firedRoutine?: boolean;
  /** A Human acted through this hidden Message and waits for the answer. */
  readonly humanWaiting?: boolean;
}

function messageRunKind(origin: QueuedMessageOrigin): RunKind {
  if (origin.messageKind === "agent_runtime") {
    if (origin.humanWaiting) return "chat";
    return origin.firedRoutine ? "routine" : "proactive";
  }
  if (origin.messageKind === "task_terminal_notice") return "task_callback";
  return origin.authorType === "agent" ? "agent_message" : "chat";
}

/**
 * Whether TeamHub queued this input from a Task's callback Inbox: the Task's
 * private report to the Agent that created it.
 */
export function isTaskCallbackInput(message: Message): boolean {
  const notification = (message as unknown as Record<string, unknown>)
    .acceptedNotification;
  return (
    isRecord(notification) &&
    typeof notification.inboxId === "string" &&
    notification.inboxId.startsWith("taskmeta:")
  );
}

function inputRunKinds(message: Message): readonly RunKind[] {
  const notification = (message as unknown as Record<string, unknown>)
    .acceptedNotification;
  // Only a feature's follow-up turn has no Inbox notification in a Meta Context.
  if (!isRecord(notification)) return ["follow_up"];
  if (isTaskCallbackInput(message)) return ["task_callback"];
  return Array.isArray(notification.messages)
    ? (notification.messages as readonly QueuedMessageOrigin[]).map(
        messageRunKind,
      )
    : ["chat"];
}

const kindOrder = Object.keys(runPriorities) as RunKind[];

function highestKind(kinds: readonly RunKind[]): RunKind {
  return kinds.length
    ? kinds.reduce((best, kind) =>
        (runPriorities[kind] - runPriorities[best] ||
          kindOrder.indexOf(kind) - kindOrder.indexOf(best)) < 0
          ? kind
          : best,
      )
    : "follow_up";
}

export function runKind(
  ref: ExecutionContextRef | undefined,
  messages: readonly Message[],
): RunKind {
  if (ref?.kind === "document") return "document";
  if (ref?.kind === "alter_ego") return "task";
  return highestKind(messages.flatMap(inputRunKinds));
}

const visibilityRank: Readonly<Record<RunVisibilityKind, number>> = {
  foreground: 6,
  starting: 5,
  background_callback: 4,
  background_check: 3,
  background_proactive: 2,
  background_routine: 1,
};

function messageVisibilityKind(message: Message): RunVisibilityKind {
  if (message.visibilityKind) return message.visibilityKind;
  const kinds = inputRunKinds(message);
  const highest = highestKind(kinds);
  switch (highest) {
    case "task_callback":
      return "background_callback";
    case "proactive":
      return "background_proactive";
    case "routine":
      return "background_routine";
    case "follow_up":
      return message.sourceInboxIds?.length ? "starting" : "background_check";
    default:
      return "starting";
  }
}

/**
 * Classifies a claimed Meta Run's initial dock visibility before provider readiness.
 * Returns undefined for non-Meta contexts (`alter_ego`, `document`), which do not
 * surface in Room activity docks.
 */
export function runVisibilityKind(
  ref: ExecutionContextRef | undefined,
  messages: readonly Message[],
): RunVisibilityKind | undefined {
  if (ref?.kind !== "meta") return undefined;
  let best: RunVisibilityKind = "starting";
  let bestRank = 0;
  for (const message of messages) {
    const candidate = messageVisibilityKind(message);
    const rank = visibilityRank[candidate];
    if (rank > bestRank) {
      best = candidate;
      bestRank = rank;
    }
  }
  return best;
}
