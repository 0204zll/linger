import {
  ArrowDown01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  Loading03Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { BrandMark } from "@/components/ui/brand-mark";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ModalDialog } from "@/components/ui/modal-dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type DesktopChangelogEntry,
  type DesktopChangelogFeed,
  type DesktopUpdateActionKind,
  type DesktopUpdateBridge,
  type DesktopUpdateState,
  useDesktopUpdate,
} from "@/features/auth/desktop-update";
import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Language, type Translate } from "@/i18n/language";
import { useTranslation } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { desktopChangelogMessages as m } from "./desktop-changelog.messages";

const GITHUB_RELEASES_URL = "https://github.com/simplexai-labs/linger/releases";

type UpdatableState = Extract<
  DesktopUpdateState,
  { kind: "downloading" | "ready" | "waiting" | "installing" | "available" }
>;

interface RailVersionRow {
  readonly version: string;
  readonly publishedAt?: string;
  readonly entry?: DesktopChangelogEntry;
}

function isUpdatableState(
  state: DesktopUpdateState | undefined,
): state is UpdatableState {
  return (
    state?.kind === "ready" ||
    state?.kind === "waiting" ||
    state?.kind === "downloading" ||
    state?.kind === "installing" ||
    state?.kind === "available"
  );
}

function baseSemverOf(version: string): string {
  const dash = version.indexOf("-");
  return dash === -1 ? version : version.slice(0, dash);
}

function findChangelogEntry(
  releases: readonly DesktopChangelogEntry[],
  version: string,
): DesktopChangelogEntry | undefined {
  const exact = releases.find((entry) => entry.version === version);
  if (exact) return exact;
  if (version.includes("-")) {
    const base = baseSemverOf(version);
    return releases.find((entry) => entry.version === base);
  }
  return undefined;
}

function formatReleaseDate(
  isoDate: string,
  language: Language,
  short: boolean,
): string {
  const [year, month, day] = isoDate.split("-").map(Number);
  if (
    !year ||
    !month ||
    !day ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return isoDate;
  }
  const utcDate = new Date(Date.UTC(year, month - 1, day));
  const locale = formatLocale(language);
  return new Intl.DateTimeFormat(
    locale,
    short
      ? { month: "short", day: "numeric", timeZone: "UTC" }
      : { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" },
  ).format(utcDate);
}

function resolveUpdateAction(state: UpdatableState): DesktopUpdateActionKind {
  if (state.action) return state.action;
  if (state.kind === "available") return "download-shell";
  if (state.scope === "web") return "reload-page";
  if (state.scope === "backend") return "restart-services";
  return "restart-app";
}

function resolveScopeText(
  state: DesktopUpdateState | undefined,
  isViewingTarget: boolean,
  t: Translate,
): string {
  if (!state || state.kind === "idle" || state.kind === "checking") return "";
  if (state.kind === "failed") return t(m.scopeFailed);
  if (!isViewingTarget) return "";
  if (state.kind === "waiting") return t(m.scopeWaiting);
  if (state.kind === "downloading") return t(m.scopeDownloading);
  if (state.kind === "installing") return t(m.scopeInstalling);
  switch (resolveUpdateAction(state)) {
    case "reload-page":
      return t(m.scopeReloadPage);
    case "restart-services":
      return t(m.scopeRestartServices);
    case "download-shell":
      return t(m.scopeDownloadShell);
    default:
      return t(m.scopeRestartApp);
  }
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest("button, a, input, textarea, select, [role='button']"),
  );
}

const cachedFeedByBridge = new WeakMap<
  DesktopUpdateBridge,
  DesktopChangelogFeed | null
>();

/** Two-pane Swiss editorial monograph release notes and update dialog (v5.2). */
export function DesktopChangelogDialog() {
  const desktop = useDesktopUpdate();
  const { language, t } = useTranslation();
  const titleId = useId();
  const frameRef = useRef<HTMLDivElement>(null);

  // Move initial focus from showModal()'s first tabbable button to the dialog
  // container so pressing Enter immediately activates the ready install CTA.
  useEffect(() => {
    if (!desktop?.changelogOpen) return;
    const frame = frameRef.current;
    if (!frame) return;
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
    frame.focus({ focusVisible: false });
  }, [desktop?.changelogOpen]);

  const state = desktop?.state;
  const info = desktop?.info;
  const bridge = desktop?.bridge;
  const currentVersion = desktop?.version ?? "";
  const updatable = isUpdatableState(state) ? state : undefined;

  const [changelog, setChangelog] = useState<
    DesktopChangelogFeed | null | undefined
  >(() => (bridge ? cachedFeedByBridge.get(bridge) : undefined));
  const [changelogLoading, setChangelogLoading] = useState(false);

  const targetForFetch =
    desktop?.initialChangelogVersion ?? updatable?.version ?? currentVersion;

  useEffect(() => {
    if (!desktop?.changelogOpen) return;
    if (!bridge?.getChangelog) {
      setChangelog(null);
      return;
    }
    const cached = cachedFeedByBridge.get(bridge);
    const hasTarget =
      cached &&
      (!targetForFetch ||
        Boolean(findChangelogEntry(cached.releases, targetForFetch)));
    if (
      cached !== undefined &&
      (cached === null ? !targetForFetch : hasTarget)
    ) {
      setChangelog(cached);
      return;
    }
    let active = true;
    setChangelogLoading(true);
    void bridge
      .getChangelog()
      .then((feed) => {
        if (!active) return;
        const next = feed ?? null;
        cachedFeedByBridge.set(bridge, next);
        setChangelog(next);
      })
      .catch(() => {
        if (!active) return;
        setChangelog((previous) => previous ?? null);
      })
      .finally(() => {
        if (active) setChangelogLoading(false);
      });
    return () => {
      active = false;
    };
  }, [bridge, desktop?.changelogOpen, targetForFetch]);

  const releases = useMemo(
    () => changelog?.releases ?? [],
    [changelog?.releases],
  );

  // Active updatable versions take precedence over an unacknowledged rollback
  // notice so a subsequent hotfix or shell release stays selected by default.
  const defaultSelectedVersion = useMemo(() => {
    if (desktop?.initialChangelogVersion) {
      return desktop.initialChangelogVersion;
    }
    if (updatable) return updatable.version;
    if (info?.rollbackNotice) return info.rollbackNotice.toVersion;
    return releases[0]?.version ?? currentVersion;
  }, [
    currentVersion,
    desktop?.initialChangelogVersion,
    info?.rollbackNotice,
    releases,
    updatable,
  ]);

  const rows: RailVersionRow[] = useMemo(() => {
    const items: RailVersionRow[] = releases.map((entry) => ({
      version: entry.version,
      publishedAt: entry.publishedAt,
      entry,
    }));
    const neededTop = updatable?.version ?? defaultSelectedVersion;
    if (neededTop && !items.some((row) => row.version === neededTop)) {
      const matched = findChangelogEntry(releases, neededTop);
      items.unshift({
        version: neededTop,
        publishedAt: matched?.publishedAt,
        entry: matched,
      });
    }
    if (items.length === 0 && currentVersion) {
      items.push({ version: currentVersion });
    }
    return items;
  }, [currentVersion, defaultSelectedVersion, releases, updatable?.version]);

  const [selectedVersion, setSelectedVersion] = useState(
    defaultSelectedVersion,
  );
  const [fixesOpen, setFixesOpen] = useState(false);
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const activeVersion = rows.some((row) => row.version === selectedVersion)
    ? selectedVersion
    : (rows[0]?.version ?? currentVersion);

  const activeRow = rows.find((row) => row.version === activeVersion);
  const activeEntry = activeRow?.entry;
  const isInstalling = state?.kind === "installing";
  const isViewingTarget = Boolean(
    updatable && activeVersion === updatable.version,
  );
  const isViewingCurrent = activeVersion === currentVersion;
  const isViewingJustUpdated = Boolean(
    isViewingCurrent && desktop?.isPostUpdateUnseen,
  );

  useEffect(() => {
    setSelectedVersion(defaultSelectedVersion);
    setFixesOpen(false);
  }, [defaultSelectedVersion]);

  useEffect(() => {
    if (!desktop?.changelogOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        if (rows.length <= 1) return;
        const target = event.target;
        if (
          target instanceof HTMLElement &&
          target.closest("input, textarea, select")
        ) {
          return;
        }
        event.preventDefault();
        const currentIndex = rows.findIndex(
          (row) => row.version === activeVersion,
        );
        const nextIndex =
          event.key === "ArrowDown"
            ? Math.min(rows.length - 1, currentIndex + 1)
            : Math.max(0, currentIndex - 1);
        const nextVersion = rows[nextIndex]?.version;
        if (nextVersion && nextVersion !== activeVersion) {
          setSelectedVersion(nextVersion);
          setFixesOpen(false);
        }
        return;
      }
      if (
        event.key === "Enter" &&
        !event.isComposing &&
        event.keyCode !== 229 &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        isViewingTarget &&
        state?.kind === "ready" &&
        !isInteractiveTarget(event.target)
      ) {
        event.preventDefault();
        desktop.install();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeVersion, desktop, isViewingTarget, rows, state?.kind]);

  if (
    !desktop?.changelogOpen ||
    !desktop.closeChangelog ||
    !desktop.dismissRollbackNotice
  ) {
    return null;
  }
  const { closeChangelog, dismissRollbackNotice } = desktop;

  const localeBlock = activeEntry
    ? language === "zh-CN"
      ? activeEntry.zh
      : activeEntry.en
    : undefined;
  const highlights = localeBlock ? localeBlock.highlights.slice(0, 3) : [];
  const fixes = localeBlock?.fixes ?? [];

  const datePart = activeRow?.publishedAt
    ? formatReleaseDate(activeRow.publishedAt, language, false)
    : t(m.latestLabel);
  const scopePart = resolveScopeText(state, isViewingTarget, t);
  const eyebrow = scopePart ? `${datePart} · ${scopePart}` : datePart;

  let stateTag: {
    readonly tone: "bronze" | "sage" | "neutral" | "danger";
    readonly text: string;
  };
  if (state?.kind === "failed" && activeVersion === rows[0]?.version) {
    stateTag = { tone: "danger", text: t(m.tagFailed) };
  } else if (isViewingTarget && updatable) {
    if (updatable.kind === "waiting") {
      stateTag = { tone: "neutral", text: t(m.tagWaiting) };
    } else if (updatable.kind === "available") {
      stateTag = { tone: "bronze", text: t(m.tagInstaller) };
    } else if (updatable.kind === "downloading") {
      stateTag = { tone: "bronze", text: t(m.tagDownloading) };
    } else if (updatable.kind === "installing") {
      stateTag = { tone: "bronze", text: t(m.tagInstalling) };
    } else {
      stateTag = { tone: "bronze", text: t(m.tagAvailable) };
    }
  } else if (isViewingJustUpdated) {
    stateTag = { tone: "sage", text: t(m.tagJustUpdated) };
  } else if (isViewingCurrent) {
    stateTag = { tone: "sage", text: t(m.tagCurrent) };
  } else {
    stateTag = { tone: "neutral", text: t(m.tagArchive) };
  }

  const readyActionLabel = (() => {
    if (!updatable || updatable.kind !== "ready") return "";
    switch (resolveUpdateAction(updatable)) {
      case "reload-page":
        return t(m.reloadToUpdate);
      case "restart-services":
        return t(m.updateNow);
      default:
        return t(m.restartToUpdate);
    }
  })();

  const downloadProgress =
    isViewingTarget && state?.kind === "downloading"
      ? state.progress
      : undefined;
  const downloadPercent =
    downloadProgress && downloadProgress.bytesTotal > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round(
              (downloadProgress.bytesDownloaded / downloadProgress.bytesTotal) *
                100,
            ),
          ),
        )
      : null;

  return (
    <ModalDialog
      ariaLabel={t(m.dialogLabel)}
      className="desktop-changelog-dialog"
      closeOnBackdrop={!isInstalling}
      onClose={closeChangelog}
    >
      <div
        aria-labelledby={titleId}
        className="grid min-h-[404px] max-h-[min(560px,calc(100dvh-56px))] grid-cols-1 grid-rows-[auto_minmax(0,1fr)] outline-none sm:grid-cols-[168px_minmax(0,1fr)] sm:grid-rows-1"
        data-testid="desktop-changelog-dialog"
        ref={frameRef}
        tabIndex={-1}
      >
        {/* Left pure-typography version rail */}
        <aside className="flex min-h-0 flex-col border-b border-border bg-sidebar sm:border-r sm:border-b-0">
          <div className="flex items-center gap-2 px-4 pt-3.5 pb-2 text-[12.5px] font-semibold tracking-[0.01em] text-app-muted sm:pt-5 sm:pb-3.5">
            <BrandMark className="shrink-0" decorative />
            <span>{t(m.releasesHeading)}</span>
          </div>

          <div className="flex min-h-0 flex-1 flex-row gap-1 overflow-x-auto overflow-y-hidden px-3 pb-2.5 sm:flex-col sm:gap-[3px] sm:overflow-x-hidden sm:overflow-y-auto sm:px-2.5 sm:pt-0.5 sm:pb-3">
            {rows.map((row) => {
              const isSelected = row.version === activeVersion;
              const isRowUpdate = Boolean(
                updatable && row.version === updatable.version,
              );
              const isRowCurrent = row.version === currentVersion;
              const isRowJustUpdated = Boolean(
                isRowCurrent && desktop.isPostUpdateUnseen,
              );
              const shortDate = row.publishedAt
                ? formatReleaseDate(row.publishedAt, language, true)
                : t(m.latestLabel);
              return (
                <button
                  aria-current={isSelected ? "true" : undefined}
                  className={cn(
                    "relative shrink-0 cursor-pointer rounded-[9px] border-0 px-3 py-2 text-left transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none sm:w-full sm:py-[9px] sm:pr-2.5 sm:pl-3.5",
                    isSelected
                      ? "desktop-update-ver-active bg-card shadow-sm"
                      : "bg-transparent hover:bg-sidebar-muted/65",
                  )}
                  key={row.version}
                  onClick={() => {
                    setSelectedVersion(row.version);
                    setFixesOpen(false);
                  }}
                  type="button"
                >
                  <div className="text-[13.5px] leading-[18px] font-semibold text-app-ink tabular-nums">
                    {row.version}
                  </div>
                  <div className="mt-0.5 truncate text-[11.5px] leading-4 text-app-muted tabular-nums">
                    {shortDate}
                    {isRowUpdate ? (
                      <>
                        {" · "}
                        <span className="text-app-warning">
                          {t(m.railUpdateStatus)}
                        </span>
                      </>
                    ) : isRowJustUpdated ? (
                      <>
                        {" · "}
                        <span className="text-app-success">
                          {t(m.railJustUpdatedStatus)}
                        </span>
                      </>
                    ) : isRowCurrent ? (
                      <>
                        {" · "}
                        <span className="text-app-success">
                          {t(m.railCurrentStatus)}
                        </span>
                      </>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>

          <div className="hidden items-center gap-[5px] border-t border-border px-3.5 py-[11px] text-[11px] text-app-muted sm:flex">
            <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border-hover bg-card px-1 text-[10px] leading-none text-app-muted">
              ↑
            </kbd>
            <kbd className="inline-flex h-4 min-w-4 items-center justify-center rounded border border-border-hover bg-card px-1 text-[10px] leading-none text-app-muted">
              ↓
            </kbd>
            <span>{t(m.switchVersionHint)}</span>
          </div>
        </aside>

        {/* Right editorial monograph pane */}
        <section className="flex min-h-0 min-w-0 flex-col bg-card">
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border/60 bg-gradient-to-b from-background to-card px-[18px] pt-5 pb-4 sm:px-7 sm:pt-[22px] sm:pb-[17px]">
            <div className="min-w-0">
              <p className="mb-[5px] text-xs leading-4 tracking-[0.015em] text-app-muted tabular-nums">
                {eyebrow}
              </p>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2
                  className="text-2xl leading-[29px] font-semibold tracking-[-0.03em] text-app-ink tabular-nums"
                  id={titleId}
                >
                  Linger {activeVersion}
                </h2>
                <span
                  className={cn(
                    "inline-flex h-[21px] items-center rounded-[5px] border px-2 text-[11.5px] leading-none font-medium",
                    stateTag.tone === "bronze" &&
                      "border-(--app-status-warning-border) bg-(--app-status-warning-surface) text-app-warning",
                    stateTag.tone === "sage" &&
                      "border-(--app-status-success-border) bg-(--app-status-success-surface) text-app-success",
                    stateTag.tone === "danger" &&
                      "border-(--app-status-danger-border) bg-(--app-status-danger-surface) text-app-danger",
                    stateTag.tone === "neutral" &&
                      "border-border bg-muted text-app-muted",
                  )}
                >
                  {stateTag.text}
                </span>
              </div>
            </div>
            <button
              aria-label={t(commonMessages.close)}
              className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] border-0 bg-transparent text-app-muted transition-colors duration-150 hover:bg-muted hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none disabled:pointer-events-none disabled:opacity-35 motion-reduce:transition-none"
              data-voice-close
              disabled={isInstalling}
              onClick={closeChangelog}
              type="button"
            >
              <Icon icon={Cancel01Icon} size={16} />
            </button>
          </header>

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-[18px] pt-2 pb-5 sm:px-7">
            {/* Render rollback notice independently so it never hides waiting/failed banners. */}
            {info?.rollbackNotice ? (
              <div
                className="mt-2.5 mb-1 flex items-center justify-between gap-3 rounded-[10px] border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-3.5 py-[11px] text-[12.5px] leading-[18px] text-app-warning"
                role="status"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">
                    {t(m.rollbackBannerTitle, {
                      version: info.rollbackNotice.toVersion,
                    })}
                  </div>
                  <div className="mt-0.5 text-xs break-words opacity-85">
                    {info.rollbackNotice.reason}
                  </div>
                </div>
                <button
                  aria-label={t(m.dismissRollback)}
                  className="inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent text-app-warning/75 transition-colors duration-150 hover:bg-(--app-status-warning-border)/35 hover:text-app-warning focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
                  data-voice-close
                  onClick={dismissRollbackNotice}
                  title={t(m.dismissRollback)}
                  type="button"
                >
                  <Icon icon={Cancel01Icon} size={14} />
                </button>
              </div>
            ) : null}

            {isViewingTarget && state?.kind === "waiting" ? (
              <div
                className="mt-2.5 mb-1 flex items-center justify-between gap-3 rounded-[10px] border border-border bg-muted/70 px-3.5 py-[11px] text-[12.5px] leading-[18px] text-app-ink"
                role="status"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{t(m.waitingBannerTitle)}</div>
                  <div className="mt-0.5 text-xs text-app-muted">
                    {t(m.waitingBannerBody)}
                  </div>
                </div>
              </div>
            ) : state?.kind === "failed" ? (
              <div
                className="mt-2.5 mb-1 flex items-center justify-between gap-3 rounded-[10px] border border-(--app-status-danger-border) bg-(--app-status-danger-surface) px-3.5 py-[11px] text-[12.5px] leading-[18px] text-app-danger"
                role="alert"
              >
                <div className="min-w-0 flex-1">
                  <div className="font-semibold">{t(m.failedBannerTitle)}</div>
                  <div className="mt-0.5 text-xs break-words opacity-85">
                    {state.error}
                  </div>
                </div>
              </div>
            ) : null}

            {changelogLoading && !localeBlock ? (
              <div
                aria-busy="true"
                aria-label={t(m.loadingNotes)}
                className="flex flex-col gap-4 pt-6 pb-[18px]"
                role="status"
              >
                <Skeleton className="h-5 w-44" />
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-5 w-52" />
                <Skeleton className="h-4 w-5/6" />
              </div>
            ) : !localeBlock ? (
              <div className="pt-6 pb-[18px]">
                <div className="text-[15px] leading-[22px] font-semibold text-app-ink">
                  {t(m.fallbackTitle)}
                </div>
                <p className="mt-1 text-[13px] leading-5 text-app-muted">
                  {t(m.fallbackBody)}
                </p>
              </div>
            ) : (
              <>
                <div className="flex flex-col">
                  {highlights.map((highlight, index) => {
                    const num = String(index + 1).padStart(2, "0");
                    const imageKey = `${activeVersion}:${index}:${highlight.image ?? ""}`;
                    const showImage = Boolean(
                      highlight.image && !failedImages.has(imageKey),
                    );
                    if (showImage && highlight.image) {
                      return (
                        <article
                          className="desktop-update-hl-row desktop-update-hl-row--img relative flex flex-col gap-[13px] pt-3.5 pb-4"
                          key={`${activeVersion}-${index}`}
                        >
                          <div className="h-28 w-full overflow-hidden rounded-[11px] border border-border bg-background">
                            <img
                              alt=""
                              className="block size-full object-cover"
                              onError={() => {
                                setFailedImages((previous) => {
                                  const next = new Set(previous);
                                  next.add(imageKey);
                                  return next;
                                });
                              }}
                              src={highlight.image}
                            />
                          </div>
                          <div className="flex w-full items-start gap-4">
                            <span
                              aria-hidden="true"
                              className="w-6 shrink-0 pt-[3px] font-(family-name:--app-font-mono) text-xs leading-[18px] font-medium tracking-[0.03em] text-app-muted/70 tabular-nums select-none"
                            >
                              {num}
                            </span>
                            <div className="min-w-0 flex-1">
                              <div className="text-[15px] leading-[22px] font-semibold tracking-[-0.015em] text-app-ink">
                                {highlight.title}
                              </div>
                              <p className="mt-[3px] text-[13px] leading-5 text-app-muted">
                                {highlight.summary}
                              </p>
                            </div>
                          </div>
                        </article>
                      );
                    }
                    return (
                      <article
                        className="desktop-update-hl-row relative flex items-start gap-4 py-4"
                        key={`${activeVersion}-${index}`}
                      >
                        <span
                          aria-hidden="true"
                          className="w-6 shrink-0 pt-[3px] font-(family-name:--app-font-mono) text-xs leading-[18px] font-medium tracking-[0.03em] text-app-muted/70 tabular-nums select-none"
                        >
                          {num}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="text-[15px] leading-[22px] font-semibold tracking-[-0.015em] text-app-ink">
                            {highlight.title}
                          </div>
                          <p className="mt-[3px] text-[13px] leading-5 text-app-muted">
                            {highlight.summary}
                          </p>
                        </div>
                      </article>
                    );
                  })}
                </div>

                {fixes.length > 0 ? (
                  <div className="mt-0.5 border-t border-border/60 pt-[13px]">
                    <button
                      aria-expanded={fixesOpen}
                      className="inline-flex cursor-pointer items-center gap-1.5 border-0 bg-transparent py-0.5 text-[12.5px] font-medium text-app-muted transition-colors duration-150 hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
                      onClick={() => setFixesOpen((open) => !open)}
                      type="button"
                    >
                      <span>{t(m.fixesHeading)}</span>
                      <span className="inline-flex h-[17px] items-center rounded bg-muted px-[5px] text-[11px] text-app-muted tabular-nums">
                        {fixes.length}
                      </span>
                      <span
                        aria-hidden="true"
                        className={cn(
                          "inline-flex transition-transform duration-150 motion-reduce:transition-none",
                          fixesOpen && "rotate-180",
                        )}
                      >
                        <Icon icon={ArrowDown01Icon} size={12} />
                      </span>
                    </button>
                    {fixesOpen ? (
                      <ul className="desktop-update-fixes-list mt-2.5 list-none space-y-[5px] rounded-[10px] border border-border/60 bg-background px-3.5 py-2.5 text-[12.5px] leading-5 text-app-muted">
                        {fixes.map((fix, index) => (
                          <li className="relative pl-4" key={index}>
                            {fix}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>

          <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border/60 bg-background px-[18px] py-[13px] sm:px-7">
            {/* Installing always occupies the footer across version switches because close is locked. */}
            {isInstalling ? (
              <div className="flex flex-1 flex-col gap-1.5" role="status">
                <div className="flex items-center justify-between gap-2 text-xs text-app-muted tabular-nums">
                  <span className="inline-flex items-center gap-1.5 font-semibold text-app-ink">
                    <Icon
                      className="animate-spin motion-reduce:animate-none"
                      icon={Loading03Icon}
                      size={13}
                    />
                    <span>{t(m.applyingProgress)}</span>
                  </span>
                </div>
                <div className="relative h-[3.5px] overflow-hidden rounded-full bg-border">
                  <div className="h-full w-full rounded-full bg-app-ink" />
                </div>
              </div>
            ) : isViewingTarget && state?.kind === "downloading" ? (
              <div className="flex flex-1 flex-col gap-1.5" role="status">
                <div className="flex items-center justify-between gap-2 text-xs text-app-muted tabular-nums">
                  <span>
                    {downloadProgress?.changedModules &&
                    downloadProgress.changedModules.length > 0
                      ? t(m.downloadingWithModules, {
                          modules: downloadProgress.changedModules.join(" + "),
                        })
                      : t(m.downloadingGeneric)}
                  </span>
                  {downloadPercent !== null ? (
                    <span className="font-semibold text-app-ink">
                      {downloadPercent}%
                    </span>
                  ) : null}
                </div>
                <div className="relative h-[3.5px] overflow-hidden rounded-full bg-border">
                  {downloadPercent !== null ? (
                    <div
                      className="h-full rounded-full bg-app-ink transition-[width] duration-200 motion-reduce:transition-none"
                      style={{ width: `${downloadPercent}%` }}
                    />
                  ) : (
                    <div className="desktop-update-progress-indeterminate h-full rounded-full bg-app-ink" />
                  )}
                </div>
              </div>
            ) : (
              <>
                <a
                  className="inline-flex items-center gap-1 text-[12.5px] whitespace-nowrap text-app-muted no-underline transition-colors duration-150 hover:text-app-ink focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none motion-reduce:transition-none"
                  href={GITHUB_RELEASES_URL}
                  rel="noopener noreferrer"
                  target="_blank"
                >
                  <span>{t(m.githubLink)}</span>
                  <Icon icon={ArrowUpRight01Icon} size={13} />
                </a>

                <div className="flex flex-wrap items-center justify-end gap-2">
                  {state?.kind === "failed" ? (
                    <>
                      <Button
                        data-voice-close
                        onClick={closeChangelog}
                        tone="secondary"
                      >
                        {t(commonMessages.close)}
                      </Button>
                      <Button onClick={desktop.check} tone="primary">
                        {t(m.retryCheck)}
                      </Button>
                    </>
                  ) : isViewingTarget && state?.kind === "waiting" ? (
                    <>
                      <Button
                        data-voice-close
                        onClick={closeChangelog}
                        tone="secondary"
                      >
                        {t(m.later)}
                      </Button>
                      <Button disabled tone="secondary">
                        {t(m.waitingIdleButton)}
                      </Button>
                    </>
                  ) : isViewingTarget && state?.kind === "available" ? (
                    <>
                      <Button
                        data-voice-close
                        onClick={closeChangelog}
                        tone="secondary"
                      >
                        {t(m.later)}
                      </Button>
                      <Button
                        className="gap-1.5"
                        onClick={() => {
                          desktop.install();
                          closeChangelog();
                        }}
                        tone="primary"
                      >
                        <span>{t(m.downloadInstaller)}</span>
                        <Icon icon={ArrowUpRight01Icon} size={13} />
                      </Button>
                    </>
                  ) : isViewingTarget && state?.kind === "ready" ? (
                    <>
                      <Button
                        data-voice-close
                        onClick={closeChangelog}
                        tone="secondary"
                      >
                        {t(m.later)}
                      </Button>
                      <Button
                        className="gap-1.5"
                        data-voice-risk="confirm"
                        onClick={desktop.install}
                        tone="primary"
                      >
                        <span>{readyActionLabel}</span>
                        <span
                          aria-hidden="true"
                          className="rounded border border-primary-foreground/25 px-1 text-[10px] leading-[15px] opacity-65"
                        >
                          ↵
                        </span>
                      </Button>
                    </>
                  ) : (
                    <Button
                      data-voice-close
                      onClick={() => {
                        if (!updatable && info?.rollbackNotice) {
                          dismissRollbackNotice();
                        }
                        closeChangelog();
                      }}
                      tone="primary"
                    >
                      {t(m.gotIt)}
                    </Button>
                  )}
                </div>
              </>
            )}
          </footer>
        </section>
      </div>
    </ModalDialog>
  );
}
