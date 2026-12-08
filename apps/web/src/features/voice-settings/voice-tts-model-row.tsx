import {
  ArrowDown01Icon,
  InformationCircleIcon,
  LinkSquare02Icon,
  VolumeHighIcon,
} from "@hugeicons/core-free-icons";
import { useState, type ReactNode } from "react";
import { Link } from "react-router";

import { AutoHeight } from "@/components/ui/auto-height";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Hint } from "@/features/local-computer/computer-hint";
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

import { voiceModelRowKey } from "./use-voice-model-action-state";
import { VoiceModelFeatureBadge } from "./voice-model-feature-badge";
import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  formatLicenseDisplayName,
  formatSpeechDownloadPercent,
  formatSpeechDownloadStats,
  formatSpeechSize,
  isGpuDevice,
  speechModelDisplayName,
  useSteadyModelDownload,
} from "./voice-speech-copy";
import {
  requiresTtsLicenseDisclosure,
  ttsFallbackReasonCopy,
  ttsModelDescription,
  ttsModelDetailsMeta,
  ttsUnavailableMessage,
} from "./voice-tts-copy";

export interface VoiceTtsModelRowProps {
  canAct: boolean;
  canRefresh: boolean;
  computerId?: string;
  computerName?: string;
  computerOffline: boolean;
  engine: "local" | "system";
  getPendingAction?: (modelId: string) => string | undefined;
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
  refreshing: boolean;
  savingSettings: boolean;
  selectedModel?: TeamHubLocalTtsModel;
  /** Show the trailing System speech fallback row (true in Settings → Voice, false in Settings → Models). */
  showSystemSpeech?: boolean;
  tenantId: string;
  view?: TeamHubLocalTtsView;
}

/**
 * Unified Text-to-speech list card matching the Speech-to-text card
 * layout: local TTS model rows with status, inline download/use actions, and
 * expandable specs, followed by a System speech fallback row.
 */
export function VoiceTtsModelRow({
  canAct,
  canRefresh,
  computerId,
  computerName,
  computerOffline,
  engine,
  getPendingAction,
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
  refreshing,
  savingSettings,
  selectedModel,
  showSystemSpeech = true,
  tenantId,
  view,
}: VoiceTtsModelRowProps) {
  const t = useT();
  const resolvedName =
    computerName || view?.computer.display_name || t(m.tabLocal);

  let localContent: ReactNode;
  if (!localSpeech) {
    localContent = (
      <TtsUnavailableRow title={t(m.ttsUnavailableDeploymentTitle)}>
        {t(m.ttsUnavailableDeploymentBody)}
      </TtsUnavailableRow>
    );
  } else if (!computerId) {
    localContent = (
      <TtsUnavailableRow title={t(m.ttsUnavailableNoComputerTitle)}>
        <RichMessage
          message={m.ttsUnavailableNoComputerBody}
          tags={{
            link: (text: ReactNode) => (
              <ComputersLink tenantId={tenantId}>{text}</ComputersLink>
            ),
          }}
        />
      </TtsUnavailableRow>
    );
  } else if (isLoading && !view) {
    localContent = (
      <div aria-busy="true" className="divide-y divide-border/50" role="status">
        <div className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-8 rounded-lg" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-3 w-28" />
          </div>
          <Skeleton className="h-7 w-16 rounded-full" />
        </div>
        <div className="flex items-center gap-3 px-4 py-3">
          <Skeleton className="size-8 rounded-lg" />
          <div className="flex-1 space-y-1.5">
            <Skeleton className="h-4 w-44" />
            <Skeleton className="h-3 w-24" />
          </div>
          <Skeleton className="h-7 w-20 rounded-full" />
        </div>
      </div>
    );
  } else if (isError && !view) {
    localContent = (
      <TtsUnavailableRow
        extraAction={
          <Button onClick={onRetryQuery} size="compact" tone="secondary">
            {t(commonMessages.tryAgain)}
          </Button>
        }
        title={t(m.ttsUnavailableToolFailed)}
      >
        {t(m.ttsErrorServiceUnavailable)}
      </TtsUnavailableRow>
    );
  } else if (
    computerOffline &&
    (!view || !view.available || models.length === 0)
  ) {
    localContent = (
      <TtsUnavailableRow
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
      </TtsUnavailableRow>
    );
  } else if (view && !view.available) {
    const code = view.reason?.code;
    const title =
      code === "TTS_UNSUPPORTED"
        ? t(m.ttsUnavailableUnsupportedTitle)
        : t(m.ttsModelLabel);
    localContent = (
      <TtsUnavailableRow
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
      </TtsUnavailableRow>
    );
  } else {
    const runtime = view?.runtime;
    localContent = models.map((model) => {
      const isRuntimeFailed =
        runtime?.state === "error" &&
        (!runtime.active_model || runtime.active_model === model.id);
      const rowKey = voiceModelRowKey(computerId ?? "", model.id);
      return (
        <TtsModelListItem
          canAct={canAct && !computerOffline}
          isOwner={view?.viewer_is_owner !== false}
          isSelected={engine === "local" && selectedModel?.id === model.id}
          key={rowKey}
          model={model}
          onCancel={() => onCancel(model)}
          onDownload={() => onDownload(model)}
          onRemoveRequest={() => onRemoveRequest(model)}
          onUse={() => onSelectModel(model.id)}
          pendingAction={getPendingAction?.(model.id)}
          rowKey={rowKey}
          runtimeEffectiveDevice={
            runtime?.active_model === model.id
              ? runtime.effective_device
              : undefined
          }
          runtimeFailed={isRuntimeFailed}
          savingSettings={savingSettings}
        />
      );
    });
  }

  const runtime = view?.runtime;
  const fallbackNotice =
    engine === "local" &&
    runtime?.fallback_reason &&
    selectedModel &&
    selectedModel.id === runtime.active_model
      ? ttsFallbackReasonCopy(runtime.fallback_reason, t)
      : undefined;

  return (
    <div className="space-y-2" data-tts-model-row>
      <div className="divide-y divide-border/50 overflow-hidden rounded-2xl bg-card shadow-sm">
        {localContent}
        {showSystemSpeech ? (
          <SystemSpeechRow
            active={engine === "system"}
            onUse={onSwitchToSystem}
            savingSettings={savingSettings}
          />
        ) : null}
      </div>

      {fallbackNotice ? (
        <p className="px-1 text-xs text-muted-foreground" role="status">
          {fallbackNotice}
        </p>
      ) : null}
    </div>
  );
}

function TtsModelListItem({
  canAct,
  isOwner,
  isSelected,
  model,
  onCancel,
  onDownload,
  onRemoveRequest,
  onUse,
  pendingAction,
  rowKey,
  runtimeEffectiveDevice,
  runtimeFailed = false,
  savingSettings,
}: {
  canAct: boolean;
  isOwner: boolean;
  isSelected: boolean;
  model: TeamHubLocalTtsModel;
  onCancel: () => void;
  onDownload: () => void;
  onRemoveRequest: () => void;
  onUse: () => void;
  pendingAction?: string;
  rowKey: string;
  runtimeEffectiveDevice?: string | null;
  runtimeFailed?: boolean;
  savingSettings: boolean;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const { download } = useSteadyModelDownload(
    rowKey,
    model.state,
    model.download,
  );

  const displayName = speechModelDisplayName(model.name, model.id);
  const isDownloading =
    model.state === "downloading" || pendingAction === "download";
  const isFailed = model.state === "failed" && pendingAction !== "download";
  const isAbsent = model.state === "absent" && pendingAction !== "download";
  const isLoadFailed =
    !isDownloading &&
    !isAbsent &&
    !isFailed &&
    (runtimeFailed || Boolean(model.error?.message));
  const isLoading =
    (model.state === "loading" || pendingAction === "load") && !isLoadFailed;
  const isDownloaded =
    (model.state === "idle" || model.state === "loaded") && !isLoadFailed;
  const isInUse = !isLoadFailed && isSelected && (isDownloaded || isLoading);
  const hasError = isFailed || isLoadFailed;
  const errorMessage =
    model.error?.message ?? (runtimeFailed ? t(m.runtimeError) : undefined);

  const percent = formatSpeechDownloadPercent(download);
  const sizeLabel = formatSpeechSize(model.disk_size_bytes, t);
  const description = ttsModelDescription(model, t);
  const detailsMeta = ttsModelDetailsMeta(model);
  const needsDisclosure = requiresTtsLicenseDisclosure(model);
  const licenseName = formatLicenseDisplayName(model.license);
  const isOnComputer = isDownloaded || isLoading;
  const memoryBytes =
    model.vram_estimate_bytes > 0
      ? model.vram_estimate_bytes
      : model.ram_estimate_bytes;
  const languagesValue =
    model.language_count <= 10
      ? t(m.factLanguagesExact, { count: model.language_count })
      : t(m.modelLanguagesCount, { count: model.language_count });
  const languagesSubline =
    model.language_count <= 2
      ? t(m.factLanguagesBilingual)
      : t(m.factLanguagesMultilingual);
  const sampleRateKhz = model.sample_rate
    ? Math.round(model.sample_rate / 1000)
    : undefined;

  const deviceBadge =
    isInUse && runtimeEffectiveDevice
      ? isGpuDevice(runtimeEffectiveDevice as "cpu" | "cuda" | "metal")
        ? t(m.badgeGpu)
        : t(m.badgeCpu)
      : isInUse && !model.gpu_supported
        ? t(m.badgeCpu)
        : null;

  const statusDotClass = isInUse
    ? "bg-app-success"
    : isDownloading || isLoading
      ? "bg-app-info"
      : hasError
        ? "bg-app-danger"
        : undefined;

  const statusLabel =
    pendingAction === "cancel"
      ? t(m.endingCancel)
      : pendingAction === "remove"
        ? t(m.endingRemove)
        : isDownloading
          ? download
            ? formatSpeechDownloadStats(download, t)
            : t(m.statusDownloading)
          : isLoading
            ? t(m.statusLoading)
            : isLoadFailed
              ? t(m.statusLoadFailed)
              : isInUse
                ? t(m.statusInUse)
                : isFailed
                  ? t(m.statusFailed)
                  : undefined;

  const rowClasses = cn(
    "@container overflow-hidden transition-colors duration-150 motion-reduce:transition-none has-[button:focus-visible]:bg-muted/35",
    hasError
      ? "bg-[var(--app-status-danger-surface)]/30 hover:bg-[var(--app-status-danger-surface)]/45"
      : expanded
        ? "bg-muted/[0.14]"
        : "bg-card hover:bg-muted/30",
  );

  return (
    <article className={rowClasses} data-tts-model={model.id}>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3">
        <button
          aria-expanded={expanded}
          className="flex min-w-0 items-center gap-3 rounded-md text-left focus-visible:outline-none"
          onClick={() => setExpanded((value) => !value)}
          type="button"
        >
          <SpeechModelBrandIcon modelId={model.id} muted={hasError} />
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
                <span className="truncate text-sm font-medium text-foreground">
                  {displayName}
                </span>
                <Hint
                  align="start"
                  floating
                  placement="top"
                  text={
                    <span className="whitespace-pre-line">
                      {`${model.name}\n${description}`}
                    </span>
                  }
                >
                  <span
                    aria-hidden
                    className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground/50 transition-colors hover:text-muted-foreground"
                  >
                    <Icon icon={InformationCircleIcon} size={13} />
                  </span>
                </Hint>
              </span>
              <VoiceModelFeatureBadge modelId={model.id} />
            </span>
            <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-snug tabular-nums text-muted-foreground">
              {!isDownloading ? <span>{sizeLabel}</span> : null}
              {!isDownloading && statusLabel ? <span>{"·"}</span> : null}
              {statusLabel && statusDotClass ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    statusDotClass,
                  )}
                />
              ) : null}
              {statusLabel ? (
                <span
                  className={cn(
                    isInUse && "font-medium text-app-success",
                    hasError && "text-app-danger",
                    (isDownloading || isLoading) && "town-shimmer-text",
                  )}
                >
                  {statusLabel}
                </span>
              ) : null}
            </span>
          </span>
        </button>

        <div className="flex shrink-0 items-center gap-1.5">
          {isAbsent ? (
            <Button
              aria-label={`${t(m.ttsModelActionDownload)} ${displayName}`}
              disabled={!canAct || isLoading || pendingAction !== undefined}
              loading={isLoading}
              onClick={onDownload}
              size="compact"
              tone="subtle"
            >
              {t(m.ttsModelActionDownload)}
            </Button>
          ) : null}

          {isDownloading ? (
            <Button
              aria-label={`${t(m.ttsModelActionCancel)} ${displayName}`}
              disabled={!canAct || pendingAction === "cancel"}
              loading={pendingAction === "cancel"}
              onClick={onCancel}
              size="compact"
              tone="secondary"
            >
              {t(m.ttsModelActionCancel)}
            </Button>
          ) : null}

          {isDownloaded && !isInUse ? (
            <Button
              aria-label={`${t(m.actionUse)} ${displayName}`}
              disabled={savingSettings || pendingAction !== undefined}
              onClick={onUse}
              size="compact"
              tone="primary"
            >
              {t(m.actionUse)}
            </Button>
          ) : null}

          {isInUse && deviceBadge ? (
            <span className="inline-flex h-6 items-center rounded-full bg-muted/80 px-2 text-[11px] font-medium text-muted-foreground">
              {deviceBadge}
            </span>
          ) : null}

          {isFailed ? (
            <Button
              aria-label={`${t(m.ttsModelActionRetry)} ${displayName}`}
              disabled={!canAct || pendingAction !== undefined}
              onClick={onDownload}
              size="compact"
              tone="secondary"
            >
              {t(m.ttsModelActionRetry)}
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
                "transition-transform duration-150",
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
            aria-valuenow={percent}
            className="h-1.5 w-full overflow-hidden rounded-full bg-muted"
            role="progressbar"
          >
            <div
              className="h-full rounded-full bg-app-info transition-[width] duration-200 motion-reduce:transition-none"
              style={{ width: `${Math.max(4, percent)}%` }}
            />
          </div>
        </div>
      ) : null}

      {hasError && errorMessage ? (
        <div className="px-4 pb-3">
          <p className="text-xs text-app-danger" role="alert">
            {errorMessage}
          </p>
        </div>
      ) : null}

      <AutoHeight open={expanded}>
        <div className="border-t border-border/40 bg-muted/20 px-5 py-4">
          <div className="space-y-4">
            <div
              className={cn(
                "grid grid-cols-2 gap-x-6 gap-y-4",
                detailsMeta.parameters ? "@lg:grid-cols-4" : "@lg:grid-cols-3",
              )}
            >
              {detailsMeta.parameters ? (
                <SpecTile
                  label={t(m.factParameters)}
                  value={detailsMeta.parameters}
                />
              ) : null}
              <SpecTile
                label={t(m.factMemory)}
                subline={t(
                  model.gpu_supported ? m.factMemoryGpuOrCpu : m.factMemoryCpu,
                )}
                value={formatSpeechSize(memoryBytes, t)}
              />
              <SpecTile
                label={t(isOnComputer ? m.factOnDisk : m.factDownload)}
                subline={t(m.factDiskSpace)}
                value={sizeLabel}
              />
              <SpecTile
                label={t(m.factLanguages)}
                subline={languagesSubline}
                value={languagesValue}
              />
            </div>

            <div className="grid grid-cols-2 gap-x-6 gap-y-3 border-t border-border/40 pt-3.5 @lg:grid-cols-4">
              {detailsMeta.publisher ? (
                <MetaItem
                  label={t(m.factPublisher)}
                  value={detailsMeta.publisher}
                />
              ) : null}
              <MetaItem label={t(m.factEngine)} value={model.engine} />
              <MetaItem
                label={t(m.factDevice)}
                value={t(
                  model.gpu_supported
                    ? m.factDeviceGpuOrCpu
                    : m.factDeviceCpuOnly,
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

            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 border-t border-border/40 pt-3 text-xs">
              <div className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-2">
                {detailsMeta.sourceUrl && detailsMeta.sourceLabel ? (
                  <a
                    className="inline-flex max-w-full items-center gap-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    href={detailsMeta.sourceUrl}
                    rel="noopener noreferrer"
                    target="_blank"
                  >
                    <span className="truncate">{detailsMeta.sourceLabel}</span>
                    <Icon
                      className="shrink-0"
                      icon={LinkSquare02Icon}
                      size={12}
                    />
                  </a>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                {detailsMeta.quant ? (
                  <code className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 font-mono text-[11px] font-medium text-muted-foreground">
                    {detailsMeta.quant}
                  </code>
                ) : null}
                {sampleRateKhz ? (
                  <span className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 font-mono text-[11px] font-medium text-muted-foreground">
                    {t(m.ttsModelPillSampleRate, { khz: sampleRateKhz })}
                  </span>
                ) : null}
                <span className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground">
                  {model.streaming
                    ? t(m.ttsModelPillStreaming)
                    : t(m.ttsModelPillSentence)}
                </span>
                <span className="inline-flex h-5 items-center rounded-md bg-muted/75 px-2 text-[11px] font-medium text-muted-foreground">
                  {t(m.capabilityTts)}
                </span>
              </div>
            </div>

            {!isOwner ? (
              <p className="text-[11px] text-muted-foreground">
                {t(m.ttsUnavailableReadOnly)}
              </p>
            ) : null}

            {canAct && (isDownloaded || isLoadFailed) ? (
              <div className="flex flex-wrap items-center gap-2 border-t border-border/40 pt-3">
                <Button
                  aria-label={`${t(m.actionRemoveFromComputer)} ${displayName}`}
                  data-voice-risk="never"
                  disabled={pendingAction !== undefined}
                  loading={pendingAction === "remove"}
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
    </article>
  );
}

function SystemSpeechRow({
  active,
  onUse,
  savingSettings,
}: {
  active: boolean;
  onUse: () => void;
  savingSettings: boolean;
}) {
  const t = useT();
  return (
    <article
      className="bg-card transition-colors duration-150 hover:bg-muted/30"
      data-tts-model="system-speech"
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-4 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted/35 text-foreground/75 ring-1 ring-inset ring-border/45"
          >
            <Icon icon={VolumeHighIcon} size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-foreground">
              {t(m.ttsEngineSystem)}
            </p>
            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs leading-snug text-muted-foreground">
              {active ? (
                <>
                  <span
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-app-success"
                  />
                  <span className="font-medium text-app-success">
                    {t(m.statusInUse)}
                  </span>
                  <span>{"·"}</span>
                </>
              ) : null}
              <span>{t(m.ttsEngineSystemHint)}</span>
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {!active ? (
            <Button
              aria-label={`${t(m.actionUse)} ${t(m.ttsEngineSystem)}`}
              disabled={savingSettings}
              onClick={onUse}
              size="compact"
              tone="primary"
            >
              {t(m.actionUse)}
            </Button>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function TtsUnavailableRow({
  children,
  extraAction,
  title,
}: {
  children: ReactNode;
  extraAction?: ReactNode;
  title: string;
}) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-sm font-medium text-foreground">{title}</p>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {children}
        </p>
      </div>
      {extraAction ? (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {extraAction}
        </div>
      ) : null}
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
                name: speechModelDisplayName(
                  licenseTarget.name,
                  licenseTarget.id,
                ),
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
              name: speechModelDisplayName(deleteTarget.name, deleteTarget.id),
              size: formatSpeechSize(deleteTarget.disk_size_bytes, t),
            })}
          </p>
        </ModalDialog>
      ) : null}
    </>
  );
}
