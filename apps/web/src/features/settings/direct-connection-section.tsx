import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { StatusDot } from "@/features/local-computer/computer-row";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { relayNodesQueryOptions } from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";
import { SettingsSection, settingsCardClassName } from "./settings-ui";

/**
 * Direct-connection routes this computer advertises to paired phones: local
 * Wi-Fi (RFC 1918) and Tailscale (RFC 6598 100.64.0.0/10). Shares the
 * `/v0/mobile/relays` query with RelaySection so no extra poll runs.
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

  const lanReady = (nodes.data.lan_addresses?.length ?? 0) > 0;
  const tailscaleReady = (nodes.data.tailscale_addresses?.length ?? 0) > 0;

  return (
    <SettingsSection title={t(m.directTitle)}>
      <ul aria-label={t(m.directTitle)} className={settingsCardClassName}>
        <li className="flex min-h-14 items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">
              {t(m.directLanTitle)}
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <StatusDot tone={lanReady ? "success" : "neutral"} />
              {lanReady ? t(m.directReady) : t(m.directUnavailable)}
            </p>
          </div>
        </li>

        <li className="flex flex-col gap-3 px-4 py-3">
          <div className="flex min-h-8 items-center gap-3">
            <div className="min-w-0 flex-1">
              <p className="flex items-center gap-2 text-sm font-medium text-foreground">
                <span>{t(m.tailscaleTitle)}</span>
                <span className="shrink-0 text-xs font-normal text-muted-foreground">
                  {t(m.tailscaleBadge)}
                </span>
              </p>
              <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <StatusDot tone={tailscaleReady ? "success" : "neutral"} />
                {tailscaleReady
                  ? t(m.tailscaleDetected)
                  : t(m.tailscaleNotDetected)}
              </p>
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
            <ol className="flex flex-col gap-1.5 rounded-xl bg-muted/50 px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
              <li>{t(m.tailscaleStep1)}</li>
              <li>{t(m.tailscaleStep2)}</li>
              <li>{t(m.tailscaleStep3)}</li>
            </ol>
          ) : null}
        </li>
      </ul>
    </SettingsSection>
  );
}
