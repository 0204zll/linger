import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { AppLogoTile } from "@/features/apps/app-logo";
import { externalAppsQueryOptions } from "@/features/apps/connected-apps-queries";
import { ComposioKeyDialog } from "@/features/apps/provider-key-form";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { accountSettingsMessages } from "./account-settings.messages";

/** Composio serves its own mark the same way it serves connector logos. */
const composioLogoUrl = "https://logos.composio.dev/api/composio";

/** The connector provider key on Settings › Services; voice providers are managed in Voice settings. */
export function ApiKeysSettings() {
  const t = useT();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  function open() {
    setKeySaved(false);
    setDialogOpen(true);
  }

  return (
    // The Services page heading names the list, so it carries no heading.
    <section
      aria-label={t(accountSettingsMessages.apiKeys)}
      className="flex flex-col gap-3"
    >
      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs">
        <ComposioKeyRow onOpen={open} />
      </div>

      {keySaved ? (
        <p
          className="flex items-center gap-2 text-sm text-app-success"
          role="status"
        >
          <Icon icon={Tick02Icon} size={16} />
          {t(accountSettingsMessages.providerKeySaved, {
            provider: "Composio",
          })}
        </p>
      ) : null}

      {dialogOpen ? (
        <ComposioKeyDialog
          onClose={() => setDialogOpen(false)}
          onSaved={() => {
            setKeySaved(true);
            setDialogOpen(false);
          }}
          title={
            <span className="flex items-center gap-2.5">
              <AppLogoTile name="Composio" small url={composioLogoUrl} />
              {t(accountSettingsMessages.providerKey, { provider: "Composio" })}
            </span>
          }
        />
      ) : null}
    </section>
  );
}

/** Where a server key comes from: its environment, a saved key, or nowhere. */
function KeySourcePill({
  source,
}: {
  source: "environment" | "stored" | "none";
}) {
  const t = useT();
  return source === "environment" ? (
    <StatusPill>{t(accountSettingsMessages.keySetByServer)}</StatusPill>
  ) : source === "stored" ? (
    <StatusPill tone="success">
      {t(accountSettingsMessages.keyActive)}
    </StatusPill>
  ) : (
    <StatusPill>{t(accountSettingsMessages.keyNotSet)}</StatusPill>
  );
}

function ComposioKeyRow({ onOpen }: { onOpen: () => void }) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const catalog = useQuery(externalAppsQueryOptions(client));
  const key = catalog.data?.provider_key;
  const detail = t(
    key?.source === "environment"
      ? accountSettingsMessages.composioDetailFromEnvironment
      : key?.can_save === false
        ? accountSettingsMessages.composioDetailCannotSave
        : accountSettingsMessages.composioDetail,
  );
  return (
    <div className="flex flex-col gap-3 px-6 py-4 sm:flex-row sm:items-center">
      <AppLogoTile name="Composio" url={composioLogoUrl} />
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2 text-sm text-foreground">
          Composio
          {key ? <KeySourcePill source={key.source} /> : null}
        </p>
        <p className="text-sm text-muted-foreground">{detail}</p>
      </div>
      {key?.can_save ? (
        <Button onClick={onOpen}>
          {key.source === "stored"
            ? t(accountSettingsMessages.replaceKey)
            : t(accountSettingsMessages.addKey)}
        </Button>
      ) : null}
    </div>
  );
}
