import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */
  const windows: MockBaseWindow[] = [];
  const views: MockWebContentsView[] = [];
  const netFetch = vi.fn();

  class MockWebContents extends EventEmitter {
    readonly id = 1;
    readonly mainFrame = {};
    readonly navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    };
    url = "";
    loading = false;
    focused = false;
    destroyed = false;
    readonly loadURL = vi.fn(async (nextUrl: string) => {
      this.url = nextUrl;
      this.loading = true;
    });
    readonly reload = vi.fn();
    readonly focus = vi.fn();
    readonly send = vi.fn();
    readonly executeJavaScript = vi.fn(async (_script: string) => undefined);
    readonly close = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setWindowOpenHandler = vi.fn();
    readonly setBackgroundThrottling = vi.fn();
    readonly copyImageAt = vi.fn();
    readonly downloadURL = vi.fn();
    readonly session = new EventEmitter();
    getURL(): string {
      return this.url;
    }
    isLoading(): boolean {
      return this.loading;
    }
    isFocused(): boolean {
      return this.focused;
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
  }

  class MockWebContentsView {
    readonly webContents = new MockWebContents();
    readonly setBackgroundColor = vi.fn();
    readonly setBounds = vi.fn();
    readonly setVisible = vi.fn();
    constructor() {
      views.push(this);
    }
  }

  interface MockWorkArea {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }

  interface MockDisplay {
    readonly workArea: MockWorkArea;
  }

  const defaultDisplay = (): MockDisplay => ({
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  });

  class MockScreen extends EventEmitter {
    displays: MockDisplay[] = [defaultDisplay()];

    getAllDisplays(): MockDisplay[] {
      return this.displays;
    }

    getPrimaryDisplay(): MockDisplay {
      return this.displays[0] ?? defaultDisplay();
    }

    getDisplayMatching(_rect: MockWorkArea): MockDisplay {
      return this.getPrimaryDisplay();
    }

    reset(): void {
      this.removeAllListeners();
      this.displays = [defaultDisplay()];
    }
  }

  const mockScreen = new MockScreen();

  class MockContentView extends EventEmitter {
    readonly addChildView = vi.fn();
    boundsOverride?: { x: number; y: number; width: number; height: number };
    readonly #owner: () => { width: number; height: number };

    constructor(owner: () => { width: number; height: number }) {
      super();
      this.#owner = owner;
    }

    getBounds(): { x: number; y: number; width: number; height: number } {
      if (this.boundsOverride) return { ...this.boundsOverride };
      const { width, height } = this.#owner();
      return { x: 0, y: 0, width, height };
    }
  }

  class MockBaseWindow extends EventEmitter {
    readonly contentView: MockContentView;
    readonly show = vi.fn(() => {
      this.visible = true;
    });
    readonly hide = vi.fn(() => {
      this.visible = false;
    });
    readonly focus = vi.fn();
    readonly restore = vi.fn(() => {
      this.minimized = false;
    });
    readonly minimize = vi.fn(() => {
      this.minimized = true;
    });
    readonly maximize = vi.fn(() => {
      this.maximized = true;
    });
    readonly unmaximize = vi.fn(() => {
      this.maximized = false;
    });
    readonly close = vi.fn();
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setBounds = vi.fn(
      (
        next: Partial<{ x: number; y: number; width: number; height: number }>,
      ) => {
        this.bounds = { ...this.bounds, ...next };
      },
    );
    readonly getBounds = () => ({ ...this.bounds });
    readonly getContentBounds = () => ({
      width: this.bounds.width,
      height: this.bounds.height,
    });
    readonly getNormalBounds = () => ({ ...this.bounds });
    readonly isMinimized = () => this.minimized;
    readonly isMaximized = () => this.maximized;
    readonly isFullScreen = () => this.fullScreen;
    readonly isVisible = () => this.visible;
    readonly isFocused = () => true;
    readonly setWindowButtonVisibility = vi.fn();
    readonly isDestroyed = () => this.destroyed;
    bounds: { x: number; y: number; width: number; height: number };
    minimized = false;
    maximized = false;
    fullScreen = false;
    visible: boolean;
    destroyed = false;
    readonly options: Record<string, unknown>;

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      this.bounds = {
        x: typeof options.x === "number" ? options.x : 0,
        y: typeof options.y === "number" ? options.y : 0,
        width: typeof options.width === "number" ? options.width : 1280,
        height: typeof options.height === "number" ? options.height : 820,
      };
      this.contentView = new MockContentView(() => ({
        width: this.bounds.width,
        height: this.bounds.height,
      }));
      this.visible = options.show !== false;
      windows.push(this);
    }
  }

  const menuPopup = vi.fn();
  const buildFromTemplate = vi.fn((template: unknown[]) => ({
    popup: menuPopup,
    template,
  }));
  const clipboardWriteText = vi.fn();

  return {
    windows,
    views,
    netFetch,
    menuPopup,
    buildFromTemplate,
    clipboardWriteText,
    screen: mockScreen,
    MockBaseWindow,
    MockWebContentsView,
  };
});

vi.mock("electron", () => ({
  BaseWindow: state.MockBaseWindow,
  Menu: {
    buildFromTemplate: (...args: unknown[]) =>
      state.buildFromTemplate(...(args as [unknown[]])),
  },
  WebContentsView: state.MockWebContentsView,
  app: {
    getPath: vi.fn(() => "/Users/test/Downloads"),
  },
  clipboard: {
    writeText: (...args: unknown[]) => state.clipboardWriteText(...args),
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  nativeImage: {
    createFromBuffer: vi.fn(() => ({})),
  },
  net: {
    fetch: (...args: unknown[]) => state.netFetch(...args),
  },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(),
    unhandle: vi.fn(),
  },
  screen: state.screen,
  session: {
    defaultSession: {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onHeadersReceived: vi.fn() },
    },
  },
  shell: {
    openExternal: vi.fn(async () => {}),
  },
}));

vi.mock("../../resources/icon.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({
    default: new Uint8Array([1, 2]),
  }),
);
vi.mock("../shell/offline.html", () => ({
  default: '<html lang="en"><script>/* offline */</script></html>',
}));
vi.mock("../shell/titlebar.html", () => ({
  default: '<html lang="en"><script>/* titlebar */</script></html>',
}));
vi.mock("../shell/messages.html", () => ({
  default: "<script>/* messages */</script>",
}));

import { ipcMain, protocol, session } from "electron";

import { IPC } from "../shared/api.js";
import { SHELL_IPC } from "../shared/shell.js";
import { ConfigStore } from "./config.js";
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { LanguageModule } from "./language.js";
import { EventBus, ModuleHost, type Module } from "./modules.js";
import { PreviewViews } from "./preview-views.js";
import { tempDirectory } from "./test-support.js";
import {
  WindowManagerModule,
  clampWindowBounds,
  type MicrophoneAccessApi,
} from "./window-manager.js";

const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

function setup(
  configPatch: Record<string, unknown> = {},
  options: {
    background?: boolean;
    localServerResumable?: (serverUrl: string) => Promise<boolean>;
    microphoneAccess?: MicrophoneAccessApi;
    hideOnClose?: () => boolean | Promise<boolean>;
    requestQuit?: () => void | Promise<void>;
  } = {},
) {
  const logs: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const bus = new EventBus();
  const config = new ConfigStore(
    path.join(tempDirectory(), "config.json"),
    configPatch,
  );
  const diagnosticsStub: Module = {
    name: "Diagnostics",
    dependsOn: [],
    start: async () => {},
    stop: async () => {},
  };
  Object.assign(diagnosticsStub, { uploadUrl: () => undefined });
  const language = new LanguageModule({ systemLanguages: () => ["en-US"] });
  const manager = new WindowManagerModule({
    preload: "/preload.cjs",
    shellPreload: "/shell.cjs",
    background: options.background ?? false,
    ...(options.hideOnClose ? { hideOnClose: options.hideOnClose } : {}),
    ...(options.requestQuit ? { requestQuit: options.requestQuit } : {}),
    ...(options.localServerResumable
      ? { localServerResumable: options.localServerResumable }
      : {}),
    ...(options.microphoneAccess
      ? { microphoneAccess: options.microphoneAccess }
      : {}),
  });
  const host = new ModuleHost(
    [
      {
        name: "Config",
        dependsOn: [],
        start: async () => {},
        stop: async () => {},
      },
      diagnosticsStub,
      language,
      manager,
    ],
    {
      config,
      bus,
      log: {
        info: (event, fields) => logs.push({ level: "info", event, fields }),
        warn: (event, fields) => logs.push({ level: "warn", event, fields }),
        error: (event, fields) => logs.push({ level: "error", event, fields }),
      },
    },
  );
  return { manager, host, config, bus, logs, language };
}

function contentView() {
  return state.views.at(-1)!;
}

function titlebarView() {
  return state.views.length > 1 ? state.views[0] : undefined;
}

describe("WindowManagerModule", () => {
  beforeEach(() => {
    state.windows.length = 0;
    state.views.length = 0;
    state.netFetch.mockReset();
    state.screen.reset();
  });

  it("skips duplicate loadURL on hot start when local_ready matches boot origin", async () => {
    const local = "http://localhost:3000";
    const { manager, host } = setup({ serverUrl: local });
    await host.start();

    const content = contentView().webContents;
    expect(content.loadURL).toHaveBeenCalledTimes(1);
    expect(content.loadURL).toHaveBeenCalledWith(local);

    manager.setServer(local, undefined, { reason: "local_ready" });
    await flush();
    expect(content.loadURL).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("shows starting instead of offline on cold resume failure and reloads once ready", async () => {
    const local = "http://localhost:3000";
    const { manager, host } = setup(
      { serverUrl: local },
      { localServerResumable: async () => true },
    );
    await host.start();

    const content = contentView().webContents;
    expect(content.loadURL).toHaveBeenCalledTimes(1);

    content.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      local,
      true,
    );
    await flush();
    expect(content.loadURL).toHaveBeenCalledTimes(2);
    expect(content.loadURL).toHaveBeenLastCalledWith(
      "app://offline/?starting=1",
    );

    manager.setServer(local, local, { reason: "resume_ready" });
    await flush();
    expect(content.loadURL).toHaveBeenCalledTimes(3);
    expect(content.loadURL).toHaveBeenLastCalledWith(local);
    await host.stop("quit");
  });

  it("leaves app://offline/?starting=1 for the new port and ignores stale old-port load failures", async () => {
    const previousPort = "http://localhost:62986";
    const movedPort = "http://localhost:63009";
    let resolveResumable!: (value: boolean) => void;
    const { manager, host, config } = setup(
      { serverUrl: previousPort },
      {
        localServerResumable: () =>
          new Promise<boolean>((resolve) => {
            resolveResumable = resolve;
          }),
      },
    );
    await host.start();

    const content = contentView().webContents;
    // Simulate boot failing on the old port while resume moves it to 63009.
    content.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      `${previousPort}/`,
      true,
    );
    manager.showStarting();
    expect(content.loadURL).toHaveBeenLastCalledWith(
      "app://offline/?starting=1",
    );

    manager.setServer(movedPort, previousPort, { reason: "resume_ready" });
    expect(config.get().serverUrl).toBe(movedPort);

    // Late resolution of the old port's resumable check and a late
    // did-fail-load for the superseded port must not trap the window on
    // Starting.
    resolveResumable(true);
    await flush();
    expect(content.loadURL).toHaveBeenLastCalledWith(movedPort);

    const loadsAfterMove = content.loadURL.mock.calls.length;
    content.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      `${previousPort}/`,
      true,
    );
    await flush();
    expect(content.loadURL).toHaveBeenCalledTimes(loadsAfterMove);
    expect(content.loadURL).toHaveBeenLastCalledWith(movedPort);
    await host.stop("quit");
  });

  it("ignores stale localServerResumable checks from an earlier did-fail-load on the same origin", async () => {
    const local = "http://localhost:3000";
    const resolvers: Array<(value: boolean) => void> = [];
    const { manager, host } = setup(
      { serverUrl: local },
      {
        localServerResumable: () =>
          new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    );
    await host.start();

    const content = contentView().webContents;
    // First load fails while localServerResumable is still pending.
    content.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      `${local}/`,
      true,
    );
    // A retry triggers a new load that also fails.
    manager.loadServer("retry");
    content.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      `${local}/`,
      true,
    );
    expect(resolvers).toHaveLength(2);

    // Resolving the first (superseded) check with true must not trap the window
    // on Starting; the second check decides the fallback page.
    resolvers[0]!(true);
    await flush();
    expect(content.loadURL).toHaveBeenLastCalledWith(local);

    resolvers[1]!(false);
    await flush();
    expect(content.loadURL).toHaveBeenLastCalledWith(
      `app://offline/?server=${encodeURIComponent(local)}&error=ERR_CONNECTION_REFUSED`,
    );
    await host.stop("quit");
  });

  it("reloads on port move and keeps a user-selected remote server", async () => {
    const local = "http://localhost:3000";
    const moved = "http://localhost:3001";
    const remote = "https://remote.example.com";
    const { manager, host, bus, config } = setup({ serverUrl: local });
    const movedListener = vi.fn();
    bus.on("server.moved", movedListener);
    await host.start();

    const content = contentView().webContents;
    content.loading = false;
    content.emit("did-finish-load");

    manager.setServer(moved, local, { reason: "resume_ready" });
    await flush();
    expect(movedListener).toHaveBeenCalledWith(local, moved);
    expect(config.get().serverUrl).toBe(moved);
    expect(content.loadURL).toHaveBeenLastCalledWith(moved);

    manager.setServer(remote, undefined, { reason: "server_changed" });
    await flush();
    expect(config.get().serverUrl).toBe(remote);
    expect(content.loadURL).toHaveBeenLastCalledWith(remote);

    const loadsBefore = content.loadURL.mock.calls.length;
    manager.setServer(moved, local, { reason: "resume_ready" });
    await flush();
    expect(config.get().serverUrl).toBe(remote);
    expect(content.loadURL).toHaveBeenCalledTimes(loadsBefore);
    await host.stop("quit");
  });

  it("reloads on retry after start-failed or remote offline failure", async () => {
    const remote = "https://remote.example.com";
    const { manager, host, bus } = setup(
      { serverUrl: remote },
      { localServerResumable: async () => false },
    );
    const unreachable = vi.fn();
    bus.on("local-server.unreachable", unreachable);
    await host.start();

    const content = contentView().webContents;
    content.emit(
      "did-fail-load",
      {},
      -105,
      "ERR_NAME_NOT_RESOLVED",
      remote,
      true,
    );
    await flush();
    expect(content.loadURL).toHaveBeenLastCalledWith(
      `app://offline/?server=${encodeURIComponent(remote)}&error=ERR_NAME_NOT_RESOLVED`,
    );
    // The local server, when it is the one shown, checks itself.
    expect(unreachable).toHaveBeenCalledOnce();

    manager.loadServer("retry");
    expect(content.loadURL).toHaveBeenLastCalledWith(remote);

    manager.showStartFailed("broken");
    expect(content.loadURL).toHaveBeenLastCalledWith(
      "app://offline/?failed=broken",
    );

    manager.loadServer("retry");
    expect(content.loadURL).toHaveBeenLastCalledWith(remote);
    await host.stop("quit");
  });

  it("logs window.did_finish_load without query or hash and records zero setup-to-load when already loaded", async () => {
    const remote = "https://remote.example.com";
    const { manager, host, logs } = setup({ serverUrl: remote });
    await host.start();

    const content = contentView().webContents;
    content.url = `${remote}/rooms/1?token=secret#frag`;
    content.loading = false;
    content.emit("did-finish-load");

    expect(logs).toContainEqual({
      level: "info",
      event: "window.did_finish_load",
      fields: {
        reason: "boot",
        duration_ms: expect.any(Number),
        target: `${remote}/rooms/1`,
      },
    });

    manager.markOpenFromSetup();
    expect(logs).toContainEqual({
      level: "info",
      event: "local_server.timing",
      fields: { step: "open_linger_to_load", ms: 0 },
    });
    await host.stop("quit");
  });

  it("preloads authenticated window hidden and reveals it on show without reloading", async () => {
    const local = "http://localhost:3000";
    const { manager, host } = setup(
      { serverUrl: local, computerId: "cmp_1" },
      { background: true },
    );
    await host.start();
    expect(state.windows).toHaveLength(0);

    manager.preloadAuthenticated(local);
    expect(state.windows).toHaveLength(1);
    const win = state.windows[0]!;
    expect(win.options.show).toBe(false);
    expect(win.show).not.toHaveBeenCalled();

    const content = contentView().webContents;
    expect(content.loadURL).toHaveBeenCalledTimes(1);
    expect(content.loadURL).toHaveBeenCalledWith(local);

    content.loading = false;
    content.emit("did-finish-load");
    expect(win.show).not.toHaveBeenCalled();

    manager.setServer(local, local, { reason: "resume_ready" });
    await flush();
    expect(content.loadURL).toHaveBeenCalledTimes(1);

    manager.show();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(content.loadURL).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("reloads a failed hidden preloaded window on openFromSetup and show instead of revealing an offline error page", async () => {
    const local = "http://localhost:3000";
    const { manager, host } = setup(
      { serverUrl: local, computerId: "cmp_1" },
      { background: true, localServerResumable: async () => false },
    );
    await host.start();

    manager.preloadAuthenticated(local);
    const win = state.windows[0]!;
    const content = contentView().webContents;
    expect(content.loadURL).toHaveBeenCalledTimes(1);

    content.loading = false;
    content.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      local,
      true,
    );
    await flush();
    expect(win.show).not.toHaveBeenCalled();
    expect(content.getURL()).toMatch(/^app:\/\/offline\//);

    // Switching from Setup must keep the window hidden until the clean reload completes.
    await manager.openFromSetup();
    expect(win.show).not.toHaveBeenCalled();
    expect(content.loadURL).toHaveBeenLastCalledWith(local);

    content.loading = false;
    content.emit("did-finish-load");
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);

    // A later hidden failure also recovers cleanly when reopened via show().
    manager.hide();
    expect(win.isVisible()).toBe(false);
    content.emit(
      "did-fail-load",
      {},
      -102,
      "ERR_CONNECTION_REFUSED",
      local,
      true,
    );
    await flush();
    expect(content.getURL()).toMatch(/^app:\/\/offline\//);

    const loadsBeforeShow = content.loadURL.mock.calls.length;
    manager.show();
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(content.loadURL).toHaveBeenCalledTimes(loadsBeforeShow + 1);
    expect(content.loadURL).toHaveBeenLastCalledWith(local);

    content.loading = false;
    content.emit("did-finish-load");
    expect(win.show).toHaveBeenCalledTimes(2);
    await host.stop("quit");
  });

  it("reloads a hidden preloaded window showing a Web route error surface on openFromSetup before revealing it", async () => {
    const local = "http://localhost:3000";
    const { manager, host, logs } = setup(
      { serverUrl: local, computerId: "cmp_1" },
      { background: true },
    );
    await host.start();

    manager.preloadAuthenticated(local);
    const win = state.windows[0]!;
    const content = contentView().webContents;
    content.url = `${local}/`;
    content.loading = false;
    content.emit("did-finish-load");
    expect(win.show).not.toHaveBeenCalled();

    // Simulate FullPageRouteErrorView rendered inside the hidden preloaded SPA.
    content.executeJavaScript.mockResolvedValueOnce(true as never);

    await manager.openFromSetup();
    expect(win.show).not.toHaveBeenCalled();
    expect(content.loadURL).toHaveBeenCalledTimes(2);
    expect(content.loadURL).toHaveBeenLastCalledWith(local);
    expect(logs).toContainEqual({
      level: "info",
      event: "window.preloaded_error_surface_reloaded",
      fields: { target: `${local}/` },
    });

    content.loading = false;
    content.emit("did-finish-load");
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("reveals a healthy preloaded hidden window immediately on openFromSetup without reloading", async () => {
    const local = "http://localhost:3000";
    const { manager, host, logs } = setup(
      { serverUrl: local, computerId: "cmp_1" },
      { background: true },
    );
    await host.start();

    manager.preloadAuthenticated(local);
    const win = state.windows[0]!;
    const content = contentView().webContents;
    content.url = `${local}/t/tenant-1/rooms/room-1/chat`;
    content.loading = false;
    content.emit("did-finish-load");

    content.executeJavaScript.mockResolvedValueOnce(false as never);

    await manager.openFromSetup();
    expect(content.loadURL).toHaveBeenCalledTimes(1);
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(logs).toContainEqual({
      level: "info",
      event: "local_server.timing",
      fields: { step: "open_linger_to_load", ms: 0 },
    });
    await host.stop("quit");
  });

  it("waits for an in-flight hidden preload on openFromSetup instead of flashing an unfinished window", async () => {
    const local = "http://localhost:3000";
    const { manager, host } = setup(
      { serverUrl: local, computerId: "cmp_1" },
      { background: true },
    );
    await host.start();

    manager.preloadAuthenticated(local);
    const win = state.windows[0]!;
    const content = contentView().webContents;
    expect(content.isLoading()).toBe(true);

    await manager.openFromSetup();
    expect(content.loadURL).toHaveBeenCalledTimes(1);
    expect(win.show).not.toHaveBeenCalled();

    content.loading = false;
    content.emit("did-finish-load");
    expect(win.show).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("preserves a hidden start-failed recovery screen when reopened via show()", async () => {
    const local = "http://localhost:3000";
    const { manager, host } = setup({ serverUrl: local, computerId: "cmp_1" });
    await host.start();
    const win = state.windows[0]!;
    const content = contentView().webContents;
    content.loading = false;
    content.emit("did-finish-load");
    expect(win.isVisible()).toBe(true);

    manager.hide();
    expect(win.isVisible()).toBe(false);

    manager.showStartFailed("Database refused to start");
    expect(content.getURL()).toBe(
      "app://offline/?failed=Database+refused+to+start",
    );
    const loadsBeforeShow = content.loadURL.mock.calls.length;

    manager.show();
    expect(win.show).toHaveBeenCalledTimes(2);
    expect(content.loadURL).toHaveBeenCalledTimes(loadsBeforeShow);
    expect(content.getURL()).toBe(
      "app://offline/?failed=Database+refused+to+start",
    );
    await host.stop("quit");
  });

  it("defers navigating a hidden window on local_ready during re-setup until preloadAuthenticated runs", async () => {
    const previous = "http://localhost:3000";
    const next = "http://localhost:3001";
    const { manager, host, config } = setup({
      serverUrl: previous,
      computerId: "cmp_1",
    });
    await host.start();
    const win = state.windows[0]!;
    const content = contentView().webContents;
    content.loading = false;
    content.emit("did-finish-load");

    // Simulate entering Setup from start-failed (/reset hides the window without destroying it).
    manager.showStartFailed("old failure");
    manager.hide();
    expect(win.isVisible()).toBe(false);
    const loadsBeforeLocalReady = content.loadURL.mock.calls.length;

    manager.setServer(next, previous, { reason: "local_ready" });
    await flush();
    expect(config.get().serverUrl).toBe(next);
    // Must not navigate prematurely before enroll() and awaitAgents() complete.
    expect(content.loadURL).toHaveBeenCalledTimes(loadsBeforeLocalReady);

    // Once awaitAgents finishes, preloadAuthenticated loads the ready server hidden.
    manager.preloadAuthenticated(next);
    expect(content.loadURL).toHaveBeenCalledTimes(loadsBeforeLocalReady + 1);
    expect(content.loadURL).toHaveBeenLastCalledWith(next);
    expect(win.isVisible()).toBe(false);
    await host.stop("quit");
  });

  it("prewarms / and /assets/* static assets and swallows errors", async () => {
    const local = "http://localhost:3000";
    const { manager, host } = setup({ serverUrl: local }, { background: true });
    await host.start();

    state.netFetch.mockImplementation(async (url: string) => {
      if (url === `${local}/`) {
        return new Response(
          '<html><head><link rel="modulepreload" href="/assets/vendor.js"><link href="/assets/app.css" rel="stylesheet"></head><body><script type="module" src="/assets/index.js"></script></body></html>',
          { status: 200 },
        );
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    });

    await manager.prewarmAssets(local);
    expect(state.netFetch.mock.calls.map((c) => c[0])).toEqual([
      `${local}/`,
      `${local}/assets/index.js`,
      `${local}/assets/vendor.js`,
      `${local}/assets/app.css`,
    ]);

    state.netFetch.mockRejectedValueOnce(new Error("offline"));
    await expect(manager.prewarmAssets(local)).resolves.toBeUndefined();
    await host.stop("quit");
  });

  it("registers no ready-to-show listener on BaseWindow and reveals on did-finish-load", async () => {
    const remote = "https://remote.example.com";
    const { host } = setup({ serverUrl: remote });
    await host.start();

    const win = state.windows[0]!;
    expect(win.listenerCount("ready-to-show")).toBe(0);
    expect(win.show).not.toHaveBeenCalled();

    const content = contentView().webContents;
    content.loading = false;
    content.emit("did-finish-load");

    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);

    // Subsequent loads do not re-reveal the window.
    content.emit("did-finish-load");
    expect(win.show).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("reveals the hidden window on did-fail-load without waiting for fallback load", async () => {
    const remote = "https://remote.example.com";
    const { host } = setup(
      { serverUrl: remote },
      { localServerResumable: async () => false },
    );
    await host.start();

    const win = state.windows[0]!;
    expect(win.show).not.toHaveBeenCalled();

    const content = contentView().webContents;
    content.emit(
      "did-fail-load",
      {},
      -105,
      "ERR_NAME_NOT_RESOLVED",
      remote,
      true,
    );

    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.focus).toHaveBeenCalledTimes(1);

    await flush();
    content.emit("did-finish-load");
    expect(win.show).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("reveals the hidden window via timeout fallback when load stalls", async () => {
    vi.useFakeTimers();
    try {
      const remote = "https://slow.example.com";
      const { host } = setup({ serverUrl: remote });
      await host.start();

      const win = state.windows[0]!;
      expect(win.show).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1_499);
      expect(win.show).not.toHaveBeenCalled();

      vi.advanceTimersByTime(1);
      expect(win.show).toHaveBeenCalledTimes(1);
      expect(win.focus).toHaveBeenCalledTimes(1);
      await host.stop("quit");
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes the previews of a page that navigates away or crashes", async () => {
    const closeAll = vi.spyOn(PreviewViews.prototype, "closeAll");
    const { host } = setup({ serverUrl: "http://localhost:3000" });
    await host.start();
    const content = contentView().webContents;
    closeAll.mockClear();
    content.emit("did-navigate-in-page");
    expect(closeAll).not.toHaveBeenCalled();
    content.emit("did-navigate");
    content.emit("render-process-gone");
    expect(closeAll).toHaveBeenCalledTimes(2);
    await host.stop("quit");
    closeAll.mockRestore();
  });

  it("keeps framing rules for the preview frame and reports a refusal", async () => {
    const local = "http://localhost:3000";
    const { host } = setup({ serverUrl: local });
    await host.start();
    const content = contentView().webContents;
    const onHeaders = vi.mocked(
      session.defaultSession.webRequest.onHeadersReceived,
    );
    const handler = onHeaders.mock.calls.at(-1)![0] as unknown as (
      details: Record<string, unknown>,
      done: (response: Record<string, unknown>) => void,
    ) => void;
    const respond = (details: Record<string, unknown>) => {
      const done = vi.fn();
      handler(
        {
          resourceType: "subFrame",
          webContentsId: content.id,
          statusCode: 200,
          url: "https://linear.app/a",
          responseHeaders: {
            "X-Frame-Options": ["DENY"],
            "Content-Type": ["text/html"],
          },
          ...details,
        },
        done,
      );
      return done.mock.calls[0]![0];
    };

    expect(respond({ frame: { name: "" } })).toEqual({
      responseHeaders: { "Content-Type": ["text/html"] },
    });
    expect(content.send).not.toHaveBeenCalled();

    expect(
      respond({ frame: { name: "linger-url-preview:a" }, statusCode: 302 }),
    ).toEqual({});
    expect(content.send).not.toHaveBeenCalled();

    expect(respond({ frame: { name: "linger-url-preview:a" } })).toEqual({});
    expect(content.send).toHaveBeenCalledExactlyOnceWith(
      IPC.previewFrameRefused,
      "linger-url-preview:a",
      "https://linear.app/a",
    );

    expect(
      respond({ frame: { name: "linger-url-preview:a" }, webContentsId: 99 }),
    ).toEqual({});
    expect(respond({ resourceType: "mainFrame" })).toEqual({});
    expect(content.send).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("serves the shell pages in the shell's language and redraws the title bar on a change", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    // Only Windows and Linux draw the title bar.
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const { host, language } = setup({ serverUrl: "http://localhost:3000" });
      await host.start();
      const serve = vi.mocked(protocol.handle).mock.calls.at(-1)![1];
      const page = async (url: string) =>
        (await serve(new Request(url) as never)).text();
      expect(await page("app://shell/titlebar")).toContain('lang="en"');

      const titlebar = state.views[0]!.webContents;
      language.choose("zh-CN");
      expect(titlebar.reload).toHaveBeenCalledOnce();
      const titlebarPage = await page("app://shell/titlebar");
      expect(titlebarPage).toContain('<html lang="zh-CN"');
      expect(titlebarPage).toContain(zhCN.titlebar.close);
      expect(await page("app://offline/")).toContain(
        zhCN.offline.unreachableTitle,
      );
      const fontResponse = await serve(
        new Request("app://offline/geist.woff2") as never,
      );
      expect(fontResponse.status).toBe(200);
      expect(fontResponse.headers.get("content-type")).toBe("font/woff2");
      await host.stop("quit");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("loads minimal updating page once and pushes subsequent stage progress without reloading", async () => {
    const { host, manager } = setup({ serverUrl: "http://localhost:3000" });
    await host.start();
    const content = state.views.at(-1)!.webContents;
    content.loadURL.mockClear();

    manager.showUpdatingProgress({
      title: "Updating services",
      detail: "Preparing service update…",
      percent: 10,
      tone: "normal",
    });
    expect(content.loadURL).toHaveBeenCalledTimes(1);
    const firstUrl = new URL(content.loadURL.mock.calls[0]![0] as string);
    expect(`${firstUrl.protocol}//${firstUrl.host}`).toBe("app://offline");
    expect(firstUrl.searchParams.get("updating")).toBe("1");
    expect(firstUrl.searchParams.get("percent")).toBe("10");
    expect(firstUrl.searchParams.get("title")).toBe("Updating services");

    // Once the app://offline updating page finishes loading, subsequent updates
    // push directly via executeJavaScript without reloading the view.
    content.emit("did-finish-load");
    expect(content.executeJavaScript).toHaveBeenCalledTimes(1);

    manager.showUpdatingProgress({
      title: "Updating services",
      detail: "Starting services and verifying health…",
      percent: 75,
      tone: "normal",
    });
    manager.showUpdatingProgress({
      title: "Updating services",
      detail: "Health check failed, rolling back automatically…",
      percent: 55,
      tone: "rollback",
    });
    expect(content.loadURL).toHaveBeenCalledTimes(1);
    expect(content.executeJavaScript).toHaveBeenCalledTimes(3);
    expect(content.executeJavaScript.mock.calls[1]![0]).toContain(
      '"percent":75',
    );
    expect(content.executeJavaScript.mock.calls[2]![0]).toContain(
      '"tone":"rollback"',
    );

    // Verify the real offline.html ships the minimal centered updating design.
    const realOfflineHtml = readFileSync(
      path.join(import.meta.dirname, "../shell/offline.html"),
      "utf8",
    );
    expect(realOfflineHtml).toContain('body[data-mode="updating"]');
    expect(realOfflineHtml).toContain("radial-gradient(");
    expect(realOfflineHtml).toContain("window.__lingerSetUpdateProgress");
    expect(realOfflineHtml).toContain("#b5320a");

    await host.stop("quit");
  });

  it("hide() cancels a pending startup reveal so a subsequent offline load stays hidden", async () => {
    const { manager, host, config } = setup({
      serverUrl: "http://localhost:3000",
    });
    await host.start();
    const win = state.windows[0]!;
    const content = contentView().webContents;
    expect(win.show).not.toHaveBeenCalled();

    config.update({ serverUrl: undefined });
    manager.hide();
    manager.loadServer();
    content.emit("did-finish-load");

    expect(win.hide).toHaveBeenCalledOnce();
    expect(win.show).not.toHaveBeenCalled();
    await host.stop("quit");
  });

  it("clamps off-screen persisted config.window bounds on startup", async () => {
    state.screen.displays = [
      { workArea: { x: 0, y: 25, width: 1440, height: 875 } },
    ];
    const { host } = setup({
      serverUrl: "http://localhost:3000",
      window: { x: 2400, y: 120, width: 1280, height: 820 },
    });
    await host.start();

    const win = state.windows[0]!;
    expect(win.options).toMatchObject({
      x: 160,
      y: 80,
      width: 1280,
      height: 820,
    });
    expect(win.getNormalBounds()).toEqual({
      x: 160,
      y: 80,
      width: 1280,
      height: 820,
    });
    await host.stop("quit");
  });

  it("repositions an open off-screen window on display-removed and skips maximized, minimized, or full-screen windows", async () => {
    state.screen.displays = [
      { workArea: { x: 0, y: 0, width: 1440, height: 900 } },
      { workArea: { x: 1440, y: 0, width: 1920, height: 1080 } },
    ];
    const { host, config } = setup({
      serverUrl: "http://localhost:3000",
      window: { x: 1600, y: 100, width: 1200, height: 800 },
    });
    await host.start();

    const win = state.windows[0]!;
    expect(win.getNormalBounds()).toEqual({
      x: 1600,
      y: 100,
      width: 1200,
      height: 800,
    });

    // Unplug the secondary monitor while the window is maximized: skip clamping.
    state.screen.displays = [
      { workArea: { x: 0, y: 0, width: 1440, height: 900 } },
    ];
    win.maximized = true;
    state.screen.emit("display-removed");
    expect(win.setBounds).not.toHaveBeenCalled();

    // Also skip while minimized or full-screen.
    win.maximized = false;
    win.minimized = true;
    state.screen.emit("display-removed");
    expect(win.setBounds).not.toHaveBeenCalled();

    win.minimized = false;
    win.fullScreen = true;
    state.screen.emit("display-removed");
    expect(win.setBounds).not.toHaveBeenCalled();

    // In normal state, display-removed pulls the window back onto the remaining display.
    win.fullScreen = false;
    state.screen.emit("display-removed");
    expect(win.setBounds).toHaveBeenCalledExactlyOnceWith({
      x: 240,
      y: 100,
      width: 1200,
      height: 800,
    });
    expect(config.get().window).toEqual({
      x: 240,
      y: 100,
      width: 1200,
      height: 800,
    });
    await host.stop("quit");
  });

  it("clamps a hidden window on show() after its display was unplugged", async () => {
    state.screen.displays = [
      { workArea: { x: 0, y: 0, width: 1280, height: 800 } },
      { workArea: { x: 1280, y: 0, width: 1920, height: 1080 } },
    ];
    const { manager, host, config } = setup({
      serverUrl: "http://localhost:3000",
      window: { x: 1500, y: 80, width: 1200, height: 760 },
    });
    await host.start();
    const win = state.windows[0]!;
    manager.hide();

    // Simulate the display being gone without relying on an earlier event
    // (e.g., while minimized or if display metrics changed before re-show).
    win.minimized = true;
    state.screen.displays = [
      { workArea: { x: 0, y: 0, width: 1280, height: 800 } },
    ];
    state.screen.emit("display-removed");
    expect(win.setBounds).not.toHaveBeenCalled();

    manager.show();
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.setBounds).toHaveBeenCalledExactlyOnceWith({
      x: 80,
      y: 40,
      width: 1200,
      height: 760,
    });
    expect(win.setBounds.mock.invocationCallOrder[0]!).toBeLessThan(
      win.show.mock.invocationCallOrder[0]!,
    );
    expect(config.get().window).toEqual({
      x: 80,
      y: 40,
      width: 1200,
      height: 760,
    });
    await host.stop("quit");
  });

  it("re-clamps on unmaximize, leave-full-screen, and restore after a display was removed", async () => {
    const startOffScreen = async (
      flag: "maximized" | "fullScreen" | "minimized",
      event: "unmaximize" | "leave-full-screen" | "restore",
    ) => {
      state.windows.length = 0;
      state.views.length = 0;
      state.screen.reset();
      state.screen.displays = [
        { workArea: { x: 0, y: 0, width: 1440, height: 900 } },
        { workArea: { x: 1440, y: 0, width: 1920, height: 1080 } },
      ];
      const { host, config } = setup({
        serverUrl: "http://localhost:3000",
        window: { x: 1600, y: 100, width: 1200, height: 800 },
      });
      await host.start();
      const win = state.windows[0]!;
      win[flag] = true;
      state.screen.displays = [
        { workArea: { x: 0, y: 0, width: 1440, height: 900 } },
      ];
      state.screen.emit("display-removed");
      expect(win.setBounds).not.toHaveBeenCalled();

      win[flag] = false;
      win.emit(event);
      expect(win.setBounds).toHaveBeenCalledExactlyOnceWith({
        x: 240,
        y: 100,
        width: 1200,
        height: 800,
      });
      expect(config.get().window).toEqual({
        x: 240,
        y: 100,
        width: 1200,
        height: 800,
      });
      await host.stop("quit");
    };

    await startOffScreen("maximized", "unmaximize");
    await startOffScreen("fullScreen", "leave-full-screen");
    await startOffScreen("minimized", "restore");
  });

  it("show() clamps a minimized off-screen window even when isMinimized() stays true synchronously after restore()", async () => {
    state.screen.displays = [
      { workArea: { x: 0, y: 0, width: 1280, height: 800 } },
      { workArea: { x: 1280, y: 0, width: 1920, height: 1080 } },
    ];
    const { manager, host, config } = setup({
      serverUrl: "http://localhost:3000",
      window: { x: 1500, y: 80, width: 1200, height: 760 },
    });
    await host.start();
    const win = state.windows[0]!;
    win.minimized = true;
    // Simulate async window managers (X11/Wayland/macOS) where isMinimized()
    // still returns true immediately after restore().
    win.restore.mockImplementationOnce(() => {});
    state.screen.displays = [
      { workArea: { x: 0, y: 0, width: 1280, height: 800 } },
    ];

    manager.show();
    expect(win.restore).toHaveBeenCalledOnce();
    expect(win.isMinimized()).toBe(true);
    expect(win.setBounds).toHaveBeenCalledExactlyOnceWith({
      x: 80,
      y: 40,
      width: 1200,
      height: 760,
    });
    expect(win.setBounds.mock.invocationCallOrder[0]!).toBeLessThan(
      win.show.mock.invocationCallOrder[0]!,
    );
    expect(config.get().window).toEqual({
      x: 80,
      y: 40,
      width: 1200,
      height: 760,
    });
    await host.stop("quit");
  });

  it("preserves a deliberately off-edge window on a single screen across show()", async () => {
    state.screen.displays = [
      { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    ];
    const bounds = { x: 840, y: 100, width: 1280, height: 820 };
    const { manager, host } = setup({
      serverUrl: "http://localhost:3000",
      window: bounds,
    });
    await host.start();
    const win = state.windows[0]!;
    expect(win.options).toMatchObject(bounds);

    manager.hide();
    manager.show();
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.getNormalBounds()).toEqual(bounds);
    await host.stop("quit");
  });

  it("unsubscribes display-removed and display-metrics-changed listeners on stop()", async () => {
    const { host } = setup(
      { serverUrl: "http://localhost:3000" },
      { background: true },
    );
    await host.start();
    expect(state.screen.listenerCount("display-removed")).toBe(1);
    expect(state.screen.listenerCount("display-metrics-changed")).toBe(1);

    await host.stop("quit");
    expect(state.screen.listenerCount("display-removed")).toBe(0);
    expect(state.screen.listenerCount("display-metrics-changed")).toBe(0);
  });

  it("gives the title bar only the window state and window commands", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const { host } = setup({ serverUrl: "http://localhost:3000" });
      await host.start();
      const titlebar = titlebarView()!.webContents;
      const content = contentView().webContents;
      const window = state.windows.at(-1)!;
      const sender = { sender: titlebar };
      titlebar.getURL = () => "app://shell/titlebar";
      const getState = vi
        .mocked(ipcMain.handle)
        .mock.calls.filter(([channel]) => channel === SHELL_IPC.state)
        .at(-1)![1];
      expect(await getState(sender as never)).toEqual({
        platform: "linux",
        maximized: false,
        focused: true,
      });
      const command = vi
        .mocked(ipcMain.on)
        .mock.calls.filter(([channel]) => channel === SHELL_IPC.command)
        .at(-1)![1];
      const reloads = vi.mocked(content.reload).mock.calls.length;
      for (const name of ["back", "forward", "reload"])
        command(sender as never, name);
      expect(content.reload).toHaveBeenCalledTimes(reloads);
      command(sender as never, "minimize");
      expect(window.minimize).toHaveBeenCalledOnce();
      await host.stop("quit");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("hands keyboard focus to the page when the title bar gets focus", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const { host } = setup({ serverUrl: "http://localhost:3000" });
      await host.start();
      const titlebar = titlebarView()!.webContents;
      const content = contentView().webContents;
      const before = vi.mocked(content.focus).mock.calls.length;

      titlebar.focused = true;
      state.windows.at(-1)!.emit("focus");
      expect(content.focus).toHaveBeenCalledTimes(before + 1);

      titlebar.emit("focus");
      expect(content.focus).toHaveBeenCalledTimes(before + 2);
      expect(titlebar.focus).not.toHaveBeenCalled();
      await host.stop("quit");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("keeps keyboard focus on another child view (such as a preview) when the window is refocused", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    for (const value of ["linux", "win32"] as const) {
      Object.defineProperty(process, "platform", { value });
      try {
        state.windows.length = 0;
        state.views.length = 0;
        const { host } = setup({ serverUrl: "http://localhost:3000" });
        await host.start();
        const titlebar = titlebarView()!.webContents;
        const content = contentView().webContents;
        const preview = new state.MockWebContentsView();
        preview.webContents.focused = true;
        titlebar.focused = false;
        content.focused = false;

        const before = vi.mocked(content.focus).mock.calls.length;
        state.windows.at(-1)!.emit("focus");
        expect(content.focus).toHaveBeenCalledTimes(before);
        expect(preview.webContents.isFocused()).toBe(true);
        await host.stop("quit");
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    }
  });

  it("clamps Linux maximized CSD extents to display workArea and relayouts after delayed unmaximize settle", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.useFakeTimers();
    try {
      state.screen.displays = [
        { workArea: { x: 0, y: 32, width: 1600, height: 968 } },
      ];
      const { host } = setup({ serverUrl: "http://localhost:3000" });
      await host.start();
      const win = state.windows.at(-1)!;
      const titlebar = titlebarView()!;
      const content = contentView();

      expect(titlebar.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 1280,
        height: 40,
      });
      expect(content.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 40,
        width: 1280,
        height: 780,
      });

      // GNOME X11 maximize: bounds transiently include _GTK_FRAME_EXTENTS
      // (+32w/+42h => 1632x1010) before WM strips them.
      win.maximized = true;
      win.bounds = { x: -16, y: 22, width: 1632, height: 1010 };
      win.emit("resize");
      win.emit("maximize");
      expect(titlebar.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 1600,
        height: 40,
      });
      expect(content.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 40,
        width: 1600,
        height: 928,
      });

      // GNOME X11 unmaximize: resize & unmaximize fire while bounds still report
      // 1600x968, and the window shrinks to 1280x820 shortly afterward without
      // emitting another resize.
      win.maximized = false;
      win.bounds = { x: 0, y: 32, width: 1600, height: 968 };
      win.emit("resize");
      win.emit("unmaximize");
      win.bounds = { x: 160, y: 90, width: 1280, height: 820 };
      vi.advanceTimersByTime(60);

      expect(titlebar.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 1280,
        height: 40,
      });
      expect(content.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 40,
        width: 1280,
        height: 780,
      });

      // Fullscreen is not clamped to workArea (covers the desktop panel).
      win.maximized = true;
      win.fullScreen = true;
      win.bounds = { x: 0, y: 0, width: 1600, height: 1000 };
      win.emit("enter-full-screen");
      expect(content.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 40,
        width: 1600,
        height: 960,
      });

      await host.stop("quit");
    } finally {
      vi.useRealTimers();
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("relayouts immediately on contentView bounds-changed and clears timers on close", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.useFakeTimers();
    try {
      const { host } = setup({ serverUrl: "http://localhost:3000" });
      await host.start();
      const win = state.windows.at(-1)!;
      const titlebar = titlebarView()!;
      const content = contentView();

      // contentView reports the true client area even if getContentBounds lags.
      win.bounds = { x: 0, y: 0, width: 1600, height: 968 };
      win.contentView.boundsOverride = {
        x: 0,
        y: 0,
        width: 1280,
        height: 820,
      };
      win.emit("resize");
      win.contentView.boundsOverride = {
        x: 0,
        y: 0,
        width: 1100,
        height: 700,
      };
      win.contentView.emit("bounds-changed");

      expect(titlebar.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 1100,
        height: 40,
      });
      expect(content.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 40,
        width: 1100,
        height: 660,
      });

      // Pending settle timers are cancelled when the window closes.
      const beforeClose = content.setBounds.mock.calls.length;
      win.emit("unmaximize");
      expect(vi.getTimerCount()).toBeGreaterThan(0);
      win.contentView.boundsOverride = {
        x: 0,
        y: 0,
        width: 900,
        height: 600,
      };
      win.destroyed = true;
      win.emit("closed");
      expect(vi.getTimerCount()).toBe(0);
      vi.advanceTimersByTime(500);
      expect(content.setBounds).toHaveBeenCalledTimes(beforeClose);

      await host.stop("quit");
    } finally {
      vi.useRealTimers();
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("forwards IPC.voiceWindowClosed with frameName on direct voice-window close and suppresses it on replacement or teardown", async () => {
    const { EventEmitter } = await import("node:events");
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      const { host } = setup({ serverUrl: "http://localhost:3000" });
      await host.start();
      const content = contentView().webContents;

      const makeVoiceChild = () => {
        const childContents = Object.assign(new EventEmitter(), {
          opener: content.mainFrame,
          setWindowOpenHandler: vi.fn(),
          isDestroyed: vi.fn(() => false),
          close: vi.fn(() => {
            childContents.isDestroyed.mockReturnValue(true);
          }),
        });
        const child = Object.assign(new EventEmitter(), {
          webContents: childContents,
          setAlwaysOnTop: vi.fn(),
          setVisibleOnAllWorkspaces: vi.fn(),
          setMenuBarVisibility: vi.fn(),
          setTitle: vi.fn(),
          setPosition: vi.fn(),
          getBounds: vi.fn(() => ({ x: 0, y: 0, width: 360, height: 96 })),
          isDestroyed: vi.fn(() => false),
          destroy: vi.fn(() => {
            child.isDestroyed.mockReturnValue(true);
            child.emit("closed");
          }),
        });
        return { child, childContents };
      };

      // On Linux, direct user/WM `close` prevents Electron's default unload
      // wait, destroys the child window, and emits IPC.voiceWindowClosed once
      // with the exact frameName.
      const first = makeVoiceChild();
      content.emit("did-create-window", first.child, {
        frameName: "linger-voice-window-1",
      });
      const wmCloseEvent = { preventDefault: vi.fn() };
      first.child.emit("close", wmCloseEvent);
      expect(wmCloseEvent.preventDefault).toHaveBeenCalledOnce();
      expect(first.child.destroy).toHaveBeenCalledOnce();
      expect(content.send).toHaveBeenCalledTimes(1);
      expect(content.send).toHaveBeenCalledWith(
        IPC.voiceWindowClosed,
        "linger-voice-window-1",
      );

      // On macOS/Windows, `close` is not intercepted so older Web releases keep
      // normal DOM `pagehide`, while `closed` still emits IPC.voiceWindowClosed.
      content.send.mockClear();
      Object.defineProperty(process, "platform", { value: "darwin" });
      const macVoice = makeVoiceChild();
      content.emit("did-create-window", macVoice.child, {
        frameName: "linger-voice-window-mac",
      });
      const macCloseEvent = { preventDefault: vi.fn() };
      macVoice.child.emit("close", macCloseEvent);
      expect(macCloseEvent.preventDefault).not.toHaveBeenCalled();
      expect(macVoice.child.destroy).not.toHaveBeenCalled();
      expect(content.send).not.toHaveBeenCalledWith(
        IPC.voiceWindowClosed,
        expect.anything(),
      );
      macVoice.child.emit("closed");
      expect(content.send).toHaveBeenCalledTimes(1);
      expect(content.send).toHaveBeenCalledWith(
        IPC.voiceWindowClosed,
        "linger-voice-window-mac",
      );

      // Replacing a floating window destroys the old one without sending IPC.
      content.send.mockClear();
      Object.defineProperty(process, "platform", { value: "linux" });
      const second = makeVoiceChild();
      const third = makeVoiceChild();
      content.emit("did-create-window", second.child, {
        frameName: "linger-voice-window-2",
      });
      content.emit("did-create-window", third.child, {
        frameName: "linger-voice-window-3",
      });
      expect(second.child.destroy).toHaveBeenCalledOnce();
      expect(content.send).not.toHaveBeenCalledWith(
        IPC.voiceWindowClosed,
        expect.anything(),
      );

      // Main-window teardown destroys the active voice window without sending IPC.
      state.windows.at(-1)!.emit("closed");
      expect(third.child.destroy).toHaveBeenCalledOnce();
      expect(content.send).not.toHaveBeenCalledWith(
        IPC.voiceWindowClosed,
        expect.anything(),
      );
      await host.stop("quit");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("opens Voice Mode islands frameless on macOS and Windows, negotiates inset per window, clamps narrow workAreas, and verifies applied bounds", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    for (const os of ["darwin", "win32"] as const) {
      Object.defineProperty(process, "platform", { value: os });
      try {
        state.windows.length = 0;
        state.views.length = 0;
        const { EventEmitter } = await import("node:events");
        const { host, manager: windows } = setup({
          serverUrl: "http://localhost:3000",
        });
        await host.start();
        const content = contentView().webContents;
        content.url = "http://localhost:3000/t/1/rooms/2/chat";

        const openHandler = content.setWindowOpenHandler.mock.calls.at(
          -1,
        )![0] as (details: { url: string; frameName: string }) => {
          action: string;
          overrideBrowserWindowOptions?: Record<string, unknown>;
        };

        const pad = 32;
        const islandDecision = openHandler({
          url: "about:blank",
          frameName: "linger-voice-window-island-inset-1",
        });
        expect(islandDecision.action).toBe("allow");
        expect(islandDecision.overrideBrowserWindowOptions).toMatchObject({
          width: 360 + pad,
          height: 48 + pad,
          frame: false,
          transparent: true,
          backgroundColor: "#00000000",
          hasShadow: false,
          roundedCorners: false,
          ...(os === "win32" ? { thickFrame: false } : {}),
          resizable: false,
          minWidth: 360 + pad,
          minHeight: 48 + pad,
        });

        // Legacy Web builds opening `-island-` without `-inset` keep tight 360x48 geometry.
        const legacyIslandDecision = openHandler({
          url: "about:blank",
          frameName: "linger-voice-window-island-legacy",
        });
        expect(legacyIslandDecision.action).toBe("allow");
        expect(legacyIslandDecision.overrideBrowserWindowOptions).toMatchObject(
          {
            width: 360,
            height: 48,
            minWidth: 360,
            minHeight: 48,
            frame: false,
            transparent: true,
          },
        );

        const recordingDecision = openHandler({
          url: "about:blank",
          frameName: "linger-voice-window-2",
        });
        expect(recordingDecision.action).toBe("allow");
        expect(
          recordingDecision.overrideBrowserWindowOptions,
        ).not.toHaveProperty("frame", false);

        const makeChild = (
          initialBounds: {
            x: number;
            y: number;
            width: number;
            height: number;
          },
          options: { readonly ignoreResize?: boolean } = {},
        ) => {
          let current = { ...initialBounds };
          const childContents = Object.assign(new EventEmitter(), {
            opener: content.mainFrame,
            setWindowOpenHandler: vi.fn(),
            isDestroyed: vi.fn(() => false),
            close: vi.fn(),
          });
          const child = Object.assign(new EventEmitter(), {
            webContents: childContents,
            setAlwaysOnTop: vi.fn(),
            setVisibleOnAllWorkspaces: vi.fn(),
            setMenuBarVisibility: vi.fn(),
            setTitle: vi.fn(),
            setPosition: vi.fn((x: number, y: number) => {
              current = { ...current, x, y };
            }),
            setBounds: vi.fn(
              (next: {
                x: number;
                y: number;
                width: number;
                height: number;
              }) => {
                if (!options.ignoreResize) current = { ...next };
              },
            ),
            setMinimumSize: vi.fn(),
            setResizable: vi.fn(),
            getBounds: vi.fn(() => ({ ...current })),
            getContentBounds: vi.fn(() => ({ ...current })),
            isDestroyed: vi.fn(() => false),
            destroy: vi.fn(() => {
              child.isDestroyed.mockReturnValue(true);
              child.emit("closed");
            }),
          });
          return child;
        };

        const child = makeChild({
          x: 1000,
          y: 800,
          width: 360 + pad,
          height: 48 + pad,
        });
        content.emit("did-create-window", child, {
          frameName: "linger-voice-window-island-inset-1",
        });

        // Stale frame name returns applied: false without mutating bounds.
        expect(
          windows.setVoiceWindowBounds("linger-voice-window-island-stale", {
            expanded: true,
            width: 360 + pad,
            height: 480 + pad,
          }),
        ).toEqual({ applied: false });
        expect(child.setBounds).not.toHaveBeenCalled();

        // Expanding updates minimum size and bounds while keeping resizable untouched.
        expect(
          windows.setVoiceWindowBounds("linger-voice-window-island-inset-1", {
            expanded: true,
            width: 360 + pad,
            height: 480 + pad,
          }),
        ).toEqual({
          applied: true,
          bounds: { width: 360 + pad, height: 480 + pad },
        });
        expect(child.setMinimumSize).toHaveBeenLastCalledWith(
          360 + pad,
          200 + pad,
        );
        expect(child.setBounds).toHaveBeenCalledWith(
          expect.objectContaining({ width: 360 + pad, height: 480 + pad }),
        );
        expect(child.setResizable).not.toHaveBeenCalled();

        // Collapsing snaps back to 360x48 (+ shadow buffer) even if a wider
        // width is requested, and never toggles native resizability.
        expect(
          windows.setVoiceWindowBounds("linger-voice-window-island-inset-1", {
            expanded: false,
            width: 640,
            height: 48 + pad,
          }),
        ).toEqual({
          applied: true,
          bounds: { width: 360 + pad, height: 48 + pad },
        });
        expect(child.setMinimumSize).toHaveBeenLastCalledWith(
          360 + pad,
          48 + pad,
        );
        expect(child.setBounds).toHaveBeenLastCalledWith(
          expect.objectContaining({ width: 360 + pad, height: 48 + pad }),
        );
        expect(child.setResizable).not.toHaveBeenCalled();

        // Narrow workArea (375x150) clamps initial creation, setMinimumSize, and bounds together.
        const savedDisplays = [...state.screen.displays];
        state.screen.displays = [
          { workArea: { x: 0, y: 0, width: 375, height: 150 } },
        ];
        try {
          const narrowDecision = openHandler({
            url: "about:blank",
            frameName: "linger-voice-window-island-inset-narrow",
          });
          expect(narrowDecision.overrideBrowserWindowOptions).toMatchObject({
            width: 375,
            height: 80,
            minWidth: 375,
            minHeight: 80,
          });
          expect(
            windows.setVoiceWindowBounds("linger-voice-window-island-inset-1", {
              expanded: true,
              width: 392,
              height: 512,
            }),
          ).toEqual({
            applied: true,
            bounds: { width: 375, height: 150 },
          });
          expect(child.setMinimumSize).toHaveBeenLastCalledWith(375, 150);
          expect(child.setBounds).toHaveBeenLastCalledWith({
            x: 0,
            y: 0,
            width: 375,
            height: 150,
          });
        } finally {
          state.screen.displays = savedDisplays;
        }

        // Legacy Web window without `-inset` keeps inset=0 on subsequent bounds updates.
        const legacyChild = makeChild({
          x: 1000,
          y: 800,
          width: 360,
          height: 48,
        });
        content.emit("did-create-window", legacyChild, {
          frameName: "linger-voice-window-island-legacy",
        });
        expect(
          windows.setVoiceWindowBounds("linger-voice-window-island-legacy", {
            expanded: false,
            width: 360,
            height: 48,
          }),
        ).toEqual({ applied: true, bounds: { width: 360, height: 48 } });
        expect(legacyChild.setMinimumSize).toHaveBeenLastCalledWith(360, 48);

        // If the OS ignores setBounds, applied is false with actual measured bounds.
        const stuckChild = makeChild(
          { x: 1000, y: 800, width: 392, height: 80 },
          { ignoreResize: true },
        );
        content.emit("did-create-window", stuckChild, {
          frameName: "linger-voice-window-island-inset-stuck",
        });
        expect(
          windows.setVoiceWindowBounds(
            "linger-voice-window-island-inset-stuck",
            { expanded: true, width: 392, height: 512 },
          ),
        ).toEqual({ applied: false, bounds: { width: 392, height: 80 } });

        await host.stop("quit");
      } finally {
        Object.defineProperty(process, "platform", platform);
      }
    }
  });

  it("keeps Voice Mode islands on the framed path on Linux", async () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      state.windows.length = 0;
      state.views.length = 0;
      const { EventEmitter } = await import("node:events");
      const { host, manager: windows } = setup({
        serverUrl: "http://localhost:3000",
      });
      await host.start();
      const content = contentView().webContents;
      content.url = "http://localhost:3000/t/1/rooms/2/chat";

      const openHandler = content.setWindowOpenHandler.mock.calls.at(
        -1,
      )![0] as (details: { url: string; frameName: string }) => {
        action: string;
        overrideBrowserWindowOptions?: Record<string, unknown>;
      };
      const decision = openHandler({
        url: "about:blank",
        frameName: "linger-voice-window-island-1",
      });
      expect(decision.action).toBe("allow");
      expect(decision.overrideBrowserWindowOptions).not.toHaveProperty(
        "frame",
        false,
      );
      expect(decision.overrideBrowserWindowOptions).not.toHaveProperty(
        "transparent",
        true,
      );

      const childContents = Object.assign(new EventEmitter(), {
        opener: content.mainFrame,
        setWindowOpenHandler: vi.fn(),
        isDestroyed: vi.fn(() => false),
        close: vi.fn(),
      });
      const child = Object.assign(new EventEmitter(), {
        webContents: childContents,
        setAlwaysOnTop: vi.fn(),
        setVisibleOnAllWorkspaces: vi.fn(),
        setMenuBarVisibility: vi.fn(),
        setTitle: vi.fn(),
        setPosition: vi.fn(),
        setBounds: vi.fn(),
        setMinimumSize: vi.fn(),
        setResizable: vi.fn(),
        getBounds: vi.fn(() => ({ x: 1000, y: 800, width: 360, height: 96 })),
        isDestroyed: vi.fn(() => false),
        destroy: vi.fn(() => {
          child.isDestroyed.mockReturnValue(true);
          child.emit("closed");
        }),
      });
      content.emit("did-create-window", child, {
        frameName: "linger-voice-window-island-1",
      });
      windows.setVoiceWindowBounds("linger-voice-window-island-1", {
        expanded: true,
        width: 360,
        height: 480,
      });
      expect(child.setBounds).not.toHaveBeenCalled();
      expect(child.setResizable).not.toHaveBeenCalled();
      await host.stop("quit");
    } finally {
      Object.defineProperty(process, "platform", platform);
    }
  });

  it("requests quit instead of hiding when hideOnClose returns false (e.g. Linux without tray)", async () => {
    let hideOnClose = false;
    const requestQuit = vi.fn();
    const { host } = setup(
      { serverUrl: "http://localhost:3000" },
      {
        hideOnClose: () => hideOnClose,
        requestQuit,
      },
    );
    await host.start();
    const win = state.windows.at(-1)!;

    const noTrayClose = { preventDefault: vi.fn() };
    win.emit("close", noTrayClose);
    expect(noTrayClose.preventDefault).toHaveBeenCalledOnce();
    expect(requestQuit).toHaveBeenCalledTimes(1);
    expect(win.hide).not.toHaveBeenCalled();

    hideOnClose = true;
    const trayClose = { preventDefault: vi.fn() };
    win.emit("close", trayClose);
    expect(trayClose.preventDefault).toHaveBeenCalledOnce();
    expect(requestQuit).toHaveBeenCalledTimes(1);
    expect(win.hide).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("requests quit without hiding if the tray availability check rejects", async () => {
    const requestQuit = vi.fn();
    const { host } = setup(
      { serverUrl: "http://localhost:3000" },
      {
        hideOnClose: async () => {
          throw new Error("Probe failed");
        },
        requestQuit,
      },
    );
    await host.start();
    const win = state.windows.at(-1)!;
    win.emit("close", { preventDefault: vi.fn() });
    await vi.waitFor(() => expect(requestQuit).toHaveBeenCalledOnce());
    expect(win.hide).not.toHaveBeenCalled();
    await host.stop("quit");
  });

  it("handles async hideOnClose probes and ignores re-entrant closes while probing or confirming quit", async () => {
    let resolveProbe!: (value: boolean) => void;
    let resolveQuit!: () => void;
    const hideOnClose = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveProbe = resolve;
        }),
    );
    const requestQuit = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveQuit = resolve;
        }),
    );
    const { host } = setup(
      { serverUrl: "http://localhost:3000" },
      { hideOnClose, requestQuit },
    );
    await host.start();
    const win = state.windows.at(-1)!;

    const firstClose = { preventDefault: vi.fn() };
    const duplicateDuringProbe = { preventDefault: vi.fn() };
    win.emit("close", firstClose);
    win.emit("close", duplicateDuringProbe);
    expect(firstClose.preventDefault).toHaveBeenCalledOnce();
    expect(duplicateDuringProbe.preventDefault).toHaveBeenCalledOnce();
    expect(hideOnClose).toHaveBeenCalledTimes(1);

    resolveProbe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(requestQuit).toHaveBeenCalledTimes(1);

    // Re-entrant close while quit confirmation dialog is still open must be ignored.
    const duplicateDuringQuit = { preventDefault: vi.fn() };
    win.emit("close", duplicateDuringQuit);
    expect(duplicateDuringQuit.preventDefault).toHaveBeenCalledOnce();
    expect(hideOnClose).toHaveBeenCalledTimes(1);
    expect(requestQuit).toHaveBeenCalledTimes(1);

    // Once quit prompt cancels/finishes, a later close probes again and can hide.
    resolveQuit();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const laterClose = { preventDefault: vi.fn() };
    win.emit("close", laterClose);
    expect(hideOnClose).toHaveBeenCalledTimes(2);
    resolveProbe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(win.hide).toHaveBeenCalledTimes(1);
    await host.stop("quit");
  });

  it("hides the window, closes floating voice window, and blocks show() on prepareQuit while still hiding to tray on normal close", async () => {
    const { EventEmitter } = await import("node:events");
    const { host, manager } = setup({ serverUrl: "http://localhost:3000" });
    await host.start();
    const win = state.windows.at(-1)!;
    const content = state.views.at(-1)!.webContents;
    const childContents = Object.assign(new EventEmitter(), {
      opener: content.mainFrame,
      setWindowOpenHandler: vi.fn(),
      isDestroyed: vi.fn(() => false),
      close: vi.fn(),
    });
    const voiceChild = Object.assign(new EventEmitter(), {
      webContents: childContents,
      setAlwaysOnTop: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      setMenuBarVisibility: vi.fn(),
      setTitle: vi.fn(),
      setPosition: vi.fn(),
      setBounds: vi.fn(),
      setMinimumSize: vi.fn(),
      setResizable: vi.fn(),
      getBounds: vi.fn(() => ({ x: 100, y: 100, width: 360, height: 96 })),
      isDestroyed: vi.fn(() => false),
      destroy: vi.fn(() => {
        voiceChild.isDestroyed.mockReturnValue(true);
        voiceChild.emit("closed");
      }),
    });
    content.emit("did-create-window", voiceChild, {
      frameName: "linger-voice-window-island-quit",
    });

    const normalClose = { preventDefault: vi.fn() };
    win.emit("close", normalClose);
    expect(normalClose.preventDefault).toHaveBeenCalledOnce();
    expect(win.hide).toHaveBeenCalledTimes(1);

    win.hide.mockClear();
    win.show.mockClear();
    manager.prepareQuit();
    expect(win.hide).toHaveBeenCalledTimes(1);
    expect(voiceChild.destroy).toHaveBeenCalledOnce();

    // Dock activate / second-instance must not re-open the window mid-quit.
    manager.show();
    expect(win.show).not.toHaveBeenCalled();

    const quitClose = { preventDefault: vi.fn() };
    win.emit("close", quitClose);
    expect(quitClose.preventDefault).not.toHaveBeenCalled();
    await host.stop("quit");
  });

  it("ignores show before start without throwing or creating a window", () => {
    const { manager } = setup(
      { serverUrl: "http://127.0.0.1:3000" },
      { background: true },
    );

    expect(() => manager.show()).not.toThrow();
    expect(state.windows).toHaveLength(0);
  });
});

describe("clampWindowBounds", () => {
  const primary = { x: 0, y: 0, width: 1920, height: 1080 };
  const leftSecondary = { x: -1920, y: 0, width: 1920, height: 1080 };

  it("preserves bounds that are already visible on the primary display", () => {
    const bounds = { x: 120, y: 80, width: 1280, height: 820 };
    expect(clampWindowBounds(bounds, [primary], primary)).toEqual(bounds);
  });

  it("preserves deliberate positions on a negative-coordinate secondary display", () => {
    const bounds = { x: -1400, y: 100, width: 1280, height: 820 };
    expect(
      clampWindowBounds(bounds, [primary, leftSecondary], primary),
    ).toEqual(bounds);
  });

  it("moves a window completely off a disconnected monitor onto the primary display", () => {
    const bounds = { x: 2400, y: 120, width: 1280, height: 820 };
    expect(clampWindowBounds(bounds, [primary], primary)).toEqual({
      x: 640,
      y: 120,
      width: 1280,
      height: 820,
    });
  });

  it("pulls a window back when its titlebar is trapped above or below the screen", () => {
    // Above the top edge (y < area.y).
    expect(
      clampWindowBounds(
        { x: 200, y: -60, width: 1000, height: 700 },
        [primary],
        primary,
      ),
    ).toEqual({
      x: 200,
      y: 0,
      width: 1000,
      height: 700,
    });

    // Below the bottom edge (less than TITLEBAR_HEIGHT visible).
    expect(
      clampWindowBounds(
        { x: 200, y: 1060, width: 1000, height: 700 },
        [primary],
        primary,
      ),
    ).toEqual({
      x: 200,
      y: 380,
      width: 1000,
      height: 700,
    });
  });

  it("shrinks an oversized off-screen window to fit a smaller remaining display", () => {
    const laptop = { x: 0, y: 25, width: 1280, height: 775 };
    const bounds = { x: 2000, y: 100, width: 1920, height: 1080 };
    expect(clampWindowBounds(bounds, [laptop], laptop)).toEqual({
      x: 0,
      y: 25,
      width: 1280,
      height: 775,
    });
  });

  it("rounds fractional HiDPI workArea bounds to integer coordinates", () => {
    const hidpi = { x: 0.4, y: 24.6, width: 1279.6, height: 775.4 };
    const clamped = clampWindowBounds(
      { x: 2500, y: 900, width: 1400, height: 900 },
      [hidpi],
      hidpi,
    );
    expect(clamped).toEqual({
      x: 0,
      y: 25,
      width: 1280,
      height: 775,
    });
    expect(Number.isInteger(clamped.x)).toBe(true);
    expect(Number.isInteger(clamped.y)).toBe(true);
    expect(Number.isInteger(clamped.width)).toBe(true);
    expect(Number.isInteger(clamped.height)).toBe(true);
    expect(Object.is(clamped.x, -0)).toBe(false);
  });

  it("shrinks an oversized window at (0, 0) to fit a smaller display", () => {
    const smaller = { x: 0, y: 0, width: 1280, height: 680 };
    const bounds = { x: 0, y: 0, width: 1440, height: 900 };
    expect(clampWindowBounds(bounds, [smaller], smaller)).toEqual({
      x: 0,
      y: 0,
      width: 1280,
      height: 680,
    });
  });

  it("pulls left- and right-straddling windows cleanly inside the remaining display", () => {
    const remaining = { x: 0, y: 0, width: 1440, height: 900 };
    // Only 100px visible on left edge: traffic lights / nav would be off-screen.
    expect(
      clampWindowBounds(
        { x: -1180, y: 100, width: 1280, height: 700 },
        [remaining],
        remaining,
      ),
    ).toEqual({
      x: 0,
      y: 100,
      width: 1280,
      height: 700,
    });

    // Only 100px visible on right edge: Windows/Linux window controls would be off-screen.
    expect(
      clampWindowBounds(
        { x: 1340, y: 100, width: 1280, height: 700 },
        [remaining],
        remaining,
      ),
    ).toEqual({
      x: 160,
      y: 100,
      width: 1280,
      height: 700,
    });
  });

  it("ignores degenerate 0x0 and non-finite workAreas and falls back safely for non-finite bounds", () => {
    const bounds = { x: 120, y: 80, width: 1280, height: 820 };
    const degenerateAreas = [
      { x: 0, y: 0, width: 0, height: 0 },
      { x: Number.NaN, y: 0, width: 1920, height: 1080 },
      { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 1080 },
    ];
    // All workAreas degenerate -> return bounds unchanged (never squash to 1x1).
    expect(
      clampWindowBounds(bounds, degenerateAreas, degenerateAreas[0]),
    ).toEqual(bounds);

    // Valid primary mixed with degenerate entries -> ignores degenerate ones.
    expect(
      clampWindowBounds(
        { x: 3000, y: 100, width: 1280, height: 820 },
        [...degenerateAreas, primary],
        degenerateAreas[0],
      ),
    ).toEqual({
      x: 640,
      y: 100,
      width: 1280,
      height: 820,
    });

    // Non-finite bounds -> synthesized safe integer defaults clamped into target.
    const small = { x: 10, y: 20, width: 1000, height: 700 };
    const recovered = clampWindowBounds(
      { x: Number.NaN, y: Number.POSITIVE_INFINITY, width: 0, height: -5 },
      [small],
      small,
    );
    expect(recovered).toEqual({
      x: 10,
      y: 20,
      width: 1000,
      height: 700,
    });
    expect(Number.isInteger(recovered.x)).toBe(true);
    expect(Number.isInteger(recovered.y)).toBe(true);
    expect(Number.isInteger(recovered.width)).toBe(true);
    expect(Number.isInteger(recovered.height)).toBe(true);
  });

  it("preserves a normal window deliberately pushed 200px past the right edge on a single screen", () => {
    const bounds = { x: 840, y: 100, width: 1280, height: 820 };
    expect(clampWindowBounds(bounds, [primary], primary)).toEqual(bounds);
  });

  it("preserves normal and wide windows deliberately spanning two side-by-side displays", () => {
    const rightSecondary = { x: 1920, y: 0, width: 1920, height: 1080 };
    const spanning = { x: 1000, y: 100, width: 1280, height: 800 };
    expect(
      clampWindowBounds(spanning, [primary, rightSecondary], primary),
    ).toEqual(spanning);

    const wide = { x: 800, y: 80, width: 2200, height: 900 };
    expect(clampWindowBounds(wide, [primary, rightSecondary], primary)).toEqual(
      wide,
    );
  });

  it("returns bounds unchanged when the display list is empty", () => {
    const bounds = { x: 2400, y: 120, width: 1280, height: 820 };
    expect(clampWindowBounds(bounds, [])).toEqual(bounds);
  });
});

describe("WindowManagerModule macOS microphone permissions", () => {
  beforeEach(() => {
    state.windows.length = 0;
    state.views.length = 0;
    state.netFetch.mockReset();
    state.screen.reset();
    vi.mocked(session.defaultSession.setPermissionRequestHandler).mockClear();
    vi.mocked(session.defaultSession.setPermissionCheckHandler).mockClear();
  });

  function handlers() {
    const request = vi
      .mocked(session.defaultSession.setPermissionRequestHandler)
      .mock.calls.at(-1)?.[0] as (
      contents: unknown,
      permission: string,
      done: (granted: boolean) => void,
      details: { requestingUrl: string; mediaTypes?: string[] },
    ) => void;
    const check = vi
      .mocked(session.defaultSession.setPermissionCheckHandler)
      .mock.calls.at(-1)?.[0] as (
      contents: unknown,
      permission: string,
      origin: string,
      details: { mediaType?: string },
    ) => boolean;
    return { request, check };
  }

  it("allows audio when macOS microphone access is granted and denies when denied or restricted", async () => {
    let status = "granted";
    const ask = vi.fn(async () => true);
    const { host, logs } = setup(
      { serverUrl: "http://127.0.0.1:3000" },
      { microphoneAccess: { getStatus: () => status, ask } },
    );
    await host.start();
    const { request, check } = handlers();

    expect(
      check(null, "media", "http://127.0.0.1:3000", { mediaType: "audio" }),
    ).toBe(true);
    const grantedDone = vi.fn();
    request(null, "media", grantedDone, {
      requestingUrl: "http://127.0.0.1:3000/rooms/1",
      mediaTypes: ["audio"],
    });
    await flush();
    expect(grantedDone).toHaveBeenCalledWith(true);
    expect(ask).not.toHaveBeenCalled();

    for (const blocked of ["denied", "restricted"]) {
      status = blocked;
      expect(
        check(null, "media", "http://127.0.0.1:3000", { mediaType: "audio" }),
      ).toBe(false);
      const done = vi.fn();
      request(null, "media", done, {
        requestingUrl: "http://127.0.0.1:3000/rooms/1",
        mediaTypes: ["audio"],
      });
      await flush();
      expect(done).toHaveBeenCalledWith(false);
    }
    expect(ask).not.toHaveBeenCalled();
    expect(
      logs.filter((l) => l.event === "window.microphone_permission_denied"),
    ).toHaveLength(2);
    await host.stop("quit");
  });

  it("prompts macOS once for concurrent audio requests when status is not-determined", async () => {
    let resolvePrompt!: (granted: boolean) => void;
    const ask = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePrompt = resolve;
        }),
    );
    const { host } = setup(
      { serverUrl: "http://127.0.0.1:3000" },
      { microphoneAccess: { getStatus: () => "not-determined", ask } },
    );
    await host.start();
    const { request, check } = handlers();

    expect(
      check(null, "media", "http://127.0.0.1:3000", { mediaType: "audio" }),
    ).toBe(false);

    const first = vi.fn();
    const second = vi.fn();
    request(null, "media", first, {
      requestingUrl: "http://127.0.0.1:3000/rooms/1",
      mediaTypes: ["audio"],
    });
    request(null, "media", second, {
      requestingUrl: "http://127.0.0.1:3000/rooms/1",
      mediaTypes: ["audio"],
    });
    await flush();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();

    resolvePrompt(true);
    await flush();
    expect(first).toHaveBeenCalledWith(true);
    expect(second).toHaveBeenCalledWith(true);
    await host.stop("quit");
  });

  it("denies audio when askForMediaAccess rejects and keeps non-audio and untrusted checks untouched", async () => {
    const ask = vi.fn(async () => {
      throw new Error("prompt failed");
    });
    const getStatus = vi.fn(() => "not-determined");
    const { host } = setup(
      { serverUrl: "http://127.0.0.1:3000" },
      { microphoneAccess: { getStatus, ask } },
    );
    await host.start();
    const { request, check } = handlers();

    // Untrusted origin and video never touch systemPreferences.
    const evilDone = vi.fn();
    request(null, "media", evilDone, {
      requestingUrl: "https://evil.example.com/",
      mediaTypes: ["audio"],
    });
    const videoDone = vi.fn();
    request(null, "media", videoDone, {
      requestingUrl: "http://127.0.0.1:3000/",
      mediaTypes: ["audio", "video"],
    });
    expect(evilDone).toHaveBeenCalledWith(false);
    expect(videoDone).toHaveBeenCalledWith(false);
    expect(getStatus).not.toHaveBeenCalled();

    // Notifications stay unaffected by microphone status.
    expect(check(null, "notifications", "http://127.0.0.1:3000", {})).toBe(
      true,
    );

    const failedDone = vi.fn();
    request(null, "media", failedDone, {
      requestingUrl: "http://127.0.0.1:3000/",
      mediaTypes: ["audio"],
    });
    await flush();
    expect(failedDone).toHaveBeenCalledWith(false);
    await host.stop("quit");
  });

  it("allows fullscreen permission for the trusted server origin and hides titlebar/traffic lights during HTML fullscreen", async () => {
    const platformDesc = Object.getOwnPropertyDescriptor(process, "platform")!;
    // 1. Linux/Windows: custom titlebar collapses on enter-html-full-screen and restores on leave.
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      const { host } = setup({ serverUrl: "http://127.0.0.1:3000" });
      await host.start();
      const { request, check } = handlers();

      const allowedDone = vi.fn();
      request(null, "fullscreen", allowedDone, {
        requestingUrl: "http://127.0.0.1:3000/rooms/1",
      });
      expect(allowedDone).toHaveBeenCalledWith(true);
      expect(check(null, "fullscreen", "http://127.0.0.1:3000", {})).toBe(true);

      const deniedDone = vi.fn();
      request(null, "fullscreen", deniedDone, {
        requestingUrl: "https://untrusted.example.com/",
      });
      expect(deniedDone).toHaveBeenCalledWith(false);
      expect(
        check(null, "fullscreen", "https://untrusted.example.com", {}),
      ).toBe(false);

      const titlebar = state.views[0]!;
      const content = state.views[1]!;
      titlebar.setBounds.mockClear();
      titlebar.setVisible.mockClear();
      content.setBounds.mockClear();

      content.webContents.emit("enter-html-full-screen");
      expect(titlebar.setVisible).toHaveBeenLastCalledWith(false);
      expect(titlebar.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 0,
        height: 0,
      });
      expect(content.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 1280,
        height: 820,
      });

      content.webContents.emit("leave-html-full-screen");
      expect(titlebar.setVisible).toHaveBeenLastCalledWith(true);
      expect(titlebar.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 0,
        width: 1280,
        height: 40,
      });
      expect(content.setBounds).toHaveBeenLastCalledWith({
        x: 0,
        y: 40,
        width: 1280,
        height: 780,
      });

      await host.stop("quit");
    } finally {
      Object.defineProperty(process, "platform", platformDesc);
    }

    // 2. macOS: traffic lights hide during HTML fullscreen and restore on leave or navigation.
    Object.defineProperty(process, "platform", { value: "darwin" });
    try {
      const { host } = setup({ serverUrl: "http://127.0.0.1:3000" });
      await host.start();
      const win = state.windows.at(-1)!;
      const content = contentView();

      content.webContents.emit("enter-html-full-screen");
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(false);

      content.webContents.emit("leave-html-full-screen");
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(true);

      // Recovery on navigation if leave-html-full-screen is skipped.
      content.webContents.emit("enter-html-full-screen");
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(false);
      content.webContents.emit("did-navigate");
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(true);

      // Exiting OS fullscreen via shortcut/menu while HTML fullscreen is active
      // must also exit DOM fullscreen and restore window chrome.
      content.webContents.executeJavaScript.mockClear();
      content.webContents.emit("enter-html-full-screen");
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(false);
      win.emit("leave-full-screen");
      expect(content.webContents.executeJavaScript).toHaveBeenCalledOnce();
      expect(content.webContents.executeJavaScript.mock.calls[0]![0]).toContain(
        "document.exitFullscreen()",
      );
      expect(win.setWindowButtonVisibility).toHaveBeenLastCalledWith(true);

      // Leaving OS fullscreen when HTML fullscreen is not active must not run JS.
      content.webContents.executeJavaScript.mockClear();
      win.emit("leave-full-screen");
      expect(content.webContents.executeJavaScript).not.toHaveBeenCalled();

      await host.stop("quit");
    } finally {
      Object.defineProperty(process, "platform", platformDesc);
    }
  });

  it("shows localized native image context menu on right-click and invokes Copy Image / Save Image As", async () => {
    const { host, language } = setup({ serverUrl: "http://127.0.0.1:3000" });
    await host.start();
    language.choose("zh-CN");
    state.buildFromTemplate.mockClear();
    state.menuPopup.mockClear();

    const content = contentView().webContents;
    content.emit(
      "context-menu",
      {},
      {
        altText: "preview.png",
        editFlags: {
          canUndo: false,
          canRedo: false,
          canCut: false,
          canCopy: false,
          canPaste: false,
          canDelete: false,
          canSelectAll: false,
          canEditRichly: false,
        },
        hasImageContents: true,
        isEditable: false,
        linkURL: "",
        mediaType: "image",
        selectionText: "",
        srcURL: "blob:http://127.0.0.1:3000/img-1",
        suggestedFilename: "",
        x: 42,
        y: 84,
      },
    );

    expect(state.buildFromTemplate).toHaveBeenCalledOnce();
    expect(state.menuPopup).toHaveBeenCalledOnce();
    const template = state.buildFromTemplate.mock.calls[0]![0] as Array<{
      label?: string;
      click?: () => void;
    }>;
    expect(template.map((item) => item.label)).toEqual([
      zhCN.contextMenu.copyImage,
      zhCN.contextMenu.saveImageAs,
    ]);
    template[0]!.click?.();
    expect(content.copyImageAt).toHaveBeenCalledExactlyOnceWith(42, 84);
    template[1]!.click?.();
    expect(content.downloadURL).toHaveBeenCalledExactlyOnceWith(
      "blob:http://127.0.0.1:3000/img-1",
    );

    await host.stop("quit");
  });
});
