export interface ChromeTab {
  readonly id?: number;
  readonly windowId?: number;
  readonly url?: string;
  readonly pendingUrl?: string;
  readonly title?: string;
  readonly active?: boolean;
  readonly groupId?: number;
  readonly openerTabId?: number;
}

export interface ChromeTabChangeInfo {
  readonly url?: string;
  readonly groupId?: number;
  readonly status?: string;
}

export interface ChromeTabRemoveInfo {
  readonly windowId: number;
  readonly isWindowClosing: boolean;
}

export interface ChromeTabActiveInfo {
  readonly tabId: number;
  readonly windowId: number;
}

export type ChromeTabGroupColor =
  | "grey"
  | "blue"
  | "red"
  | "yellow"
  | "green"
  | "pink"
  | "purple"
  | "cyan"
  | "orange";

export interface ChromeTabGroup {
  readonly id: number;
  readonly title?: string;
  readonly color: ChromeTabGroupColor;
  readonly windowId: number;
}

export interface ChromeDebuggee {
  readonly tabId?: number;
  readonly targetId?: string;
  readonly extensionId?: string;
  readonly sessionId?: string;
}

export interface ChromeDebuggerTargetInfo {
  readonly id: string;
  readonly tabId?: number;
  readonly attached: boolean;
}

export interface ChromeEvent<TArgs extends unknown[]> {
  addListener(callback: (...args: TArgs) => void): void;
  removeListener(callback: (...args: TArgs) => void): void;
}

export interface ChromePort {
  readonly name: string;
  postMessage(message: unknown): void;
  disconnect(): void;
  readonly onMessage: ChromeEvent<[unknown]>;
  readonly onDisconnect: ChromeEvent<[ChromePort]>;
}

export interface ChromeMessageSender {
  readonly id?: string;
  readonly tab?: ChromeTab;
  readonly url?: string;
}

export interface ChromeStorageArea {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface ChromeAlarm {
  readonly name: string;
}

export interface ChromeWindow {
  readonly id?: number;
  readonly type?: string;
  readonly focused?: boolean;
  readonly state?: string;
  readonly tabs?: readonly ChromeTab[];
}

export interface ChromeRuntimeLastError {
  readonly message?: string;
}

export interface ChromeApi {
  readonly runtime: {
    readonly id: string;
    readonly lastError?: ChromeRuntimeLastError;
    getURL(path: string): string;
    getManifest(): { readonly version: string; readonly name: string };
    getPlatformInfo(): Promise<{ readonly os: string }>;
    sendMessage(message: unknown): Promise<unknown>;
    sendNativeMessage(
      application: string,
      message: unknown,
      callback: (response: unknown) => void,
    ): void;
    connectNative(application: string): ChromePort;
    readonly onInstalled: ChromeEvent<[{ readonly reason: string }]>;
    readonly onStartup: ChromeEvent<[]>;
    readonly onMessage: ChromeEvent<
      [unknown, ChromeMessageSender, (response?: unknown) => void]
    >;
  };
  readonly extension: {
    isAllowedFileSchemeAccess(): Promise<boolean>;
  };
  readonly action: {
    setIcon(details: {
      tabId?: number;
      path: Record<string, string>;
    }): Promise<void>;
    setBadgeText(details: { tabId?: number; text: string }): Promise<void>;
    setBadgeBackgroundColor(details: {
      tabId?: number;
      color: string;
    }): Promise<void>;
    setTitle(details: { tabId?: number; title: string }): Promise<void>;
    readonly onClicked: ChromeEvent<[ChromeTab]>;
  };
  readonly tabs: {
    create(properties: {
      url?: string;
      active?: boolean;
      windowId?: number;
    }): Promise<ChromeTab>;
    get(tabId: number): Promise<ChromeTab>;
    query(queryInfo: {
      url?: string;
      active?: boolean;
      currentWindow?: boolean;
      windowId?: number;
    }): Promise<ChromeTab[]>;
    update(
      tabId: number,
      properties: { url?: string; active?: boolean },
    ): Promise<ChromeTab>;
    remove(tabIds: number | number[]): Promise<void>;
    group(options: {
      groupId?: number;
      tabIds: number | number[];
    }): Promise<number>;
    ungroup(tabIds: number | number[]): Promise<void>;
    readonly onCreated: ChromeEvent<[ChromeTab]>;
    readonly onRemoved: ChromeEvent<[number, ChromeTabRemoveInfo]>;
    readonly onUpdated: ChromeEvent<[number, ChromeTabChangeInfo, ChromeTab]>;
    readonly onActivated?: ChromeEvent<[ChromeTabActiveInfo]>;
  };
  readonly tabGroups: {
    query(queryInfo: { windowId?: number }): Promise<ChromeTabGroup[]>;
    update(
      groupId: number,
      properties: { color?: ChromeTabGroupColor; title?: string },
    ): Promise<ChromeTabGroup>;
    readonly onRemoved: ChromeEvent<[ChromeTabGroup]>;
  };
  readonly windows: {
    get(windowId: number): Promise<ChromeWindow>;
    getCurrent(): Promise<ChromeWindow>;
    getLastFocused(): Promise<ChromeWindow>;
    getAll(): Promise<ChromeWindow[]>;
    create?(createData: {
      url?: string;
      focused?: boolean;
      type?: string;
    }): Promise<ChromeWindow>;
    update(
      windowId: number,
      properties: { focused?: boolean; state?: string },
    ): Promise<ChromeWindow>;
    readonly onFocusChanged?: ChromeEvent<[number]>;
  };
  readonly debugger: {
    attach(target: ChromeDebuggee, requiredVersion: string): Promise<void>;
    detach(target: ChromeDebuggee): Promise<void>;
    sendCommand(
      target: ChromeDebuggee,
      method: string,
      params?: Record<string, unknown>,
    ): Promise<unknown>;
    getTargets(): Promise<ChromeDebuggerTargetInfo[]>;
    readonly onEvent: ChromeEvent<[ChromeDebuggee, string, unknown]>;
    readonly onDetach: ChromeEvent<[ChromeDebuggee, string]>;
  };
  readonly storage: {
    readonly local: ChromeStorageArea;
    readonly session: ChromeStorageArea;
  };
  readonly alarms: {
    create(name: string, alarmInfo: { periodInMinutes: number }): Promise<void>;
    clear(name: string): Promise<boolean>;
    readonly onAlarm: ChromeEvent<[ChromeAlarm]>;
  };
}

declare global {
  const chrome: ChromeApi;
}
