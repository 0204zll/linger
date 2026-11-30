import { mkdirSync } from "node:fs";

export interface LeaveInstallDirOptions {
  readonly platform: NodeJS.Platform;
  // A folder outside the installation, such as userData.
  readonly directory: string;
  readonly mkdir?: (directory: string) => void;
  readonly chdir?: (directory: string) => void;
}

// Windows refuses to rename a directory that any process uses as its cwd,
// and Linger.exe starts in installDir (Start Menu shortcut, setup relaunch).
// Moving out before the modules start lets the children they spawn, some of
// which outlive the app, inherit a cwd that does not block the update
// helper's swap of installDir. Chromium's own helpers (GPU, network service)
// start before app.whenReady() and keep installDir, but they exit with the
// main process, within the helper's rename retry window. Returns the error
// instead of throwing so startup never stops on it.
export function leaveInstallDir(options: LeaveInstallDirOptions): unknown {
  if (options.platform !== "win32") return undefined;
  try {
    (options.mkdir ?? ((dir) => mkdirSync(dir, { recursive: true })))(
      options.directory,
    );
    (options.chdir ?? process.chdir)(options.directory);
    return undefined;
  } catch (error) {
    return error;
  }
}
