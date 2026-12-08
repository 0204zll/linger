import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useParams } from "react-router";

import { useDesktopLocalWorkspaceState } from "@/app/desktop-shell";
import { Icon } from "@/components/ui/icon";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  syncDesktopLocalAccountEmail,
  syncDesktopLocalAccountPassword,
} from "@/features/auth/desktop-local-account";
import { DesktopPreventSleep } from "@/features/local-computer/desktop-prevent-sleep";
import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
  tenantActorsQueryKey,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubAccountProfile } from "@/features/teamhub/teamhub-types";
import { isLanguage, LANGUAGES, setLanguage } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";

import {
  AccountProfileHero,
  isDefaultLoginEmail,
} from "./account-profile-hero";
import {
  accountProfileQueryKey,
  accountProfileQueryOptions,
} from "./account-profile-queries";
import { accountSettingsMessages } from "./account-settings.messages";
import { ChangeAccountDialog } from "./change-account-dialog";
import { ChangeDisplayNameDialog } from "./change-display-name-dialog";
import { ChangePasswordDialog } from "./change-password-dialog";
import { SettingsPageHeading } from "./settings-page-heading";
import { settingsMessages } from "./settings.messages";

function GeneralPreferencesSection() {
  const { language, t } = useTranslation();
  const [failed, setFailed] = useState(false);
  const [switching, setSwitching] = useState(false);

  function choose(value: string) {
    if (!isLanguage(value) || value === language) return;
    setFailed(false);
    setSwitching(true);
    setLanguage(value)
      .catch(() => setFailed(true))
      .finally(() => setSwitching(false));
  }

  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-base font-medium text-foreground">
        {t(settingsMessages.preferences)}
      </h2>
      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs">
        <div className="px-5 py-3.5">
          <div className="flex min-h-9 flex-col justify-center gap-3 sm:flex-row sm:items-center sm:justify-between">
            <p
              className="min-w-0 text-sm font-medium text-foreground"
              id="interface-language"
            >
              {t(settingsMessages.interfaceLanguage)}
            </p>
            {/* Each language is named in itself, so it can be found from any other. */}
            <Select
              aria-label={t(settingsMessages.interfaceLanguage)}
              className="h-9 w-full shrink-0 rounded-lg border border-border bg-card shadow-2xs hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring aria-expanded:border-ring aria-expanded:ring-2 aria-expanded:ring-ring sm:w-44"
              disabled={switching}
              onValueChange={choose}
              value={language}
            >
              {LANGUAGES.map(({ name, tag }) => (
                <SelectItem key={tag} value={tag}>
                  <span lang={tag}>{name}</span>
                </SelectItem>
              ))}
            </Select>
          </div>
          {failed ? (
            <p className="mt-3 text-xs text-app-danger" role="alert">
              {t(settingsMessages.languageUnavailable)}
            </p>
          ) : null}
        </div>
        <DesktopPreventSleep
          hint={null}
          rowClassName="min-h-[52px] px-5 py-3.5"
        />
      </div>
    </section>
  );
}

/** Settings › General: the unified user card (profile + credentials) and local preferences. */
export function AccountSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const accountQuery = useQuery(accountProfileQueryOptions(client, tenantId));
  const workspaceState = useDesktopLocalWorkspaceState();
  const hideCredentials = workspaceState !== "remote";
  const [editNameOpen, setEditNameOpen] = useState(false);
  const [changeAccountOpen, setChangeAccountOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-8 pb-4">
      <SettingsPageHeading title={t(settingsMessages.general)} />

      {accountQuery.isPending ? (
        <div
          aria-busy="true"
          aria-label={t(accountSettingsMessages.loadingAccountProfile)}
          className="rounded-2xl border border-border/60 bg-card p-6 shadow-xs"
          role="status"
        >
          <span className="sr-only">
            {t(accountSettingsMessages.loadingAccountProfileStatus)}
          </span>
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-5 h-40 w-full" />
        </div>
      ) : accountQuery.error ? (
        <p
          className="rounded-xl border border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] p-4 text-sm text-app-danger"
          role="alert"
        >
          {accountQuery.error.message}
        </p>
      ) : (
        <AccountProfileHero
          account={accountQuery.data}
          client={client}
          hideCredentials={hideCredentials}
          onChangeAccountClick={() => {
            setStatusMessage(null);
            setChangeAccountOpen(true);
          }}
          onChangePasswordClick={() => {
            setStatusMessage(null);
            setChangePasswordOpen(true);
          }}
          onEditNameClick={() => {
            setStatusMessage(null);
            setEditNameOpen(true);
          }}
          tenantId={tenantId}
        />
      )}

      {statusMessage ? (
        <p
          className="-mt-3 flex items-center gap-2 text-sm text-app-success"
          role="status"
        >
          <Icon icon={Tick02Icon} size={16} />
          {statusMessage}
        </p>
      ) : null}

      <GeneralPreferencesSection />

      {editNameOpen && accountQuery.data ? (
        <ChangeDisplayNameDialog
          currentName={accountQuery.data.name}
          onClose={() => setEditNameOpen(false)}
          onSaved={(next) => {
            queryClient.setQueryData(accountProfileQueryKey(tenantId), next);
            setStatusMessage(t(accountSettingsMessages.displayNameUpdated));
            void Promise.all([
              queryClient.invalidateQueries({
                queryKey: teamHubIdentityQueryKey,
              }),
              queryClient.invalidateQueries({
                queryKey: tenantActorsQueryKey(tenantId),
              }),
            ]);
          }}
          saveDisplayName={(name) =>
            teamHubData(
              client.api.PATCH("/v0/tenants/{tenantId}/account-profile", {
                params: { path: { tenantId } },
                body: { name },
              }),
            )
          }
        />
      ) : null}

      {!hideCredentials && changeAccountOpen && accountQuery.data ? (
        <ChangeAccountDialog
          changeEmail={({ currentPassword, newEmail }) =>
            teamHubData(
              client.api.POST("/v0/account/email", {
                body: {
                  current_password: currentPassword,
                  new_email: newEmail,
                },
              }),
            )
          }
          currentEmail={accountQuery.data.email}
          isDefaultEmail={isDefaultLoginEmail(accountQuery.data.email)}
          onChanged={(email) => {
            queryClient.setQueryData<TeamHubAccountProfile>(
              accountProfileQueryKey(tenantId),
              (previous) => (previous ? { ...previous, email } : previous),
            );
            setStatusMessage(
              t(accountSettingsMessages.accountUpdated, { email }),
            );
            void Promise.all([
              syncDesktopLocalAccountEmail(),
              queryClient.invalidateQueries({
                queryKey: accountProfileQueryKey(tenantId),
              }),
              queryClient.invalidateQueries({
                queryKey: teamHubIdentityQueryKey,
              }),
              queryClient.invalidateQueries({
                queryKey: teamHubSessionQueryKey,
              }),
            ]);
          }}
          onClose={() => setChangeAccountOpen(false)}
        />
      ) : null}

      {!hideCredentials && changePasswordOpen ? (
        <ChangePasswordDialog
          changePassword={async ({ currentPassword, newPassword }) => {
            await teamHubDone(
              client.api.POST("/v0/account/password", {
                body: {
                  current_password: currentPassword,
                  new_password: newPassword,
                },
              }),
            );
            await syncDesktopLocalAccountPassword(newPassword);
          }}
          onChanged={() =>
            setStatusMessage(t(accountSettingsMessages.passwordChanged))
          }
          onClose={() => setChangePasswordOpen(false)}
        />
      ) : null}
    </div>
  );
}
