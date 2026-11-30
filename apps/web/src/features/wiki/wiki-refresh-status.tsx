import { useSyncExternalStore } from "react";

import { HeaderAlertNotice } from "@/components/ui/header-alert-notice";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";

import type {
  WikiRefreshFailureReason,
  WikiRefreshStatus,
} from "./wiki-refresh";
import {
  dismissWikiRefreshFailure,
  readDismissedWikiRefreshFailure,
  subscribeWikiRefreshDismissals,
} from "./wiki-refresh-dismissal";
import { WikiWorkingLine } from "./wiki-working-card";
import { wikiMessages as m } from "./wiki.messages";

const actionableFailureMessages: Record<
  WikiRefreshFailureReason,
  Message<string>
> = {
  computer_offline: m.updatePausedComputerOffline,
  runtime_auth_required: m.updatePausedSignIn,
  runtime_incompatible: m.updatePausedIncompatible,
  runtime_unavailable: m.updatePausedRuntimeUnavailable,
};

function isActionableReason(
  reason: WikiRefreshFailureReason | undefined,
): reason is WikiRefreshFailureReason {
  return Boolean(reason && Object.hasOwn(actionableFailureMessages, reason));
}

interface WikiRefreshBannerProps extends Pick<WikiRefreshStatus, "refreshing"> {
  agentActorId?: string;
}

/** One quiet working line shown above Wiki content while a refresh writes pages. */
export function WikiRefreshBanner({
  agentActorId,
  refreshing,
}: WikiRefreshBannerProps) {
  const t = useT();
  if (!refreshing) return null;
  return (
    <WikiWorkingLine
      actorId={agentActorId}
      className="mb-6"
      text={t(m.writingWiki)}
    />
  );
}

interface WikiRefreshFailureNoticeProps extends Pick<
  WikiRefreshStatus,
  | "failed"
  | "failureReason"
  | "hasPublishedWiki"
  | "latestRefreshId"
  | "refreshing"
> {
  className?: string;
  tenantId: string;
}

/**
 * Collapsed header indicator for a failed Wiki refresh, sharing the same alert
 * icon, popover card, and dismissal behavior as the Another Me Chat indicator.
 * Transient or unknown failures stay silent when a published Wiki already
 * exists.
 */
export function WikiRefreshFailureNotice({
  className,
  failed,
  failureReason,
  hasPublishedWiki,
  latestRefreshId,
  refreshing,
  tenantId,
}: WikiRefreshFailureNoticeProps) {
  const t = useT();
  const dismissedSignature = useSyncExternalStore(
    subscribeWikiRefreshDismissals,
    () => readDismissedWikiRefreshFailure(tenantId),
    () => undefined,
  );

  if (refreshing || !failed) return null;
  const actionable = isActionableReason(failureReason);
  if (!actionable && hasPublishedWiki) return null;

  const signature = `${latestRefreshId ?? ""}:${actionable ? failureReason : "generic"}`;
  if (dismissedSignature === signature) return null;

  const text = t(
    actionable ? actionableFailureMessages[failureReason] : m.updatePaused,
  );

  return (
    <HeaderAlertNotice
      action={
        actionable
          ? {
              label: t(m.openComputerSettings),
              to: `/t/${encodeURIComponent(tenantId)}/settings/computers`,
            }
          : undefined
      }
      className={className}
      dismissLabel={t(m.dismissUpdateNotice)}
      key={`${tenantId}:${signature}`}
      onDismiss={() => dismissWikiRefreshFailure(tenantId, signature)}
      text={text}
    />
  );
}
