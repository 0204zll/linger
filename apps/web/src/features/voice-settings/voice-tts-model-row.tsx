import {
  ArrowDown01Icon,
  Download01Icon,
  LinkSquare02Icon,
  VolumeHighIcon,
} from "@hugeicons/core-free-icons";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { SpeechModelBrandIcon } from "@/features/local-models/local-model-brand-icon";
import {
  MetaItem,
  SpecTile,
} from "@/features/local-models/local-model-details";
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
  formatTtsLanguagesSummary,
  formatTtsMemoryPill,
  formatTtsModelStatus,
  isRecommendedTtsModel,
  requiresTtsLicenseDisclosure,
  ttsFallbackReasonCopy,
  ttsModelRequiresGpuVram,
  ttsUnavailableMessage,
} from "./voice-tts-copy";

export interface VoiceTtsModelRowProps {
  activeModelId?: string;
  canAct: boolean;
  canRefresh: boolean;
  computerId?: string;
  computerName?: string;
  computerOffline: boolean;
  getRowPendingAction: (modelId: string) => string | undefined;
  isError: boolean;
  isLoading: boolean;
  localSpeech: boolean;
  models: readonly TeamHubLocalTtsModel[];
  onCancel: (model: TeamHubLocalTtsModel) => void;
  onDownload: (model: TeamHubLocalTtsModel) => void;
  onRefresh: () => void;
  onRemoveRequest: (model: TeamHubLocalTtsModel) => void;
  onRetryQuery: () => void;
  onSwitchToSystem: () => void;
  onUseModel: (model: TeamHubLocalTtsModel) => void;
  refreshing: boolean;
  savingSettings: boolean;
  tenantId: string;
  view?: TeamHubLocalTtsView;
}

export function VoiceTtsModelRow({
  activeModelId,
  canAct,
  canRefresh,
  computerId,
  computerName,
  computerOffline,
  getRowPendingAction,
  isError,
  isLoading,
  localSpeech,
  models,
  onCancel,
  onDownload,
  onRefresh,
  onRemoveRequest,
  onRetryQuery,
  onSwitchToSystem,
  onUseModel,
  refreshing,
  savingSettings,
  tenantId,
  view,
}: VoiceTtsModelRowProps) {
  const t = useT();

  if (!localSpeech) {
    return (
      <TtsUnavailableNotice
        onSwitchToSystem={onSwitchToSystem}
        title={t(m.ttsUnavailableDeploymentTitle)}
      >
        {t(m.ttsUnavailableDeploymentBody)}
      </TtsUnavailableNotice>
    );
  }

  if (!computerId) {
    return (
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
    );
  }

  if (isLoading && !view) {
    return (
      <div
        aria-busy="true"
        className="space-y-2.5 rounded-2xl border border-border/60 bg-card p-4 shadow-xs"
        role="status"
      >
        <Skeleton className="h-5 w-44" />
        <Skeleton className="h-14 w-full rounded-xl" />
        <Skeleton className="h-14 w-full rounded-xl" />
      </div>
    );
  }

  if (isError && !view) {
    return (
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
    );
  }

  const resolvedName =
    computerName || view?.computer.display_name || t(m.tabLocal);

  if (computerOffline && (!view || !view.available || models.length === 0)) {
    return (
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
    );
  }

  if (view && !view.available) {
    const code = view.reason?.code;
    const title =
      code === "TTS_UNSUPPORTED"
        ? t(m.ttsUnavailableUnsupportedTitle)
        : t(m.ttsModelLabel);
    return (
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
    );
  }

  const runtime = view?.runtime;
  const activeModel = models.find((item) => item.id === activeModelId);
  const fallbackNotice =
    runtime?.fallback_reason &&
    activeModel &&
    activeModel.id === runtime.active_model
      ? ttsFallbackReasonCopy(runtime.fallback_reason, t)
      : undefined;

  return (
    <div className="space-y-2.5" data-tts-model-row>
      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-card shadow-xs">
        {models.map((model) => {
          const isActiveModel = model.id === activeModelId;
          return (
            <TtsModelCardRow
              canAct={canAct && !computerOffline}
              isActiveModel={isActiveModel}
              isOwner={view?.viewer_is_owner !== false}
              key={model.id}
              model={model}
              onCancel={() => onCancel(model)}
              onDownload={() => onDownload(model)}
              onRemoveRequest={() => onRemoveRequest(model)}
              onUse={() => onUseModel(model)}
              pendingAction={getRowPendingAction(model.id)}
              recommended={isRecommendedTtsModel(model, models)}
              runtimeEffectiveDevice={
                runtime?.active_model === model.id
                  ? runtime.effective_device
                  : undefined
              }
              runtimeFailed={
                runtime?.state === "error" &&
                (!runtime.active_model || runtime.active_model === model.id)
              }
              savingSettings={savingSettings}
            />
          );
        })}
      </div>

      {fallbackNotice ? (
        <p className="px-1 text-xs text-muted-foreground" role="status">
          {fallbackNotice}
        </p>
      ) : null}

      {view && !view.viewer_is_owner ? (
        <p className="px-1 text-xs text-muted-foreground">
          {t(m.ttsUnavailableReadOnly)}
        </p>
      ) : null}
    </div>
  );
}

interface SteadyTtsDownload {
  readonly bytesPerSecond: number;
  readonly doneBytes: number;
  readonly verifying: boolean;
}

function steadyTtsDownload(
  previous: SteadyTtsDownload | null,
  model: TeamHubLocalTtsModel,
): SteadyTtsDownload | null {
  const download = model.download;
  if (model.state !== "downloading" || !download) return null;
  const doneBytes = Math.max(previous?.doneBytes ?? 0, download.done_bytes);
  const verifying =
    download.step === "verify" ||
    Boolean(previous?.verifying && download.done_bytes < previous.doneBytes);
  const bytesPerSecond =
    download.bytes_per_second > 0
      ? download.bytes_per_second
      : (previous?.bytesPerSecond ?? 0);
  if (
    previous &&
    previous.doneBytes === doneBytes &&
    previous.verifying === verifying &&
    previous.bytesPerSecond === bytesPerSecond
  ) {
    return previous;
  }
  return { bytesPerSecond, doneBytes, verifying };
}

function TtsModelIcon({
  modelId,
  muted,
}: {
  readonly modelId: string;
  readonly muted: boolean;
}) {
  if (modelId.toLowerCase().startsWith("qwen")) {
    return <SpeechModelBrandIcon modelId={modelId} muted={muted} />;
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/35 text-foreground/75 ring-1 ring-inset ring-border/45",
        muted && "opacity-60",
      )}
    >
      <Icon icon={VolumeHighIcon} size={15} />
    </span>
  );
}

function TtsModelCardRow({
  canAct,
  isActiveModel,
  isOwner,
  model,
  onCancel,
  onDownload,
  onRemoveRequest,
  onUse,
  pendingAction,
  recommended,
  runtimeEffectiveDevice,
  runtimeFailed = false,
  savingSettings,
}: {
  canAct: boolean;
  isActiveModel: boolean;
  isOwner: boolean;
  model: TeamHubLocalTtsModel;
  onCancel: () => void;
  onDownload: () => void;
  onRemoveRequest: () => void;
  onUse: () => void;
  pendingAction?: string;
  recommended: boolean;
  runtimeEffectiveDevice?: string | null;
  runtimeFailed?: boolean;
  savingSettings: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const [steady, setSteady] = useState<SteadyTtsDownload | null>(null);
  const nextSteady = steadyTtsDownload(steady, model);
  if (nextSteady !== steady) setSteady(nextSteady);

  const download: TeamHubLocalTtsModel["download"] =
    model.download && nextSteady
      ? {
          ...model.download,
          bytes_per_second: nextSteady.bytesPerSecond,
          done_bytes: nextSteady.doneBytes,
          step: nextSteady.verifying ? "verify" : "download",
        }
      : model.download;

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
  const isInUse = isActiveModel && isDownloaded && !isRemoving && !isCancelling;
  const hasError = isFailed || isLoadFailed;
  const isVerifying = download?.step === "verify";

  const errorMessage =
    model.error?.message ?? (runtimeFailed ? t(m.runtimeError) : undefined);
  const progressPercent = isVerifying
    ? 100
    : formatSpeechDownloadPercent(download);
  const sizeLabel = formatSpeechSize(model.disk_size_bytes, t);
  const languagesSummary = formatTtsLanguagesSummary(model, t);
  const memoryPill = formatTtsMemoryPill(model, t);
  const needsGpuVram = ttsModelRequiresGpuVram(model);
  const memoryBytes =
    model.vram_estimate_bytes > 0
      ? model.vram_estimate_bytes
      : model.ram_estimate_bytes;
  const sampleRateKhz = model.sample_rate
    ? Math.round(model.sample_rate / 1000)
    : undefined;
  const needsDisclosure = requiresTtsLicenseDisclosure(model);
  const licenseName = formatLicenseDisplayName(model.license);

  const activeDeviceBadge =
    isInUse && runtimeEffectiveDevice
      ? isGpuDevice(runtimeEffectiveDevice as "cpu" | "cuda" | "metal")
        ? t(m.badgeGpu)
        : t(m.badgeCpu)
      : isInUse && !needsGpuVram
        ? t(m.badgeCpu)
        : null;

  const statusText = isCancelling
    ? t(m.endingCancel)
    : isRemoving
      ? t(m.endingRemove)
      : isDownloading
        ? download
          ? formatSpeechDownloadStats(download, t)
          : t(m.ttsModelStatusDownloading)
        : isLoading
          ? t(m.ttsModelStatusLoading)
          : isLoadFailed
            ? t(m.statusLoadFailed)
            : formatTtsModelStatus(model, t, isInUse);

  // Throttled live announcement: only speak milestone steps (starting, 25% steps,
  // verifying) so screen readers are not flooded every 1.5s poll.
  const progressBucket = isVerifying
    ? "verify"
    : download && download.done_bytes > 0
      ? Math.floor(progressPercent / 25) * 25
      : "starting";
  const liveAnnouncement = isDownloading
    ? isVerifying
      ? `${displayName}: ${t(m.downloadStepVerify)}`
      : typeof progressBucket === "number"
        ? `${displayName}: ${progressBucket}%`
        : `${displayName}: ${t(m.ttsModelStatusDownloading)}`
    : "";

  const statusDotClass = hasError
    ? "bg-app-danger"
    : isDownloading || isLoading || isCancelling || isRemoving
      ? "bg-app-info"
      : isInUse
        ? "bg-app-success"
        : isDownloaded
          ? "bg-muted-foreground/60"
          : "bg-muted-foreground/35";

  return (
    <article
      className={cn(
        "@container overflow-hidden transition-colors duration-150 motion-reduce:transition-none has-[button:focus-visible]:bg-muted/35",
        hasError
          ? "bg-[var(--app-status-danger-surface)]/30 hover:bg-[var(--app-status-danger-surface)]/45"
          : expanded
            ? "bg-muted/[0.14]"
            : "bg-card hover:bg-muted/30",
      )}
      data-tts-model={model.id}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3">
        <button
          aria-expanded={expanded}
          className="flex min-w-0 items-center gap-3 rounded-md text-left focus-visible:outline-none"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          <TtsModelIcon modelId={model.id} muted={hasError} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate text-sm font-medium text-foreground">
                {displayName}
              </span>
              {recommended ? (
                <span className="inline-flex h-5 shrink-0 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-foreground/80">
                  {t(m.ttsModelRecommended)}
                </span>
              ) : null}
            </span>
            {isDownloading ? (
              <span className="mt-0.5 flex items-start gap-1.5 text-xs leading-snug tabular-nums text-muted-foreground">
                <span
                  aria-hidden="true"
                  className={cn(
                    "mt-1.5 size-1.5 shrink-0 rounded-full",
                    statusDotClass,
                  )}
                />
                <span className="min-w-0 town-shimmer-text">{statusText}</span>
              </span>
            ) : (
              <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-snug tabular-nums text-muted-foreground">
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    statusDotClass,
                  )}
                />
                <span
                  className={cn(
                    isInUse && "font-medium text-app-success",
                    hasError && "text-app-danger",
                    isLoading && "town-shimmer-text",
                  )}
                >
                  {statusText}
                </span>
                <span>{"·"}</span>
                <span>{languagesSummary}</span>
                <span>{"·"}</span>
                <span>{sizeLabel}</span>
                {!isInUse || needsGpuVram ? (
                  <>
                    <span>{"·"}</span>
                    <span>{memoryPill}</span>
                  </>
                ) : null}
              </span>
            )}
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {isDownloading || isCancelling ? (
            <Button
              aria-label={`${t(m.ttsModelActionCancel)} ${displayName}`}
              disabled={!canAct || isCancelling}
              loading={isCancelling}
              onClick={onCancel}
              size="compact"
              tone="secondary"
            >
              {t(m.ttsModelActionCancel)}
            </Button>
          ) : isDownloaded && !isInUse ? (
            <Button
              aria-label={`${t(m.ttsModelActionUse)} ${displayName}`}
              disabled={!canAct || isRemoving || savingSettings}
              onClick={onUse}
              size="compact"
              tone="primary"
            >
              {t(m.ttsModelActionUse)}
            </Button>
          ) : isInUse && activeDeviceBadge ? (
            <span className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground">
              {activeDeviceBadge}
            </span>
          ) : isFailed ? (
            <Button
              aria-label={`${t(m.ttsModelActionRetry)} ${displayName}`}
              disabled={!canAct}
              onClick={onDownload}
              size="compact"
              tone="secondary"
            >
              {t(m.ttsModelActionRetry)}
            </Button>
          ) : isAbsent ? (
            <Button
              aria-label={`${t(m.ttsModelActionDownload)} ${displayName}`}
              disabled={!canAct || isLoading}
              loading={isLoading}
              onClick={onDownload}
              size="compact"
              tone="subtle"
            >
              {isLoading ? null : <Icon icon={Download01Icon} size={13} />}
              <span>{t(m.ttsModelActionDownload)}</span>
            </Button>
          ) : null}

          <button
            aria-expanded={expanded}
            aria-label={displayName}
            className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground/60 transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setExpanded((value) => !value)}
            type="button"
          >
            <Icon
              className={cn(
                "transition-transform duration-150 motion-reduce:transition-none",
                expanded ? "rotate-0" : "-rotate-90",
              )}
              icon={ArrowDown01Icon}
              size={14}
            />
          </button>
        </div>
      </div>

      {isDownloading ? (
        <div className="px-4 pb-3">
          <div
            aria-label={t(m.downloadProgressLabel, { name: displayName })}
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={progressPercent}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
          >
            <div
              className={cn(
                "h-full w-full origin-left rounded-full bg-app-info transition-transform duration-200 motion-reduce:transition-none",
                isVerifying && "animate-pulse motion-reduce:animate-none",
              )}
              data-download-step={download?.step}
              style={{ transform: `scaleX(${progressPercent / 100})` }}
            />
          </div>
          <span aria-live="polite" className="sr-only">
            {liveAnnouncement}
          </span>
        </div>
      ) : null}

      {hasError && errorMessage ? (
        <div className="px-4 pb-3">
          <p className="text-xs text-app-danger" role="alert">
            {errorMessage}
          </p>
        </div>
      ) : null}

      <TtsModelCardDetails
        canAct={canAct}
        displayName={displayName}
        expanded={expanded}
        isDownloaded={isDownloaded}
        isLoadFailed={isLoadFailed}
        isOwner={isOwner}
        isRemoving={isRemoving}
        languagesSummary={languagesSummary}
        licenseName={licenseName}
        memoryBytes={memoryBytes}
        model={model}
        needsDisclosure={needsDisclosure}
        needsGpuVram={needsGpuVram}
        onRemoveRequest={onRemoveRequest}
        pendingAction={pendingAction}
        sampleRateKhz={sampleRateKhz}
        sizeLabel={sizeLabel}
      />
    </article>
  );
}

function TtsModelCardDetails({
  canAct,
  displayName,
  expanded,
  isDownloaded,
  isLoadFailed,
  isOwner,
  isRemoving,
  languagesSummary,
  licenseName,
  memoryBytes,
  model,
  needsDisclosure,
  needsGpuVram,
  onRemoveRequest,
  pendingAction,
  sampleRateKhz,
  sizeLabel,
}: {
  canAct: boolean;
  displayName: string;
  expanded: boolean;
  isDownloaded: boolean;
  isLoadFailed: boolean;
  isOwner: boolean;
  isRemoving: boolean;
  languagesSummary: string;
  licenseName: string;
  memoryBytes: number;
  model: TeamHubLocalTtsModel;
  needsDisclosure: boolean;
  needsGpuVram: boolean;
  onRemoveRequest: () => void;
  pendingAction?: string;
  sampleRateKhz?: number;
  sizeLabel: string;
}) {
  const t = useT();
  return (
    <AutoHeight open={expanded}>
      <div className="border-t border-border/40 bg-muted/20 px-5 py-4">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-x-6 gap-y-4 @lg:grid-cols-4">
            <SpecTile
              label={t(m.factLanguages)}
              subline={
                model.language_count > 4
                  ? t(m.factLanguagesMultilingual)
                  : undefined
              }
              value={languagesSummary}
            />
            <SpecTile
              label={t(m.factMemory)}
              subline={t(needsGpuVram ? m.factMemoryGpuOrCpu : m.factMemoryCpu)}
              value={formatSpeechSize(memoryBytes, t)}
            />
            <SpecTile
              label={t(isDownloaded ? m.factOnDisk : m.factDownload)}
              subline={t(m.factDiskSpace)}
              value={sizeLabel}
            />
            {model.voice_count || sampleRateKhz ? (
              <SpecTile
                label={t(m.ttsModelFactVoices)}
                subline={
                  sampleRateKhz
                    ? t(m.ttsModelPillSampleRate, { khz: sampleRateKhz })
                    : undefined
                }
                value={
                  model.voice_count
                    ? t(m.ttsModelVoicesCount, { count: model.voice_count })
                    : t(m.ttsModelPillSampleRate, { khz: sampleRateKhz! })
                }
              />
            ) : null}
          </div>

          <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border/40 pt-3.5 @lg:grid-cols-3">
            <MetaItem
              label={t(m.ttsModelFactPlayback)}
              value={
                model.streaming
                  ? t(m.ttsModelPillStreaming)
                  : t(m.ttsModelPillSentence)
              }
            />
            <MetaItem
              label={t(m.factDevice)}
              value={t(
                needsGpuVram ? m.factDeviceGpuOrCpu : m.factDeviceCpuOnly,
              )}
            />
            <MetaItem
              label={t(m.factLicense)}
              subline={
                needsDisclosure ? t(m.modelLicenseOptInNotice) : undefined
              }
              value={
                model.license_url ? (
                  <a
                    className="inline-flex max-w-full items-center gap-1 text-xs font-medium text-foreground/90 underline-offset-2 transition-colors hover:text-foreground hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    href={model.license_url}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    <span className="truncate">{licenseName}</span>
                    <Icon
                      className="shrink-0 text-muted-foreground"
                      icon={LinkSquare02Icon}
                      size={11}
                    />
                  </a>
                ) : (
                  licenseName
                )
              }
              wrapSubline
            />
          </div>

          {canAct && isOwner && (isDownloaded || isLoadFailed) ? (
            <div className="flex flex-wrap items-center gap-2 border-t border-border/40 pt-3">
              <Button
                aria-label={`${t(m.actionRemoveFromComputer)} ${displayName}`}
                data-voice-risk="never"
                disabled={isRemoving || pendingAction !== undefined}
                loading={isRemoving}
                onClick={onRemoveRequest}
                size="compact"
                tone="danger"
              >
                {t(m.actionRemoveFromComputer)}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </AutoHeight>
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
    <div className="flex flex-col gap-3 rounded-2xl border border-border/60 bg-card p-5 shadow-xs sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-1">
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
