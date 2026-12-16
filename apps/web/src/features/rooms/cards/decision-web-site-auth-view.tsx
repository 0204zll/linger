import {
  Cancel01Icon,
  Clock01Icon,
  Globe02Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon, type IconSvgElement } from "@/components/ui/icon";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import { CardActions, CardError, CardRow } from "./approval-card-parts";
import { decisionCardHeading } from "./card-prompts";
import { CardBox, CardDone, type ReceiptTone } from "./card-shell";
import { cardsMessages as m } from "./cards.messages";
import type { DecisionMessageCard } from "./decision-card";
import type { RoomCardDecision } from "./room-message-card-contract";

/**
 * Asks the Human to authorize one Agent to read pages on a registrable site
 * domain using the Human's signed-in local browser (background zero-CDP
 * window). Supports "Allow once (1 hour)", "Always for <domain>", and "Deny".
 */
export function WebSiteAuthDecision({
  card,
  currentActorId,
  messageId,
  onDecision,
}: {
  card: DecisionMessageCard;
  currentActorId?: string;
  messageId: string;
  onDecision: (decision: RoomCardDecision) => Promise<void> | void;
}) {
  const t = useT();
  const [now] = useState(Date.now);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const view = card.web_site_auth;
  if (!view) return null;

  const owner = currentActorId === card.decision_owner.id;
  const lapsed =
    card.expires_at !== undefined && Date.parse(card.expires_at) <= now;
  const pending = card.status === "pending" && !lapsed;

  async function decide(
    decision: "approve" | "deny",
    approvalScope?: "once" | "always",
  ) {
    setBusy(true);
    setError("");
    try {
      await onDecision({
        approvalScope,
        decision,
        expectedVersion: card.version,
        messageId,
        requestId: card.decision_id,
      });
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t(m.cardDecisionFailed),
      );
    } finally {
      setBusy(false);
    }
  }

  const result = pending
    ? null
    : siteAuthResult(card, lapsed, view.site_domain, t);

  return (
    <CardBox
      heading={decisionCardHeading(card, t)}
      label={t(m.labelWebSiteAuth)}
    >
      <CardRow
        detail={formatUrlPreview(view.url)}
        icon={<Icon icon={Globe02Icon} size={16} />}
        title={view.site_domain}
      />
      {result ? (
        <CardDone icon={result.icon} text={result.text} tone={result.tone} />
      ) : owner ? (
        <>
          <p className="px-2 pb-2 text-xs text-app-muted">
            {t(m.webSiteAuthDetail)}
          </p>
          <CardActions>
            <div
              aria-label={t(m.approvalActions)}
              className="flex flex-wrap gap-2"
              role="group"
            >
              <Button
                data-voice-risk="confirm"
                disabled={busy}
                onClick={() => void decide("approve", "once")}
                size="large"
                tone="primary"
              >
                {t(m.allowSiteOnce)}
              </Button>
              <Button
                data-voice-risk="confirm"
                disabled={busy}
                onClick={() => void decide("approve", "always")}
                size="large"
                tone="secondary"
              >
                {t(m.alwaysAllowSite, { site: view.site_domain })}
              </Button>
              <Button
                data-voice-risk="confirm"
                disabled={busy}
                onClick={() => void decide("deny")}
                size="large"
                tone="subtle"
              >
                {t(m.deny)}
              </Button>
            </div>
          </CardActions>
        </>
      ) : null}
      {error ? <CardError>{error}</CardError> : null}
    </CardBox>
  );
}

function formatUrlPreview(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    const combined = `${parsed.host}${path}`;
    return combined.length > 80 ? `${combined.slice(0, 77)}…` : combined;
  } catch {
    return rawUrl;
  }
}

function siteAuthResult(
  card: DecisionMessageCard,
  lapsed: boolean,
  siteDomain: string,
  t: Translate,
): { icon: IconSvgElement; text: string; tone: ReceiptTone } {
  if (card.status === "answered" && card.answer?.decision === "approve") {
    return {
      icon: Tick02Icon,
      text:
        card.answer.approval_scope === "always"
          ? t(m.webSiteAuthAlwaysAllowed, { site: siteDomain })
          : t(m.webSiteAuthAllowedOnce, { site: siteDomain }),
      tone: "success",
    };
  }
  if (card.status === "denied") {
    return { icon: Cancel01Icon, text: t(m.notAllowed), tone: "muted" };
  }
  if (card.status === "expired" || lapsed) {
    return { icon: Clock01Icon, text: t(m.expired), tone: "muted" };
  }
  return { icon: Cancel01Icon, text: t(m.notCompleted), tone: "muted" };
}
