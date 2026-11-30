import { AlertCircleIcon, Cancel01Icon } from "@hugeicons/core-free-icons";
import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { useQuery } from "@tanstack/react-query";
import { useState, useSyncExternalStore } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { appNames } from "@/features/local-computer/computer-readiness";
import type { TeamHubLocalRuntimeType } from "@/features/teamhub/teamhub-types";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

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
  const [open, setOpen] = useState(false);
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
    <div
      className="relative shrink-0"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false);
        }
      }}
      onFocus={() => setOpen(true)}
      onPointerEnter={() => setOpen(true)}
      onPointerLeave={() => setOpen(false)}
    >
      <Button
        aria-expanded={open}
        aria-label={text}
        className="!rounded-lg border-0 text-app-danger"
        onClick={() => setOpen((current) => !current)}
        size="compactIcon"
        tone="ghost"
        type="button"
      >
        <Icon icon={AlertCircleIcon} size={16} />
      </Button>
      {open ? (
        <div className="absolute top-full right-0 z-30 pt-1.5">
          <div
            className="flex w-72 items-start gap-2 rounded-xl bg-app-surface px-3 py-2.5 text-xs text-app-ink shadow-lg"
            role="alert"
          >
            <span
              aria-hidden="true"
              className="mt-1.5 size-1.5 shrink-0 rounded-full bg-app-danger"
            />
            <div className="min-w-0 flex-1 leading-5">
              <p>{text}</p>
              <Link
                className="mt-1 inline-block font-medium text-app-link underline-offset-2 hover:underline"
                onClick={() => setOpen(false)}
                to={`/t/${encodeURIComponent(tenantId)}/settings/computers`}
              >
                {t(m.openComputerSettings)}
              </Link>
            </div>
            <Button
              aria-label={t(m.dismissBackgroundFailureNotice)}
              className="-mt-0.5 -mr-1 size-7 shrink-0 text-app-subtle hover:text-app-ink"
              data-voice-close=""
              onClick={() => {
                setOpen(false);
                dismissBackgroundFailure(tenantId, roomId, failure.reason);
              }}
              size="compactIcon"
              title={t(m.dismissBackgroundFailureNotice)}
              tone="ghost"
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
