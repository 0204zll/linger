import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useQuery } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { HeaderAlertNotice } from "@/components/ui/header-alert-notice";
import { appNames } from "@/features/local-computer/computer-readiness";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { anotherMeQueryOptions } from "../room-queries";
import {
  dismissBackgroundFailure,
  readDismissedBackgroundFailure,
  subscribeChatNoticeDismissals,
} from "./chat-notice-dismissal";
import { chatMessages as m } from "./chat.messages";

type BackgroundFailureReason =
  components["schemas"]["AnotherMeBackgroundFailureReason"];

function backgroundFailureText(
  t: Translate,
  reason: BackgroundFailureReason,
  app?: string,
): string {
  switch (reason) {
    case "runtime_incompatible":
      return app
        ? t(m.backgroundFailedIncompatibleNamed, { app })
        : t(m.backgroundFailedIncompatible);
    case "runtime_auth_required":
      return app
        ? t(m.backgroundFailedSignInNamed, { app })
        : t(m.backgroundFailedSignIn);
    case "runtime_unavailable":
      return app
        ? t(m.backgroundFailedRuntimeUnavailableNamed, { app })
        : t(m.backgroundFailedRuntimeUnavailable);
    default:
      return t(m.backgroundFailedUnknown);
  }
}

/** Collapsed header indicator in the Another Me Chat while background model
 * calls keep failing (three or more in a row). Reveals the explanation, a link
 * to Settings › Computers, and a persisted dismiss action on hover, focus, or
 * click. */
export function AnotherMeBackgroundFailureBanner({
  client,
  roomId,
  runtimeType,
  tenantId,
}: {
  client: TeamHubClient;
  roomId: string;
  runtimeType?: TeamHubLocalRuntimeType;
  tenantId: string;
}) {
  const t = useT();
  const { data } = useQuery(anotherMeQueryOptions(client, tenantId));
  const failure =
    data?.room_id === roomId ? data.background_failure : undefined;
  const dismissedReason = useSyncExternalStore(
    subscribeChatNoticeDismissals,
    () => readDismissedBackgroundFailure(tenantId, roomId),
    () => undefined,
  );

  if (!failure || dismissedReason === failure.reason) return null;
  const app = runtimeType ? appNames[runtimeType] : undefined;
  const text = backgroundFailureText(t, failure.reason, app);
  return (
    <HeaderAlertNotice
      action={{
        label: t(m.openComputerSettings),
        to: `/t/${encodeURIComponent(tenantId)}/settings/computers`,
      }}
      dismissLabel={t(m.dismissBackgroundFailureNotice)}
      key={`${tenantId}:${roomId}`}
      onDismiss={() =>
        dismissBackgroundFailure(tenantId, roomId, failure.reason)
      }
      text={text}
    />
  );
}
