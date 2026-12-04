import { describe, expect, it, vi } from "vitest";

import {
  AppLifecycle,
  appWindow,
  keepServicesOnQuit,
  quitRequested,
} from "./app-window.js";

describe("appWindow", () => {
  it("brings back setup that was closed before this computer connected", () => {
    expect(appWindow({ enrolled: false, setupOpen: false })).toBe("setup");
  });

  it("keeps setup in front while it is open", () => {
    expect(appWindow({ enrolled: true, setupOpen: true })).toBe("setup");
  });

  it("opens the main window once this computer is connected", () => {
    expect(appWindow({ enrolled: true, setupOpen: false })).toBe("main");
  });
});

describe("quitRequested and keepServicesOnQuit", () => {
  it("recognizes explicit --quit and installer --quit --keep-services flags", () => {
    expect(quitRequested(["Linger.exe", "--quit"])).toBe(true);
    expect(quitRequested(["Linger.exe", "--quit", "--keep-services"])).toBe(
      true,
    );
    expect(quitRequested(["Linger.exe", "--background"])).toBe(false);
    expect(quitRequested(["Linger.exe", "--keep-services"])).toBe(false);

    expect(keepServicesOnQuit(["Linger.exe", "--quit"])).toBe(false);
    expect(
      keepServicesOnQuit(["Linger.exe", "--quit", "--keep-services"]),
    ).toBe(true);
    expect(keepServicesOnQuit(["Linger.exe", "--keep-services"])).toBe(false);
  });
});

describe("AppLifecycle", () => {
  it("queues early second-instance and activate calls and coalesces them into one showApp on markStarted", () => {
    const quit = vi.fn();
    const showApp = vi.fn();
    const lifecycle = new AppLifecycle({ quit });

    lifecycle.handleSecondInstance(["Linger.exe"]);
    lifecycle.handleActivate();
    lifecycle.handleSecondInstance(["Linger.exe", "--background"]);
    expect(showApp).not.toHaveBeenCalled();

    lifecycle.markStarted(showApp);
    expect(showApp).toHaveBeenCalledTimes(1);

    // A repeated markStarted is ignored.
    lifecycle.markStarted(showApp);
    expect(showApp).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
  });

  it("does not call showApp on markStarted when no early launch or activate arrived", () => {
    const showApp = vi.fn();
    const lifecycle = new AppLifecycle({ quit: vi.fn() });

    lifecycle.markStarted(showApp);
    expect(showApp).not.toHaveBeenCalled();
  });

  it("calls showApp immediately on each second-instance and activate after markStarted", () => {
    const showApp = vi.fn();
    const lifecycle = new AppLifecycle({ quit: vi.fn() });

    lifecycle.markStarted(showApp);
    lifecycle.handleSecondInstance(["Linger.exe"]);
    lifecycle.handleActivate();
    lifecycle.handleSecondInstance(["Linger.exe"]);

    expect(showApp).toHaveBeenCalledTimes(3);
  });

  it("aborts start and calls quit once on explicit --quit during starting, returning quit stop reason", () => {
    const quit = vi.fn();
    const showApp = vi.fn();
    const lifecycle = new AppLifecycle({ quit });

    lifecycle.handleActivate();
    lifecycle.handleSecondInstance(["Linger.exe", "--quit"]);
    lifecycle.handleSecondInstance(["Linger.exe", "--quit"]);

    expect(lifecycle.shouldAbortStart()).toBe(true);
    expect(lifecycle.shouldRelaunch()).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);

    lifecycle.markStarted(showApp);
    expect(showApp).not.toHaveBeenCalled();
    expect(lifecycle.beginQuit()).toBe("quit");
  });

  it("aborts start and returns update stop reason on --quit --keep-services", () => {
    const quit = vi.fn();
    const showApp = vi.fn();
    const lifecycle = new AppLifecycle({ quit });

    lifecycle.handleActivate();
    lifecycle.handleSecondInstance(["Linger.exe", "--quit", "--keep-services"]);
    lifecycle.handleSecondInstance(["Linger.exe", "--quit", "--keep-services"]);

    expect(lifecycle.shouldAbortStart()).toBe(true);
    expect(lifecycle.shouldRelaunch()).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);

    lifecycle.markStarted(showApp);
    expect(showApp).not.toHaveBeenCalled();
    expect(lifecycle.beginQuit()).toBe("update");
  });

  it("drops pending shows on markStartFailed and ignores later launch or activate calls", () => {
    const showApp = vi.fn();
    const lifecycle = new AppLifecycle({ quit: vi.fn() });

    lifecycle.handleSecondInstance(["Linger.exe"]);
    lifecycle.markStartFailed();

    lifecycle.handleActivate();
    lifecycle.handleSecondInstance(["Linger.exe"]);
    lifecycle.markStarted(showApp);

    expect(showApp).not.toHaveBeenCalled();
    expect(lifecycle.shouldAbortStart()).toBe(false);
    expect(lifecycle.shouldRelaunch()).toBe(false);
  });

  it("handles beginQuit during starting idempotently and returns the matching stop reason", () => {
    const showApp = vi.fn();

    const explicitQuit = new AppLifecycle({ quit: vi.fn() });
    explicitQuit.handleActivate();
    expect(explicitQuit.beginQuit()).toBe("quit");
    expect(explicitQuit.shouldAbortStart()).toBe(true);
    expect(explicitQuit.beginQuit()).toBeUndefined();
    explicitQuit.markStarted(showApp);
    // Start failure while quitting keeps the quitting phase intact.
    explicitQuit.markStartFailed();
    expect(explicitQuit.shouldAbortStart()).toBe(true);
    expect(explicitQuit.beginQuit()).toBeUndefined();
    explicitQuit.handleActivate();
    expect(explicitQuit.shouldRelaunch()).toBe(true);
    expect(showApp).not.toHaveBeenCalled();

    const cliExplicitQuit = new AppLifecycle({ quit: vi.fn() });
    cliExplicitQuit.handleSecondInstance(["Linger.exe", "--quit"]);
    expect(cliExplicitQuit.beginQuit()).toBe("quit");
    expect(cliExplicitQuit.beginQuit()).toBeUndefined();

    const replacingQuit = new AppLifecycle({ quit: vi.fn() });
    replacingQuit.handleSecondInstance([
      "Linger.exe",
      "--quit",
      "--keep-services",
    ]);
    expect(replacingQuit.beginQuit()).toBe("update");
    expect(replacingQuit.beginQuit()).toBeUndefined();

    const updateQuit = new AppLifecycle({ quit: vi.fn() });
    updateQuit.requestUpdateQuit();
    expect(updateQuit.beginQuit()).toBe("update");

    // An older setup.exe sending plain --quit after requestUpdateQuit still
    // preserves the update stop reason so warm services stay up.
    const legacyUpdateQuit = new AppLifecycle({ quit: vi.fn() });
    legacyUpdateQuit.requestUpdateQuit();
    legacyUpdateQuit.handleSecondInstance(["Linger.exe", "--quit"]);
    expect(legacyUpdateQuit.beginQuit()).toBe("update");

    // --quit --keep-services arriving after plain --quit before beginQuit
    // switches to update so setup/uninstaller owns stopping services.
    const escalatedReplace = new AppLifecycle({ quit: vi.fn() });
    escalatedReplace.handleSecondInstance(["Linger.exe", "--quit"]);
    escalatedReplace.handleSecondInstance([
      "Linger.exe",
      "--quit",
      "--keep-services",
    ]);
    expect(escalatedReplace.beginQuit()).toBe("update");

    const restartQuit = new AppLifecycle({ quit: vi.fn() });
    restartQuit.requestRestart();
    expect(restartQuit.beginQuit()).toBe("update");
  });

  it("reopens via relaunch during explicit quit (tray or --quit) and suppresses relaunch on --quit --keep-services", () => {
    const quit = vi.fn();
    const showApp = vi.fn();
    const lifecycle = new AppLifecycle({ quit });

    lifecycle.markStarted(showApp);
    expect(lifecycle.beginQuit()).toBe("quit");
    expect(lifecycle.shouldRelaunch()).toBe(false);

    lifecycle.handleSecondInstance(["Linger.exe"]);
    expect(lifecycle.shouldRelaunch()).toBe(true);
    expect(showApp).not.toHaveBeenCalled();

    // A plain --quit during teardown cancels pending relaunch without re-calling quit.
    lifecycle.handleSecondInstance(["Linger.exe", "--quit"]);
    expect(lifecycle.shouldRelaunch()).toBe(false);
    expect(quit).not.toHaveBeenCalled();

    // Reopening again after plain --quit can still schedule relaunch.
    lifecycle.handleActivate();
    expect(lifecycle.shouldRelaunch()).toBe(true);

    // --quit --keep-services during teardown cancels relaunch and permanently suppresses activates.
    lifecycle.handleSecondInstance(["Linger.exe", "--quit", "--keep-services"]);
    expect(lifecycle.shouldRelaunch()).toBe(false);
    expect(quit).not.toHaveBeenCalled();
    lifecycle.handleActivate();
    expect(lifecycle.shouldRelaunch()).toBe(false);

    // Explicit CLI --quit teardown also allows reopen-via-relaunch if user launches again.
    const cliQuit = new AppLifecycle({ quit: vi.fn() });
    cliQuit.markStarted(showApp);
    cliQuit.handleSecondInstance(["Linger.exe", "--quit"]);
    expect(cliQuit.beginQuit()).toBe("quit");
    cliQuit.handleSecondInstance(["Linger.exe"]);
    expect(cliQuit.shouldRelaunch()).toBe(true);

    // Explicit quit reopened via activate also sets shouldRelaunch.
    const activatedOnQuit = new AppLifecycle({ quit: vi.fn() });
    activatedOnQuit.markStarted(showApp);
    expect(activatedOnQuit.beginQuit()).toBe("quit");
    activatedOnQuit.handleActivate();
    expect(activatedOnQuit.shouldRelaunch()).toBe(true);
    expect(showApp).not.toHaveBeenCalled();

    // Reopen during an update quit does not schedule relaunch.
    const updating = new AppLifecycle({ quit: vi.fn() });
    updating.requestUpdateQuit();
    expect(updating.beginQuit()).toBe("update");
    updating.handleActivate();
    updating.handleSecondInstance(["Linger.exe"]);
    expect(updating.shouldRelaunch()).toBe(false);
  });

  it("transitions requestRestart and requestUpdateQuit and never re-enables relaunch after --quit or --quit --keep-services", () => {
    const quit = vi.fn();
    const restart = new AppLifecycle({ quit });
    restart.requestRestart();
    expect(restart.shouldRelaunch()).toBe(true);
    expect(quit).toHaveBeenCalledTimes(1);

    // requestUpdateQuit clears any pending relaunch.
    restart.requestUpdateQuit();
    expect(restart.shouldRelaunch()).toBe(false);
    expect(quit).toHaveBeenCalledTimes(2);

    // requestRestart after plain --quit does not re-enable relaunch and keeps quit reason.
    const cliQuit = vi.fn();
    const explicitCli = new AppLifecycle({ quit: cliQuit });
    explicitCli.handleSecondInstance(["Linger.exe", "--quit"]);
    expect(cliQuit).toHaveBeenCalledTimes(1);
    explicitCli.requestRestart();
    expect(explicitCli.shouldRelaunch()).toBe(false);
    expect(cliQuit).toHaveBeenCalledTimes(2);
    expect(explicitCli.beginQuit()).toBe("quit");

    // requestRestart after --quit --keep-services does not re-enable relaunch.
    const replacingQuit = vi.fn();
    const replacing = new AppLifecycle({ quit: replacingQuit });
    replacing.handleSecondInstance(["Linger.exe", "--quit", "--keep-services"]);
    expect(replacingQuit).toHaveBeenCalledTimes(1);
    replacing.requestRestart();
    expect(replacing.shouldRelaunch()).toBe(false);
    expect(replacingQuit).toHaveBeenCalledTimes(2);
    expect(replacing.beginQuit()).toBe("update");
  });

  it("keeps relaunch off after requestUpdateQuit and avoids redundant quit calls while quitting", () => {
    const quit = vi.fn();
    const lifecycle = new AppLifecycle({ quit });

    lifecycle.requestUpdateQuit();
    expect(quit).toHaveBeenCalledTimes(1);
    expect(lifecycle.beginQuit()).toBe("update");

    // requestRestart after requestUpdateQuit while quitting keeps relaunch off
    // and does not re-invoke quit.
    lifecycle.requestRestart();
    expect(lifecycle.shouldRelaunch()).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);

    // requestUpdateQuit while already quitting also does not re-invoke quit.
    lifecycle.requestUpdateQuit();
    expect(lifecycle.shouldRelaunch()).toBe(false);
    expect(quit).toHaveBeenCalledTimes(1);

    // Even before beginQuit, requestRestart cannot undo requestUpdateQuit.
    const beforeQuit = new AppLifecycle({ quit: vi.fn() });
    beforeQuit.requestUpdateQuit();
    beforeQuit.requestRestart();
    expect(beforeQuit.shouldRelaunch()).toBe(false);
  });

  it("aborts startup and suppresses markStarted after requestUpdateQuit or requestRestart even before beginQuit", () => {
    const updateShow = vi.fn();
    const updateLifecycle = new AppLifecycle({ quit: vi.fn() });
    updateLifecycle.handleActivate();
    updateLifecycle.requestUpdateQuit();
    expect(updateLifecycle.shouldAbortStart()).toBe(true);
    updateLifecycle.markStarted(updateShow);
    expect(updateShow).not.toHaveBeenCalled();

    const restartShow = vi.fn();
    const restartLifecycle = new AppLifecycle({ quit: vi.fn() });
    restartLifecycle.handleSecondInstance(["Linger.exe"]);
    restartLifecycle.requestRestart();
    expect(restartLifecycle.shouldAbortStart()).toBe(true);
    restartLifecycle.markStarted(restartShow);
    expect(restartShow).not.toHaveBeenCalled();
  });

  it("suppresses activate and second-instance shows once shutdown is requested even before beginQuit", () => {
    const updateShow = vi.fn();
    const updateLifecycle = new AppLifecycle({ quit: vi.fn() });
    updateLifecycle.markStarted(updateShow);
    updateLifecycle.requestUpdateQuit();
    updateLifecycle.handleActivate();
    updateLifecycle.handleSecondInstance(["Linger.exe"]);
    expect(updateShow).not.toHaveBeenCalled();

    const restartShow = vi.fn();
    const restartLifecycle = new AppLifecycle({ quit: vi.fn() });
    restartLifecycle.markStarted(restartShow);
    restartLifecycle.requestRestart();
    restartLifecycle.handleActivate();
    restartLifecycle.handleSecondInstance(["Linger.exe"]);
    expect(restartShow).not.toHaveBeenCalled();

    const cliQuitShow = vi.fn();
    const cliQuitLifecycle = new AppLifecycle({ quit: vi.fn() });
    cliQuitLifecycle.markStarted(cliQuitShow);
    cliQuitLifecycle.handleSecondInstance(["Linger.exe", "--quit"]);
    cliQuitLifecycle.handleActivate();
    cliQuitLifecycle.handleSecondInstance(["Linger.exe"]);
    expect(cliQuitShow).not.toHaveBeenCalled();

    const replacingShow = vi.fn();
    const replacingLifecycle = new AppLifecycle({ quit: vi.fn() });
    replacingLifecycle.markStarted(replacingShow);
    replacingLifecycle.handleSecondInstance([
      "Linger.exe",
      "--quit",
      "--keep-services",
    ]);
    replacingLifecycle.handleActivate();
    replacingLifecycle.handleSecondInstance(["Linger.exe"]);
    expect(replacingShow).not.toHaveBeenCalled();
  });

  it("records quitStartedAt at explicit --quit or beginQuit('quit') and leaves it unset for --keep-services/update", () => {
    let clock = 1_700_000_000_000;
    const cliQuit = new AppLifecycle({ quit: vi.fn(), now: () => clock });
    expect(cliQuit.quitStartedAt()).toBeUndefined();
    cliQuit.handleSecondInstance(["Linger.exe", "--quit"]);
    expect(cliQuit.quitStartedAt()).toBe(1_700_000_000_000);
    clock += 500;
    expect(cliQuit.beginQuit()).toBe("quit");
    // Keeps the earlier --quit timestamp so an uninstaller stop finishing
    // before beginQuit still satisfies requestedAt.
    expect(cliQuit.quitStartedAt()).toBe(1_700_000_000_000);

    const trayQuit = new AppLifecycle({ quit: vi.fn(), now: () => clock });
    expect(trayQuit.quitStartedAt()).toBeUndefined();
    expect(trayQuit.beginQuit()).toBe("quit");
    expect(trayQuit.quitStartedAt()).toBe(1_700_000_000_500);

    const keepServices = new AppLifecycle({ quit: vi.fn(), now: () => clock });
    keepServices.handleSecondInstance([
      "Linger.exe",
      "--quit",
      "--keep-services",
    ]);
    expect(keepServices.beginQuit()).toBe("update");
    expect(keepServices.quitStartedAt()).toBeUndefined();
  });
});
