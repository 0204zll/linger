// Which window opening Linger again shows (a second launch, the Dock, the
// tray): setup while it is open or until this computer is connected, so a
// setup closed part way, whose installation keeps running, comes back where
// it was; the main window after. Without a server the main window could only
// ask for a team's server address.
export function appWindow(state: {
  readonly enrolled: boolean;
  readonly setupOpen: boolean;
}): "setup" | "main" {
  return state.setupOpen || !state.enrolled ? "setup" : "main";
}

// The uninstaller runs `Linger.exe --quit` before it stops the local
// services and removes the app.
export function quitRequested(argv: readonly string[]): boolean {
  return argv.includes("--quit");
}

export type AppStopReason = "quit" | "update";

export interface AppLifecycleOptions {
  readonly quit: () => void;
}

// Coordinates Electron main-process launch, activation, and shutdown events so
// early `second-instance` / `activate` requests wait until modules start,
// `--quit` aborts startup cleanly, and reopens during explicit quit trigger a
// clean relaunch once teardown finishes.
export class AppLifecycle {
  #phase: "starting" | "started" | "quitting" | "failed" = "starting";
  #pendingShow = false;
  #replacing = false;
  #updating = false;
  #relaunch = false;
  #showApp: (() => void) | undefined;
  readonly #quit: () => void;

  constructor(options: AppLifecycleOptions) {
    this.#quit = options.quit;
  }

  handleSecondInstance(argv: readonly string[]): void {
    if (quitRequested(argv)) {
      const alreadyReplacing = this.#replacing;
      this.#replacing = true;
      this.#relaunch = false;
      this.#pendingShow = false;
      if (this.#phase !== "quitting" && !alreadyReplacing) this.#quit();
      return;
    }
    this.handleActivate();
  }

  handleActivate(): void {
    if (this.#phase === "quitting") {
      if (!this.#replacing && !this.#updating) this.#relaunch = true;
      return;
    }
    if (this.#phase === "starting") {
      this.#pendingShow = true;
      return;
    }
    if (this.#phase === "failed") return;
    this.#showApp?.();
  }

  requestRestart(): void {
    if (!this.#replacing && !this.#updating) this.#relaunch = true;
    if (this.#phase !== "quitting") this.#quit();
  }

  requestUpdateQuit(): void {
    this.#updating = true;
    this.#relaunch = false;
    if (this.#phase !== "quitting") this.#quit();
  }

  markStarted(showApp: () => void): void {
    if (this.#phase !== "starting" || this.shouldAbortStart()) {
      this.#pendingShow = false;
      return;
    }
    this.#phase = "started";
    this.#showApp = showApp;
    if (this.#pendingShow) {
      this.#pendingShow = false;
      showApp();
    }
  }

  markStartFailed(): void {
    this.#pendingShow = false;
    if (this.#phase === "starting") this.#phase = "failed";
  }

  beginQuit(): AppStopReason | undefined {
    if (this.#phase === "quitting") return undefined;
    this.#phase = "quitting";
    this.#pendingShow = false;
    this.#showApp = undefined;
    // Setup and the uninstaller stop local services themselves; returning
    // "update" keeps quit teardown from racing them.
    return this.#relaunch || this.#updating || this.#replacing
      ? "update"
      : "quit";
  }

  shouldAbortStart(): boolean {
    return (
      this.#replacing ||
      this.#updating ||
      this.#relaunch ||
      this.#phase === "quitting"
    );
  }

  isQuitting(): boolean {
    return this.#phase === "quitting";
  }

  shouldRelaunch(): boolean {
    return this.#relaunch;
  }
}
