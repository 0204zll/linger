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

// Explicit CLI quit (`Linger.exe --quit`) stops the running app and its local
// background services and models, and starts nothing when none runs.
export function quitRequested(argv: readonly string[]): boolean {
  return argv.includes("--quit");
}

// Windows setup and the uninstaller pass `--quit --keep-services` because they
// either keep warm services running for `/update` or run their own `--stop`
// immediately after the app exits. Earlier releases without `--keep-services`
// still match `--quit`.
export function keepServicesOnQuit(argv: readonly string[]): boolean {
  return quitRequested(argv) && argv.includes("--keep-services");
}

export type AppStopReason = "quit" | "update";

export interface AppLifecycleOptions {
  readonly quit: () => void;
  readonly now?: () => number;
}

// Coordinates Electron main-process launch, activation, and shutdown events so
// early `second-instance` / `activate` requests wait until modules start,
// `--quit` triggers full explicit teardown while `--quit --keep-services`
// leaves service teardown to setup/uninstaller, and reopens during explicit
// quit trigger a clean relaunch once teardown finishes.
export class AppLifecycle {
  #phase: "starting" | "started" | "quitting" | "failed" = "starting";
  #pendingShow = false;
  #quitRequested = false;
  #replacing = false;
  #updating = false;
  #relaunch = false;
  #quitStartedAt: number | undefined;
  #showApp: (() => void) | undefined;
  readonly #quit: () => void;
  readonly #now: () => number;

  constructor(options: AppLifecycleOptions) {
    this.#quit = options.quit;
    this.#now = options.now ?? Date.now;
  }

  handleSecondInstance(argv: readonly string[]): void {
    if (quitRequested(argv)) {
      const keepServices = keepServicesOnQuit(argv);
      const alreadyRequested = this.#quitRequested || this.#replacing;
      if (keepServices) {
        this.#replacing = true;
      } else {
        this.#quitRequested = true;
        this.#quitStartedAt ??= this.#now();
      }
      this.#relaunch = false;
      this.#pendingShow = false;
      if (this.#phase !== "quitting" && !alreadyRequested) this.#quit();
      return;
    }
    this.handleActivate();
  }

  handleActivate(): void {
    if (this.#phase === "quitting") {
      if (!this.#replacing && !this.#updating) this.#relaunch = true;
      return;
    }
    if (
      this.#quitRequested ||
      this.#replacing ||
      this.#updating ||
      this.#relaunch
    )
      return;
    if (this.#phase === "starting") {
      this.#pendingShow = true;
      return;
    }
    if (this.#phase === "failed") return;
    this.#showApp?.();
  }

  requestRestart(): void {
    if (!this.#replacing && !this.#updating && !this.#quitRequested)
      this.#relaunch = true;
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
    // Updates, relaunches, and setup/uninstaller `--quit --keep-services`
    // manage local services themselves; returning "update" keeps quit teardown
    // from stopping warm services or racing setup/uninstaller `--stop`.
    const reason: AppStopReason =
      this.#relaunch || this.#updating || this.#replacing ? "update" : "quit";
    if (reason === "quit") this.#quitStartedAt ??= this.#now();
    return reason;
  }

  quitStartedAt(): number | undefined {
    return this.#quitStartedAt;
  }

  shouldAbortStart(): boolean {
    return (
      this.#quitRequested ||
      this.#replacing ||
      this.#updating ||
      this.#relaunch ||
      this.#phase === "quitting"
    );
  }

  shouldRelaunch(): boolean {
    return this.#relaunch;
  }
}
