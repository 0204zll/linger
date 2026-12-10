import { useQuery } from "@tanstack/react-query";

import { StatusDot } from "@/features/local-computer/computer-row";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { relayNodesQueryOptions } from "./phone-queries";
import { phonesMessages as m } from "./phones-settings.messages";
import { SettingsSection, settingsCardClassName } from "./settings-ui";

/**
 * Local Wi-Fi (RFC 1918) direct-connection status this computer advertises to
 * paired phones. Shares the `/v0/mobile/relays` query with AwayFromWifiSection
 * so no extra poll runs.
 */
export function SameWifiSection() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const nodes = useQuery(relayNodesQueryOptions(client));

  if (!nodes.data || nodes.data.lan_addresses === undefined) {
    return null;
  }

  const lanReady = nodes.data.lan_addresses.length > 0;

  return (
    <SettingsSection title={t(m.sameWifiTitle)}>
      <ul aria-label={t(m.sameWifiTitle)} className={settingsCardClassName}>
        <li className="flex min-h-14 items-center gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">
              {t(m.localNetworkTitle)}
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <StatusDot tone={lanReady ? "success" : "neutral"} />
              {lanReady ? t(m.directReady) : t(m.directUnavailable)}
            </p>
          </div>
        </li>
      </ul>
    </SettingsSection>
  );
}
