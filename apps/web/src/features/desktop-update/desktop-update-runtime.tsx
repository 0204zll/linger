import {
  BookOpen01Icon,
  Download04Icon,
  RefreshIcon,
} from "@hugeicons/core-free-icons";
import { compareVersions, SEMVER_PATTERN } from "@linger/service-kit/semver";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  desktopShellApi,
  type DesktopUpdate,
  type DesktopUpdateBridge,
  type DesktopUpdateState,
  type DesktopVersionInfo,
} from "@/features/auth/desktop-update";

const DESKTOP_UPDATE_ICONS = {
  download: Download04Icon,
  refresh: RefreshIcon,
  releaseNotes: BookOpen01Icon,
} as const;

const LazyDesktopUpdateCapsule = lazy(async () => ({
  default: (await import("./desktop-update-capsule")).DesktopUpdateCapsule,
}));

const LazyDesktopChangelogDialog = lazy(async () => ({
  default: (await import("./desktop-changelog-dialog")).DesktopChangelogDialog,
}));

function SuspendedDesktopUpdateCapsule() {
  return (
    <Suspense fallback={null}>
      <LazyDesktopUpdateCapsule />
    </Suspense>
  );
}

function SuspendedDesktopChangelogDialog() {
  return (
    <Suspense fallback={null}>
      <LazyDesktopChangelogDialog />
    </Suspense>
  );
}

function capsuleKeyFor(
  state: DesktopUpdateState | undefined,
  info: Partial<DesktopVersionInfo> | undefined,
  isPostUpdateUnseen: boolean,
  version: string,
  changelogOpen: boolean,
): string | null {
  // Active updater states always take precedence over an unacknowledged
  // rollback notice so subsequent updates or failures are never shadowed.
  if (state) {
    if (state.kind === "failed") return `fail:${state.error}`;
    if (state.kind === "installing") {
      return changelogOpen ? null : `inst:${state.version}`;
    }
    if (state.kind === "ready") {
      return `ready:${state.version}:${state.action ?? ""}`;
    }
    if (
      state.kind === "waiting" ||
      state.kind === "downloading" ||
      state.kind === "available"
    ) {
      return `${state.kind}:${state.version}`;
    }
  }
  if (info?.rollbackNotice) {
    return `rb:${info.rollbackNotice.fromVersion}:${info.rollbackNotice.toVersion}`;
  }
  return isPostUpdateUnseen ? `seen:${version}` : null;
}

/** Subscribes once to the desktop updater bridge and refreshes version info on idle. */
function useDesktopUpdateBridge(api: DesktopUpdateBridge | undefined) {
  const [state, setState] = useState<DesktopUpdateState>();
  const [info, setInfo] = useState<Partial<DesktopVersionInfo>>();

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
      if (next.kind === "idle") refreshInfo();
    });
    return () => {
      active = false;
      off();
    };
  }, [api]);

  const install = useCallback(() => {
    void api?.install().catch(() => undefined);
  }, [api]);

  const check = useCallback(() => {
    void api?.check().catch(() => undefined);
  }, [api]);

  return { state, info, setInfo, install, check };
}

/**
 * Lazy-loaded desktop updater store mounted only inside the Electron shell so
 * browser bundles pay zero initial JavaScript for updater and changelog state.
 */
export function DesktopUpdateRuntime({
  onChange,
}: {
  onChange: (value: DesktopUpdate | null) => void;
}) {
  const [shell] = useState(() => desktopShellApi());
  const api = shell?.update;
  const { state, info, setInfo, install, check } = useDesktopUpdateBridge(api);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [initialChangelogVersion, setInitialChangelogVersion] =
    useState<string>();
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const alignedVersionRef = useRef<string | null>(null);

  const version = info?.appVersion ?? shell?.version ?? "";
  const seenVersion = info?.lastSeenChangelogVersion;
  const semverDiff =
    seenVersion && version ? compareVersions(version, seenVersion) : 0;

  // Silently align lastSeenChangelogVersion on fresh installs (unset) and
  // after post-rollback/downgrade once no rollback notice is active, so neither
  // triggers a misleading "Updated to" banner.
  useEffect(() => {
    const alignKey = `${version}:${seenVersion ?? ""}`;
    if (
      !api?.markChangelogSeen ||
      !info ||
      info.rollbackNotice ||
      !SEMVER_PATTERN.test(version) ||
      alignedVersionRef.current === alignKey ||
      (seenVersion && !(state?.kind === "idle" && semverDiff < 0))
    ) {
      return;
    }
    alignedVersionRef.current = alignKey;
    let active = true;
    void api
      .markChangelogSeen(version)
      .then((updated) => {
        if (active && updated) setInfo(updated);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api, info, seenVersion, semverDiff, setInfo, state?.kind, version]);

  const isPostUpdateUnseen = Boolean(
    state?.kind === "idle" &&
    !info?.rollbackNotice &&
    seenVersion &&
    semverDiff > 0,
  );
  const noticeKey = capsuleKeyFor(
    state,
    info,
    isPostUpdateUnseen,
    version,
    changelogOpen,
  );
  const capsuleVisible = Boolean(
    api && noticeKey !== null && dismissedKey !== noticeKey,
  );

  const markChangelogSeen = useCallback(
    (seen: string) => {
      setInfo((prev) =>
        prev ? { ...prev, lastSeenChangelogVersion: seen } : prev,
      );
      if (!api?.markChangelogSeen || !SEMVER_PATTERN.test(seen)) return;
      void api
        .markChangelogSeen(seen)
        .then((updated) => {
          if (updated) setInfo(updated);
        })
        .catch(() => undefined);
    },
    [api, setInfo],
  );

  const dismissRollbackNotice = useCallback(() => {
    setInfo((prev) => (prev ? { ...prev, rollbackNotice: undefined } : prev));
    void api?.dismissRollbackNotice?.().catch(() => undefined);
  }, [api, setInfo]);

  const openChangelog = useCallback((targetVersion?: string) => {
    setInitialChangelogVersion(targetVersion);
    setChangelogOpen(true);
  }, []);

  const closeChangelog = useCallback(() => {
    if (state?.kind === "installing") return;
    setChangelogOpen(false);
    if (isPostUpdateUnseen) markChangelogSeen(version);
  }, [isPostUpdateUnseen, markChangelogSeen, state?.kind, version]);

  const dismissCapsule = useCallback(() => {
    if (state?.kind === "installing") return;
    if (noticeKey) setDismissedKey(noticeKey);
    if (isPostUpdateUnseen) markChangelogSeen(version);
  }, [isPostUpdateUnseen, markChangelogSeen, noticeKey, state?.kind, version]);

  const value = useMemo<DesktopUpdate | null>(() => {
    if (!shell?.version) return null;
    return {
      version,
      info,
      state,
      bridge: api,
      changelogOpen,
      initialChangelogVersion,
      canOpenChangelog: Boolean(api),
      isPostUpdateUnseen,
      capsuleVisible,
      Capsule: SuspendedDesktopUpdateCapsule,
      Dialog: SuspendedDesktopChangelogDialog,
      icons: DESKTOP_UPDATE_ICONS,
      install,
      check,
      openChangelog,
      closeChangelog,
      dismissCapsule,
      markChangelogSeen,
      dismissRollbackNotice,
    };
  }, [
    api,
    capsuleVisible,
    changelogOpen,
    check,
    closeChangelog,
    dismissCapsule,
    dismissRollbackNotice,
    info,
    initialChangelogVersion,
    install,
    isPostUpdateUnseen,
    markChangelogSeen,
    openChangelog,
    shell?.version,
    state,
    version,
  ]);

  useLayoutEffect(() => {
    onChange(value);
  }, [onChange, value]);

  return null;
}
