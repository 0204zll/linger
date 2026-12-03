import { lazy, Suspense, useContext, useState, type ReactNode } from "react";

import {
  DesktopUpdateContext,
  desktopShellApi,
  type DesktopUpdate,
} from "@/features/auth/desktop-update";

const LazyDesktopUpdateRuntime = lazy(async () => ({
  default: (await import("./desktop-update-runtime")).DesktopUpdateRuntime,
}));

const noop = () => {};

/** Shares one lazy desktop updater subscription across the shell, menu, capsule, and changelog modal. */
export function DesktopUpdateProvider({ children }: { children: ReactNode }) {
  const [shell] = useState(() => desktopShellApi());
  const [value, setValue] = useState<DesktopUpdate | null>(() =>
    shell?.version
      ? { version: shell.version, install: noop, check: noop }
      : null,
  );
  return (
    <DesktopUpdateContext value={value}>
      {children}
      {shell?.version ? (
        <Suspense fallback={null}>
          <LazyDesktopUpdateRuntime onChange={setValue} />
        </Suspense>
      ) : null}
    </DesktopUpdateContext>
  );
}

/** Renders the lazy editorial monograph release notes dialog only while open. */
export function DesktopChangelogDialogHost() {
  const desktop = useContext(DesktopUpdateContext);
  const Dialog = desktop?.changelogOpen ? desktop.Dialog : undefined;
  return Dialog ? <Dialog /> : null;
}
