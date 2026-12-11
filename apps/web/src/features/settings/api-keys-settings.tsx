import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { StatusPill } from "@/components/ui/status-pill";
import { AppLogo, AppLogoTile } from "@/features/apps/app-logo";
import { externalAppsQueryOptions } from "@/features/apps/connected-apps-queries";
import { ComposioKeyDialog } from "@/features/apps/provider-key-form";
import { RowMark } from "@/features/local-computer/computer-row";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { accountSettingsMessages } from "./account-settings.messages";
import { SettingsCard } from "./settings-ui";

/** Composio serves its own mark the same way it serves connector logos. */
const composioLogoUrl = "https://logos.composio.dev/api/composio";

/** The connector provider key on Settings › Third party; voice providers are managed in Voice settings. */
export function ApiKeysSettings() {
  const t = useT();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [keySaved, setKeySaved] = useState(false);
  function open() {
    setKeySaved(false);
    setDialogOpen(true);
  }

  return (
    // The page heading names the list, so it carries no heading.
    <section
      aria-label={t(accountSettingsMessages.apiKeys)}
      className="flex flex-col gap-3"
    >
      <SettingsCard>
        <ComposioKeyRow onOpen={open} />
      </SettingsCard>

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

/** Where a server key comes from; a missing key needs no label beside Add key. */
export function KeySourcePill({
  source,
}: {
  source: "environment" | "stored";
}) {
  const t = useT();
  return (
    <StatusPill>
      {t(
        source === "environment"
          ? accountSettingsMessages.keySetByServer
          : accountSettingsMessages.keyActive,
      )}
    </StatusPill>
  );
}

/** Shared provider API key row used across Settings › Third party and Settings › Voice. */
export function ProviderKeySettingRow({
  canSave,
  dataProvider,
  detail,
  logoUrl,
  name,
  onOpen,
  source,
}: {
  canSave: boolean;
  dataProvider?: string;
  detail: string;
  logoUrl?: string;
  name: string;
  onOpen: () => void;
  source?: "environment" | "stored" | "none";
}) {
  const t = useT();
  return (
    <div
      className="flex min-h-14 flex-col gap-3.5 px-4 py-3 sm:flex-row sm:items-center"
      data-voice-provider-key={dataProvider}
    >
      <RowMark>
        <AppLogo name={name} url={logoUrl} />
      </RowMark>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium text-foreground">
          {name}
          {source && source !== "none" ? (
            <KeySourcePill source={source} />
          ) : null}
        </p>
        <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p>
      </div>
      {canSave ? (
        <Button onClick={onOpen} size="compact" tone="subtle">
          {source === "stored"
            ? t(accountSettingsMessages.replaceKey)
            : t(accountSettingsMessages.addKey)}
        </Button>
      ) : null}
    </div>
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
    <ProviderKeySettingRow
      canSave={Boolean(key?.can_save)}
      detail={detail}
      logoUrl={composioLogoUrl}
      name="Composio"
      onOpen={onOpen}
      source={key?.source}
    />
  );
}
