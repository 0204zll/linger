import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";

import {
  runtimeStoppedEvent,
  type RuntimeActivityPresentation,
} from "./runtime-presentation-events";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

const activityOutcomeMessages = {
  canceled: m.outcomeCanceled,
  declined: m.outcomeDeclined,
  failed: m.outcomeFailed,
};

export function isAbnormalActivityOutcome(
  outcome: RuntimeActivityPresentation["outcome"],
): outcome is keyof typeof activityOutcomeMessages {
  return (
    outcome !== undefined && Object.hasOwn(activityOutcomeMessages, outcome)
  );
}

export function runtimeActivityOutcomeLabel(
  t: Translate,
  outcome: keyof typeof activityOutcomeMessages,
) {
  return t(activityOutcomeMessages[outcome]);
}

/** A pending card belongs to this Run only if the Agent posted it during or after the Run started. */
export function isRunWaitingOnDecision(
  runStatus: TeamHubRunStatus,
  records: readonly TeamHubRuntimePresentationEventRecord[] | undefined,
  waitingDecisionSince: ReadonlyMap<string, string> | undefined,
) {
  const cardAt = waitingDecisionSince?.get(runStatus.agent.id);
  if (!cardAt || !(Date.parse(cardAt) >= Date.parse(runStatus.created_at)))
    return false;
  const stopped = runtimeStoppedEvent(records);
  return stopped
    ? stopped.outcome === "failed"
    : runStatus.status === "aborted";
}

export function runtimeQueueLabel(t: Translate, queueAhead?: number) {
  return queueAhead && queueAhead > 0
    ? t(m.queuedAhead, { count: queueAhead })
    : t(m.starting);
}

export function runtimeQueuedStatusLabel(t: Translate, queueAhead?: number) {
  return queueAhead && queueAhead > 0
    ? t(m.queuedAhead, { count: queueAhead })
    : t(m.taskStatusQueued);
}

export function runtimeBackgroundLabel(
  t: Translate,
  {
    visibility_kind,
    visibility_title,
  }: Pick<TeamHubRunStatus, "visibility_kind" | "visibility_title">,
) {
  switch (visibility_kind) {
    case "background_callback": {
      const title = visibility_title?.trim();
      return title
        ? t(m.backgroundCallbackWithTitle, { title })
        : t(m.backgroundCallback);
    }
    case "background_check":
      return t(m.backgroundCheck);
    case "background_proactive":
      return t(m.backgroundProactive);
    case "background_routine":
      return t(m.backgroundRoutine);
    default:
      return t(m.backgroundGeneric);
  }
}

export function runtimeFollowUpWarning(t: Translate, reason: string) {
  return t(
    /[.!?\u3002\uff01\uff1f]$/.test(reason)
      ? m.stoppedFollowUpUnconfirmed
      : m.stoppedFollowUpUnconfirmedAfterLabel,
    { reason },
  );
}
