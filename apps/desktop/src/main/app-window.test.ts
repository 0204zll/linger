import { describe, expect, it, vi } from "vitest";

import { AppLifecycle, appWindow, quitRequested } from "./app-window.js";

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

describe("quitRequested", () => {
  it("quits for the uninstaller, as the second instance or the only one", () => {
    expect(quitRequested(["Linger.exe", "--quit"])).toBe(true);
    expect(quitRequested(["Linger.exe", "--background"])).toBe(false);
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

  it("aborts start and calls quit once on --quit during starting, dropping pending shows", () => {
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

    const replacingQuit = new AppLifecycle({ quit: vi.fn() });
    replacingQuit.handleSecondInstance(["Linger.exe", "--quit"]);
    expect(replacingQuit.beginQuit()).toBe("update");
    expect(replacingQuit.beginQuit()).toBeUndefined();

    const updateQuit = new AppLifecycle({ quit: vi.fn() });
    updateQuit.requestUpdateQuit();
    expect(updateQuit.beginQuit()).toBe("update");

    const restartQuit = new AppLifecycle({ quit: vi.fn() });
    restartQuit.requestRestart();
    expect(restartQuit.beginQuit()).toBe("update");
  });

  it("reopens via relaunch during explicit quit only and clears relaunch on --quit", () => {
    const quit = vi.fn();
    const showApp = vi.fn();
    const lifecycle = new AppLifecycle({ quit });

    lifecycle.markStarted(showApp);
    expect(lifecycle.beginQuit()).toBe("quit");
    expect(lifecycle.shouldRelaunch()).toBe(false);

    lifecycle.handleSecondInstance(["Linger.exe"]);
    expect(lifecycle.shouldRelaunch()).toBe(true);
    expect(showApp).not.toHaveBeenCalled();

    // A subsequent --quit during teardown cancels relaunch without re-calling quit.
    lifecycle.handleSecondInstance(["Linger.exe", "--quit"]);
    expect(lifecycle.shouldRelaunch()).toBe(false);
    expect(quit).not.toHaveBeenCalled();

    // Further activates stay suppressed once replacing.
    lifecycle.handleActivate();
    expect(lifecycle.shouldRelaunch()).toBe(false);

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

  it("transitions requestRestart and requestUpdateQuit and never re-enables relaunch after --quit", () => {
    const quit = vi.fn();
    const restart = new AppLifecycle({ quit });
    restart.requestRestart();
    expect(restart.shouldRelaunch()).toBe(true);
    expect(quit).toHaveBeenCalledTimes(1);

    // requestUpdateQuit clears any pending relaunch.
    restart.requestUpdateQuit();
    expect(restart.shouldRelaunch()).toBe(false);
    expect(quit).toHaveBeenCalledTimes(2);

    // requestRestart after --quit does not re-enable relaunch.
    const replacingQuit = vi.fn();
    const replacing = new AppLifecycle({ quit: replacingQuit });
    replacing.handleSecondInstance(["Linger.exe", "--quit"]);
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

    const replacingShow = vi.fn();
    const replacingLifecycle = new AppLifecycle({ quit: vi.fn() });
    replacingLifecycle.markStarted(replacingShow);
    replacingLifecycle.handleSecondInstance(["Linger.exe", "--quit"]);
    replacingLifecycle.handleActivate();
    replacingLifecycle.handleSecondInstance(["Linger.exe"]);
    expect(replacingShow).not.toHaveBeenCalled();
  });
});
