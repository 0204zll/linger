import { useT } from "@/i18n/use-translation";

import { ApiKeysSettings } from "./api-keys-settings";
import { SettingsPageHeading } from "./settings-page-heading";
import { settingsMessages } from "./settings.messages";

/** Settings › Services: the API keys of the services Linger connects to. */
export function ServicesSettingsPage() {
  const t = useT();
  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-8 pb-4">
      <SettingsPageHeading title={t(settingsMessages.services)} />
      <ApiKeysSettings hideHeading />
    </div>
  );
}
