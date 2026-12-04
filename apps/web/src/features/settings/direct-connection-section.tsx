import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { StatusDot } from "@/features/local-computer/computer-row";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { relayNodesQueryOptions } from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";

/**
 * Direct-connection routes this computer advertises to paired phones: local
 * Wi-Fi (RFC 1918) and Tailscale (RFC 6598 100.64.0.0/10). Shares the
 * `/v0/mobile/relays` query with RelayNodesSection so no extra poll runs.
 */
export function DirectConnectionSection() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const nodes = useQuery(relayNodesQueryOptions(client));
  const [guideOpen, setGuideOpen] = useState(false);

  if (
    !nodes.data ||
    (nodes.data.lan_addresses === undefined &&
      nodes.data.tailscale_addresses === undefined)
  ) {
    return null;
  }

  const lanAddresses = nodes.data.lan_addresses ?? [];
  const tailscaleAddresses = nodes.data.tailscale_addresses ?? [];
  const tailscaleReady = tailscaleAddresses.length > 0;

  return (
    <section
      aria-labelledby="direct-connection-title"
      className="flex flex-col gap-3"
    >
      <div className="flex flex-col gap-1">
        <h2
          className="text-sm font-medium text-foreground"
          id="direct-connection-title"
        >
          {t(m.directTitle)}
        </h2>
        <p className="text-sm text-muted-foreground">
          {t(m.directDescription)}
        </p>
      </div>

      <ul
        aria-label={t(m.directTitle)}
        className="divide-y divide-border rounded-2xl border border-border bg-background"
      >
        <li className="flex items-center gap-3 px-6 py-4">
          <div className="min-w-0 flex-1">
            <p className="text-sm text-foreground">{t(m.directLanTitle)}</p>
            <p className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
              <StatusDot
                tone={lanAddresses.length > 0 ? "success" : "neutral"}
              />
              {lanAddresses.length > 0
                ? t(m.directReady)
                : t(m.directUnavailable)}
              {lanAddresses.length > 0 ? (
                <>
                  <span aria-hidden>·</span>
                  <span className="truncate font-mono text-xs">
                    {lanAddresses.join(", ")}
                  </span>
                </>
              ) : null}
            </p>
          </div>
        </li>

        <li className="flex flex-col gap-3 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-sm text-foreground">
                <span>{t(m.tailscaleTitle)}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t(m.tailscaleBadge)}
                </span>
              </p>
              <p className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
                <StatusDot tone={tailscaleReady ? "success" : "neutral"} />
                {tailscaleReady
                  ? t(m.tailscaleDetected)
                  : t(m.tailscaleNotDetected)}
                {tailscaleReady ? (
                  <>
                    <span aria-hidden>·</span>
                    <span className="truncate font-mono text-xs">
                      {tailscaleAddresses.join(", ")}
                    </span>
                  </>
                ) : null}
              </p>
              {tailscaleReady ? (
                <p className="mt-1 text-xs text-muted-foreground">
                  {t(m.tailscaleReadyHint)}
                </p>
              ) : null}
            </div>
            {!tailscaleReady ? (
              <Button
                aria-expanded={guideOpen}
                onClick={() => setGuideOpen((open) => !open)}
                size="compact"
                tone="ghost"
              >
                {t(guideOpen ? m.tailscaleHideGuide : m.tailscaleSetupGuide)}
              </Button>
            ) : null}
          </div>

          {!tailscaleReady && guideOpen ? (
            <ol className="flex flex-col gap-1.5 rounded-xl bg-muted/50 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
              <li>{t(m.tailscaleStep1)}</li>
              <li>{t(m.tailscaleStep2)}</li>
              <li>{t(m.tailscaleStep3)}</li>
            </ol>
          ) : null}
        </li>
      </ul>
    </section>
  );
}
