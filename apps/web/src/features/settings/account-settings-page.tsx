import { Tick02Icon } from "@hugeicons/core-free-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useParams } from "react-router";

import { Icon } from "@/components/ui/icon";
import { Skeleton } from "@/components/ui/skeleton";
import {
  syncDesktopLocalAccountEmail,
  syncDesktopLocalAccountPassword,
} from "@/features/auth/desktop-local-account";
import {
  teamHubIdentityQueryKey,
  teamHubSessionQueryKey,
  tenantActorsQueryKey,
} from "@/features/rooms/room-queries";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubAccountProfile } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import {
  AccountProfileHero,
  isDefaultLoginEmail,
} from "./account-profile-hero";
import {
  accountProfileQueryKey,
  accountProfileQueryOptions,
} from "./account-profile-queries";
import { accountSettingsMessages } from "./account-settings.messages";
import { ApiKeysSettings } from "./api-keys-settings";
import { ChangeAccountDialog } from "./change-account-dialog";
import { ChangeDisplayNameDialog } from "./change-display-name-dialog";
import { ChangePasswordDialog } from "./change-password-dialog";
import { SettingsPageHeading } from "./settings-page-heading";
import { settingsMessages } from "./settings.messages";

/** Settings › Account: the unified user card (profile + credentials) and API keys. */
export function AccountSettingsPage() {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const tenantId = requireRoomRouteParam(useParams().tenantId, "Tenant");
  const accountQuery = useQuery(accountProfileQueryOptions(client, tenantId));
  const [editNameOpen, setEditNameOpen] = useState(false);
  const [changeAccountOpen, setChangeAccountOpen] = useState(false);
  const [changePasswordOpen, setChangePasswordOpen] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  return (
    <div className="mx-auto flex w-full max-w-(--app-settings-width) flex-col gap-8 pb-4">
      <SettingsPageHeading title={t(settingsMessages.account)} />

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

      <ApiKeysSettings />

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

      {changeAccountOpen && accountQuery.data ? (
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

      {changePasswordOpen ? (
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
