import "./desktop-update.css";

import { ArrowDown02Icon, ArrowUp02Icon } from "@hugeicons/core-free-icons";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";
import type {
  DesktopChangelogEntry,
  DesktopChangelogFeed,
  DesktopShellUpdateHost,
  DesktopUpdateState,
  DesktopVersionInfo,
} from "@/features/auth/desktop-update";
import { useT } from "@/i18n/use-translation";

import { registerDesktopUpdatePanelOpener } from "./desktop-update-panel-trigger";
import { desktopUpdateMessages as m } from "./desktop-update.messages";

const LazyDesktopUpdateSheet = lazy(() =>
  import("./desktop-update-sheet").then((mod) => ({
    default: mod.DesktopUpdateSheet,
  })),
);

const ORB_RADIUS = 13.2;
const ORB_CIRCUMFERENCE = 2 * Math.PI * ORB_RADIUS;

function readDesktopHost(): DesktopShellUpdateHost | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as { lingerDesktop?: DesktopShellUpdateHost }).lingerDesktop;
}

function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

function findReleaseEntry(
  feed: DesktopChangelogFeed | null | undefined,
  version: string,
): DesktopChangelogEntry | null {
  if (!feed?.releases?.length || !version) return null;
  const target = normalizeVersion(version);
  return (
    feed.releases.find((entry) => normalizeVersion(entry.version) === target) ??
    null
  );
}

/**
 * Lazy-loaded v11 desktop update controller. Renders the 28×28 porcelain orb
 * above the bottom-left avatar only when an update is downloading, ready,
 * available, waiting, installing, failed, or rolled back, and hosts the
 * lazy-loaded centered macOS Software Update sheet on demand.
 */
export function DesktopUpdateRuntime() {
  const t = useT();
  const [host] = useState(readDesktopHost);
  const api = host?.update;
  const [state, setState] = useState<DesktopUpdateState>();
  const [info, setInfo] = useState<Partial<DesktopVersionInfo>>();
  const [open, setOpen] = useState(false);
  const [openCount, setOpenCount] = useState(0);
  const [changelogResult, setChangelogResult] = useState<{
    readonly key: string;
    readonly attempt: number;
    readonly matched: boolean;
    readonly feed: DesktopChangelogFeed | null;
  } | null>(null);

  const openPanel = useCallback(() => {
    setOpen(true);
    setOpenCount((count) => count + 1);
  }, []);

  useEffect(() => {
    if (!api) return;
    let active = true;
    const refreshInfo = () => {
      void api
        .getInfo?.()
        .then((next) => {
          if (active && next) setInfo(next);
        })
        .catch(() => undefined);
    };
    void api
      .getState()
      .then((next) => {
        if (active) setState(next);
      })
      .catch(() => undefined);
    refreshInfo();
    const off = api.onState((next) => {
      setState(next);
      if (next.kind === "idle" || next.kind === "failed") {
        refreshInfo();
      }
    });
    return () => {
      active = false;
      off();
    };
  }, [api]);

  useEffect(() => {
    if (!api) return;
    return registerDesktopUpdatePanelOpener(openPanel);
  }, [api, openPanel]);

  const currentVersion = info?.appVersion ?? host?.version ?? "";
  const rollbackNotice = info?.rollbackNotice;

  const orbKind = useMemo(() => {
    if (state) {
      if (
        state.kind === "failed" ||
        state.kind === "installing" ||
        state.kind === "ready" ||
        state.kind === "waiting" ||
        state.kind === "downloading" ||
        state.kind === "available"
      ) {
        return state.kind;
      }
    }
    if (rollbackNotice) return "rollback";
    return null;
  }, [rollbackNotice, state]);

  const targetVersion = useMemo(() => {
    if (
      state &&
      (state.kind === "downloading" ||
        state.kind === "ready" ||
        state.kind === "waiting" ||
        state.kind === "installing" ||
        state.kind === "available")
    ) {
      return state.version;
    }
    if (rollbackNotice?.fromVersion) return rollbackNotice.fromVersion;
    return currentVersion;
  }, [currentVersion, rollbackNotice, state]);

  const cacheKey = normalizeVersion(targetVersion);
  const hasSettledChangelog =
    changelogResult !== null &&
    changelogResult.key === cacheKey &&
    (changelogResult.matched || changelogResult.attempt === openCount);

  useEffect(() => {
    if (!open || !api?.getChangelog || hasSettledChangelog) return;
    let active = true;
    void api
      .getChangelog()
      .then((feed) => {
        if (!active) return;
        const normalizedFeed = feed ?? null;
        setChangelogResult({
          key: cacheKey,
          attempt: openCount,
          matched: findReleaseEntry(normalizedFeed, cacheKey) !== null,
          feed: normalizedFeed,
        });
      })
      .catch(() => {
        if (!active) return;
        setChangelogResult({
          key: cacheKey,
          attempt: openCount,
          matched: false,
          feed: null,
        });
      });
    return () => {
      active = false;
    };
  }, [api, cacheKey, hasSettledChangelog, open, openCount]);

  const changelogLoading = Boolean(
    open && api?.getChangelog && !hasSettledChangelog,
  );
  const changelog = changelogResult?.feed ?? null;

  const handleClose = useCallback(() => setOpen(false), []);
  const handleInstall = useCallback(() => {
    void api?.install().catch(() => undefined);
  }, [api]);
  const handleCheck = useCallback(() => {
    void api?.check().catch(() => undefined);
  }, [api]);
  const handleDismissRollback = useCallback(() => {
    setInfo((prev) => (prev ? { ...prev, rollbackNotice: undefined } : prev));
    void api?.dismissRollbackNotice?.().catch(() => undefined);
  }, [api]);

  const changelogEntry = useMemo(
    () => findReleaseEntry(changelog, targetVersion),
    [changelog, targetVersion],
  );

  if (!api || (!orbKind && !open)) return null;

  const dlProgress = state?.kind === "downloading" ? state.progress : undefined;
  const pct =
    dlProgress && dlProgress.bytesTotal > 0
      ? Math.max(
          0,
          Math.min(
            100,
            Math.round(
              (dlProgress.bytesDownloaded / dlProgress.bytesTotal) * 100,
            ),
          ),
        )
      : null;

  const isDownloading = orbKind === "downloading";
  const isInstalling = orbKind === "installing";
  const showRing = isDownloading || isInstalling;
  const ringIndeterminate = isInstalling || pct === null;
  const dashOffset =
    !ringIndeterminate && pct !== null
      ? ORB_CIRCUMFERENCE * (1 - pct / 100)
      : ORB_CIRCUMFERENCE * 0.72;
  const isErrorTone = orbKind === "rollback" || orbKind === "failed";

  const tooltip = (() => {
    switch (orbKind) {
      case "downloading":
        return pct !== null
          ? t(m.tooltipDownloadingPercent, {
              version: targetVersion,
              percent: pct,
            })
          : t(m.tooltipDownloading, { version: targetVersion });
      case "waiting":
        return t(m.tooltipWaiting, { version: targetVersion });
      case "installing":
        return t(m.tooltipInstalling, { version: targetVersion });
      case "rollback":
        return t(m.tooltipRollback);
      case "failed":
        return t(m.tooltipFailed);
      default:
        return t(m.tooltipAvailable, { version: targetVersion });
    }
  })();

  return (
    <>
      {orbKind ? (
        <button
          aria-expanded={open}
          aria-haspopup="dialog"
          aria-label={tooltip}
          className="linger-upd-orb"
          data-state={orbKind}
          data-testid="desktop-update-orb"
          onClick={() => {
            if (open) setOpen(false);
            else openPanel();
          }}
          type="button"
        >
          {showRing ? (
            <svg
              aria-hidden="true"
              className="linger-upd-orb-ring"
              data-indeterminate={ringIndeterminate ? "true" : undefined}
              viewBox="0 0 30 30"
            >
              <circle
                className="linger-upd-orb-ring-track"
                cx="15"
                cy="15"
                fill="none"
                r={ORB_RADIUS}
                strokeWidth="1.75"
              />
              <circle
                className="linger-upd-orb-ring-arc"
                cx="15"
                cy="15"
                fill="none"
                r={ORB_RADIUS}
                stroke="currentColor"
                strokeDasharray={ORB_CIRCUMFERENCE}
                strokeDashoffset={dashOffset}
                strokeLinecap="round"
                strokeWidth="1.75"
              />
            </svg>
          ) : (
            <span
              aria-hidden="true"
              className="linger-upd-orb-signal"
              data-testid="desktop-update-orb-signal"
              data-tone={isErrorTone ? "error" : "amber"}
            />
          )}
          <Icon
            icon={isDownloading ? ArrowDown02Icon : ArrowUp02Icon}
            size={13}
          />
          <span aria-hidden="true" className="linger-upd-orb-tooltip">
            {tooltip}
          </span>
        </button>
      ) : null}

      {open ? (
        <Suspense fallback={null}>
          <LazyDesktopUpdateSheet
            changelogEntry={changelogEntry}
            changelogLoading={changelogLoading}
            currentVersion={currentVersion}
            onCheck={handleCheck}
            onClose={handleClose}
            onDismissRollback={handleDismissRollback}
            onInstall={handleInstall}
            rollbackNotice={rollbackNotice}
            state={state}
            targetVersion={targetVersion}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export default DesktopUpdateRuntime;
