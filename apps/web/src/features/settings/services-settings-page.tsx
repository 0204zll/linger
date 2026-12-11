import { useT } from "@/i18n/use-translation";

import { ApiKeysSettings } from "./api-keys-settings";
import { settingsMessages } from "./settings.messages";
import { SettingsPage } from "./settings-ui";

/** Settings › Services: the API keys of the services Linger connects to. */
export function ServicesSettingsPage() {
  const t = useT();
  return (
    <SettingsPage title={t(settingsMessages.services)}>
      <ApiKeysSettings />
    </SettingsPage>
  );
}
