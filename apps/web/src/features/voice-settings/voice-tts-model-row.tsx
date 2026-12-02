import {
  Cancel01Icon,
  Delete02Icon,
  Download01Icon,
  LinkSquare02Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Select, SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import type {
  TeamHubLocalTtsModel,
  TeamHubLocalTtsView,
} from "@/features/teamhub/teamhub-types";
import { commonMessages } from "@/i18n/common.messages";
import { RichMessage, useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  formatLicenseDisplayName,
  formatSpeechDownloadPercent,
  formatSpeechDownloadStats,
  formatSpeechSize,
  isGpuDevice,
  speechModelDisplayName,
} from "./voice-speech-copy";
import {
  formatTtsMemoryPill,
  formatTtsModelStatus,
  ttsFallbackReasonCopy,
  ttsUnavailableMessage,
} from "./voice-tts-copy";

export interface VoiceTtsModelRowProps {
  canAct: boolean;
  canRefresh: boolean;
  computerId?: string;
  computerName?: string;
  computerOffline: boolean;
  isError: boolean;
  isLoading: boolean;
  localSpeech: boolean;
  models: readonly TeamHubLocalTtsModel[];
  onCancel: (model: TeamHubLocalTtsModel) => void;
  onDownload: (model: TeamHubLocalTtsModel) => void;
  onRefresh: () => void;
  onRemoveRequest: (model: TeamHubLocalTtsModel) => void;
  onRetryQuery: () => void;
  onSelectModel: (modelId: string) => void;
  onSwitchToSystem: () => void;
  pendingAction?: { action: string; modelId: string } | null;
  refreshing: boolean;
  selectedModel?: TeamHubLocalTtsModel;
  tenantId: string;
  view?: TeamHubLocalTtsView;
}

export function VoiceTtsModelRow({
  canAct,
  canRefresh,
  computerId,
  computerName,
  computerOffline,
  isError,
  isLoading,
  localSpeech,
  models,
  onCancel,
  onDownload,
  onRefresh,
  onRemoveRequest,
  onRetryQuery,
  onSelectModel,
  onSwitchToSystem,
  pendingAction,
  refreshing,
  selectedModel,
  tenantId,
  view,
}: VoiceTtsModelRowProps) {
  const t = useT();

  if (!localSpeech) {
    return (
      <div className="px-4 py-3.5">
        <TtsUnavailableNotice
          onSwitchToSystem={onSwitchToSystem}
          title={t(m.ttsUnavailableDeploymentTitle)}
        >
          {t(m.ttsUnavailableDeploymentBody)}
        </TtsUnavailableNotice>
      </div>
    );
  }

  if (!computerId) {
    return (
      <div className="px-4 py-3.5">
        <TtsUnavailableNotice
          onSwitchToSystem={onSwitchToSystem}
          title={t(m.ttsUnavailableNoComputerTitle)}
        >
          <RichMessage
            message={m.ttsUnavailableNoComputerBody}
            tags={{
              link: (text: ReactNode) => (
                <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
              ),
            }}
          />
        </TtsUnavailableNotice>
      </div>
    );
  }

  if (isLoading && !view) {
    return (
      <div aria-busy="true" className="space-y-2.5 px-4 py-3.5" role="status">
        <Skeleton className="h-5 w-40" />
        <Skeleton className="h-12 w-full rounded-xl" />
      </div>
    );
  }

  if (isError && !view) {
    return (
      <div className="px-4 py-3.5">
        <TtsUnavailableNotice
          extraAction={
            <Button onClick={onRetryQuery} size="compact" tone="secondary">
              {t(commonMessages.tryAgain)}
            </Button>
          }
          onSwitchToSystem={onSwitchToSystem}
          title={t(m.ttsUnavailableToolFailed)}
        >
          {t(m.ttsErrorServiceUnavailable)}
        </TtsUnavailableNotice>
      </div>
    );
  }

  const resolvedName =
    computerName || view?.computer.display_name || t(m.tabLocal);

  if (computerOffline && (!view || !view.available || models.length === 0)) {
    return (
      <div className="px-4 py-3.5">
        <TtsUnavailableNotice
          onSwitchToSystem={onSwitchToSystem}
          title={t(m.ttsUnavailableOfflineTitle, { name: resolvedName })}
        >
          <RichMessage
            message={m.ttsUnavailableOfflineBody}
            tags={{
              link: (text: ReactNode) => (
                <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
              ),
            }}
            values={{ name: resolvedName }}
          />
        </TtsUnavailableNotice>
      </div>
    );
  }

  if (view && !view.available) {
    const code = view.reason?.code;
    const title =
      code === "TTS_UNSUPPORTED"
        ? t(m.ttsUnavailableUnsupportedTitle)
        : t(m.ttsModelLabel);
    return (
      <div className="px-4 py-3.5">
        <TtsUnavailableNotice
          extraAction={
            canRefresh ? (
              <Button
                loading={refreshing}
                onClick={onRefresh}
                size="compact"
                tone="secondary"
              >
                {t(m.actionRefresh)}
              </Button>
            ) : undefined
          }
          onSwitchToSystem={onSwitchToSystem}
          title={title}
        >
          <RichMessage
            message={ttsUnavailableMessage(code)}
            tags={{
              link: (text: ReactNode) => (
                <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
              ),
            }}
          />
        </TtsUnavailableNotice>
      </div>
    );
  }

  const runtime = view?.runtime;
  const fallbackNotice =
    runtime?.fallback_reason &&
    selectedModel &&
    selectedModel.id === runtime.active_model
      ? ttsFallbackReasonCopy(runtime.fallback_reason, t)
      : undefined;

  return (
    <div className="space-y-3 px-4 py-3.5" data-tts-model-row>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-foreground">
            {t(m.ttsModelLabel)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {t(m.ttsModelDescription)}
          </p>
        </div>
        <div className="shrink-0 sm:w-64">
          <Select
            aria-label={t(m.ttsModelLabel)}
            className="w-full"
            disabled={models.length === 0}
            onValueChange={onSelectModel}
            placeholder={t(m.ttsModelPlaceholder)}
            value={selectedModel?.id ?? ""}
          >
            {models.map((model) => (
              <SelectItem key={model.id} value={model.id}>
                {speechModelDisplayName(model.name)}
              </SelectItem>
            ))}
          </Select>
        </div>
      </div>

      {selectedModel ? (
        <TtsModelInlineSubrow
          canAct={canAct && !computerOffline}
          isOwner={view?.viewer_is_owner !== false}
          model={selectedModel}
          onCancel={() => onCancel(selectedModel)}
          onDownload={() => onDownload(selectedModel)}
          onRemoveRequest={() => onRemoveRequest(selectedModel)}
          pendingAction={
            pendingAction?.modelId === selectedModel.id
              ? pendingAction.action
              : undefined
          }
          runtimeEffectiveDevice={
            runtime?.active_model === selectedModel.id
              ? runtime.effective_device
              : undefined
          }
          runtimeFailed={
            runtime?.state === "error" &&
            (!runtime.active_model || runtime.active_model === selectedModel.id)
          }
        />
      ) : null}

      {fallbackNotice ? (
        <p className="text-xs text-muted-foreground" role="status">
          {fallbackNotice}
        </p>
      ) : null}
    </div>
  );
}

function TtsModelInlineSubrow({
  canAct,
  isOwner,
  model,
  onCancel,
  onDownload,
  onRemoveRequest,
  pendingAction,
  runtimeEffectiveDevice,
  runtimeFailed = false,
}: {
  canAct: boolean;
  isOwner: boolean;
  model: TeamHubLocalTtsModel;
  onCancel: () => void;
  onDownload: () => void;
  onRemoveRequest: () => void;
  pendingAction?: string;
  runtimeEffectiveDevice?: string | null;
  runtimeFailed?: boolean;
}) {
  const t = useT();
  const displayName = speechModelDisplayName(model.name);
  const isCancelling = pendingAction === "cancel";
  const isRemoving = pendingAction === "remove";
  const isDownloading =
    model.state === "downloading" || pendingAction === "download";
  const isFailed =
    model.state === "failed" && pendingAction !== "download" && !isCancelling;
  const isAbsent =
    model.state === "absent" && pendingAction !== "download" && !isCancelling;
  const isLoadFailed =
    !isDownloading &&
    !isCancelling &&
    !isAbsent &&
    !isFailed &&
    (runtimeFailed || Boolean(model.error?.message));
  const isLoading =
    (model.state === "loading" || pendingAction === "load") && !isLoadFailed;
  const isDownloaded =
    (model.state === "idle" || model.state === "loaded") && !isLoadFailed;
  const hasError = isFailed || isLoadFailed;
  const errorMessage =
    model.error?.message ?? (runtimeFailed ? t(m.runtimeError) : undefined);
  const percent = formatSpeechDownloadPercent(model.download);
  const sampleRateKhz = model.sample_rate
    ? Math.round(model.sample_rate / 1000)
    : undefined;
  const statusText = isCancelling
    ? t(m.endingCancel)
    : isRemoving
      ? t(m.endingRemove)
      : isDownloading
        ? t(m.ttsModelStatusDownloading)
        : isLoading
          ? t(m.ttsModelStatusLoading)
          : isLoadFailed
            ? t(m.statusLoadFailed)
            : formatTtsModelStatus(model, t);

  return (
    <div
      className="space-y-2.5 rounded-xl border border-border/50 bg-muted/25 px-3.5 py-3"
      data-tts-model={model.id}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs">
          <span
            aria-hidden="true"
            className={cn(
              "size-2 shrink-0 rounded-full",
              hasError
                ? "bg-app-danger"
                : isDownloading || isLoading || isCancelling || isRemoving
                  ? "bg-app-info"
                  : isDownloaded
                    ? "bg-app-success"
                    : "bg-muted-foreground/45",
            )}
          />
          <span
            className={cn(
              "font-medium",
              hasError
                ? "text-app-danger"
                : isDownloaded && !isRemoving && !isCancelling
                  ? "text-app-success"
                  : "text-foreground",
            )}
          >
            {statusText}
          </span>
          {model.state === "loaded" &&
          !isLoadFailed &&
          runtimeEffectiveDevice ? (
            <span className="inline-flex h-5 items-center rounded-md bg-muted px-1.5 font-mono text-[11px] font-medium text-muted-foreground">
              {isGpuDevice(runtimeEffectiveDevice as "cpu" | "cuda" | "metal")
                ? t(m.badgeGpu)
                : t(m.badgeCpu)}
            </span>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isDownloading || isCancelling ? (
            <Button
              aria-label={`${t(m.ttsModelActionCancel)} ${displayName}`}
              disabled={!canAct || isCancelling}
              loading={isCancelling}
              onClick={onCancel}
              size="compact"
              tone="ghost"
            >
              {isCancelling ? null : <Icon icon={Cancel01Icon} size={13} />}
              <span>{t(m.ttsModelActionCancel)}</span>
            </Button>
          ) : isDownloaded || isLoadFailed ? (
            <Button
              aria-label={`${t(m.ttsModelActionRemove)} ${displayName}`}
              data-voice-risk="never"
              disabled={!canAct || isRemoving}
              loading={isRemoving}
              onClick={onRemoveRequest}
              size="compact"
              tone="ghost"
            >
              {isRemoving ? null : <Icon icon={Delete02Icon} size={13} />}
              <span>{t(m.ttsModelActionRemove)}</span>
            </Button>
          ) : isFailed ? (
            <Button
              aria-label={`${t(m.ttsModelActionRetry)} ${displayName}`}
              disabled={!canAct}
              onClick={onDownload}
              size="compact"
              tone="primary"
            >
              <Icon icon={RefreshIcon} size={13} />
              <span>{t(m.ttsModelActionRetry)}</span>
            </Button>
          ) : (
            <Button
              aria-label={`${t(m.ttsModelActionDownload)} ${displayName}`}
              disabled={!canAct || isLoading}
              loading={isLoading}
              onClick={onDownload}
              size="compact"
              tone="primary"
            >
              {isLoading ? null : <Icon icon={Download01Icon} size={13} />}
              <span>{t(m.ttsModelActionDownload)}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Metadata pills: engine, streaming vs sentence, memory/VRAM, sample rate, license */}
      <div className="flex flex-wrap items-center gap-1.5">
        <MetaPill>{model.engine}</MetaPill>
        <MetaPill>
          {model.streaming
            ? t(m.ttsModelPillStreaming)
            : t(m.ttsModelPillSentence)}
        </MetaPill>
        <MetaPill>{formatTtsMemoryPill(model, t)}</MetaPill>
        {sampleRateKhz ? (
          <MetaPill>
            {t(m.ttsModelPillSampleRate, { khz: sampleRateKhz })}
          </MetaPill>
        ) : null}
        {model.license_url ? (
          <a
            className="inline-flex h-5 items-center gap-1 rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            href={model.license_url}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span>{formatLicenseDisplayName(model.license)}</span>
            <Icon icon={LinkSquare02Icon} size={10} />
          </a>
        ) : (
          <MetaPill>{formatLicenseDisplayName(model.license)}</MetaPill>
        )}
      </div>

      {isDownloading ? (
        <div className="space-y-1.5 pt-0.5">
          <div
            aria-label={t(m.downloadProgressLabel, { name: displayName })}
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={percent}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
          >
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-200 motion-reduce:transition-none"
              style={{ width: `${Math.max(4, percent)}%` }}
            />
          </div>
          {model.download ? (
            <p className="text-[11px] tabular-nums text-muted-foreground">
              {formatSpeechDownloadStats(model.download, t)}
            </p>
          ) : null}
        </div>
      ) : null}

      {hasError && errorMessage ? (
        <p className="text-xs text-app-danger" role="alert">
          {errorMessage}
        </p>
      ) : null}

      {!isOwner ? (
        <p className="text-[11px] text-muted-foreground">
          {t(m.ttsUnavailableReadOnly)}
        </p>
      ) : null}
    </div>
  );
}

function MetaPill({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground">
      {children}
    </span>
  );
}

function TtsUnavailableNotice({
  children,
  extraAction,
  onSwitchToSystem,
  title,
}: {
  children: ReactNode;
  extraAction?: ReactNode;
  onSwitchToSystem: () => void;
  title: string;
}) {
  const t = useT();
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-border/50 bg-muted/25 px-3.5 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {children}
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {extraAction}
        <Button onClick={onSwitchToSystem} size="compact" tone="subtle">
          {t(m.ttsSwitchToSystemAction)}
        </Button>
      </div>
    </div>
  );
}

function ComputersLink({
  children,
  tenantId,
}: {
  children: ReactNode;
  tenantId: string;
}) {
  return (
    <Link
      className="font-medium text-foreground underline underline-offset-2 hover:text-app-info focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      to={`/t/${encodeURIComponent(tenantId)}/settings/computers`}
    >
      {children}
    </Link>
  );
}

export function TtsModelDialogs({
  deleteTarget,
  licenseTarget,
  onCloseDelete,
  onCloseLicense,
  onConfirmDelete,
  onConfirmLicense,
}: {
  deleteTarget: TeamHubLocalTtsModel | null;
  licenseTarget: TeamHubLocalTtsModel | null;
  onCloseDelete: () => void;
  onCloseLicense: () => void;
  onConfirmDelete: () => void;
  onConfirmLicense: () => void;
}) {
  const t = useT();
  return (
    <>
      {licenseTarget ? (
        <ModalDialog
          closeOnBackdrop
          footer={
            <div className="flex justify-end gap-2">
              <Button onClick={onCloseLicense} size="compact" tone="secondary">
                {t(commonMessages.cancel)}
              </Button>
              <Button onClick={onConfirmLicense} size="compact" tone="primary">
                {t(m.licenseDialogConfirm)}
              </Button>
            </div>
          }
          onClose={onCloseLicense}
          size="sm"
          title={t(m.licenseDialogTitle)}
        >
          <div className="space-y-3 px-5 py-4 text-sm text-muted-foreground">
            <p>
              {t(m.licenseDialogBody, {
                license: formatLicenseDisplayName(licenseTarget.license),
                name: speechModelDisplayName(licenseTarget.name),
              })}
            </p>
            {licenseTarget.commercial_notice ? (
              <p className="rounded-lg border border-border/60 bg-muted/40 px-3 py-2 text-xs leading-relaxed text-foreground">
                {licenseTarget.commercial_notice}
              </p>
            ) : null}
            {licenseTarget.license_url ? (
              <a
                className="inline-flex items-center gap-1.5 text-xs font-medium text-foreground underline underline-offset-2 hover:text-app-info focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                href={licenseTarget.license_url}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span>
                  {t(m.licenseDialogViewLink, {
                    license: formatLicenseDisplayName(licenseTarget.license),
                  })}
                </span>
                <Icon icon={LinkSquare02Icon} size={12} />
              </a>
            ) : null}
          </div>
        </ModalDialog>
      ) : null}

      {deleteTarget ? (
        <ModalDialog
          closeOnBackdrop
          footer={
            <div className="flex justify-end gap-2">
              <Button onClick={onCloseDelete} size="compact" tone="secondary">
                {t(commonMessages.cancel)}
              </Button>
              <Button
                data-voice-risk="never"
                onClick={onConfirmDelete}
                size="compact"
                tone="danger"
              >
                {t(m.deleteDialogConfirm)}
              </Button>
            </div>
          }
          onClose={onCloseDelete}
          size="sm"
          title={t(m.ttsModelDeleteTitle)}
        >
          <p className="px-5 py-4 text-sm text-muted-foreground">
            {t(m.ttsModelDeleteBody, {
              name: speechModelDisplayName(deleteTarget.name),
              size: formatSpeechSize(deleteTarget.disk_size_bytes, t),
            })}
          </p>
        </ModalDialog>
      ) : null}
    </>
  );
}
