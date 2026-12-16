import {
  assertAllowedCdpMethod,
  assertAllowedNavigationUrl,
} from "./cdp-policy.js";
import type { RelayChannel } from "./channel.js";
import type { ChromeApi, ChromeDebuggee, ChromeTab } from "./chrome-types.js";
import type { OwnedTab, OwnedTabSession } from "./owned-tab.js";
import type { TabGroupOptions } from "./tab-group-manager.js";
import type { TabRegistry } from "./tab-registry.js";

export interface ClientSessionOptions {
  readonly grantId: string;
  readonly clientName: string;
  readonly background: boolean;
  readonly tabGroup?: TabGroupOptions;
}

/**
 * Bridges one Playwright MCP relay channel to the set of Chrome tabs owned by
 * that Agent session.
 */
export class ClientSession implements OwnedTabSession {
  readonly options: ClientSessionOptions;
  readonly #api: ChromeApi;
  readonly #channel: RelayChannel;
  readonly #registry: TabRegistry;
  onClose?: () => void;

  constructor(
    api: ChromeApi,
    channel: RelayChannel,
    registry: TabRegistry,
    options: ClientSessionOptions,
  ) {
    this.#api = api;
    this.#channel = channel;
    this.#registry = registry;
    this.options = options;
    this.#channel.onCommand = (method, params) =>
      this.#handleCommand(method, params);
    this.#channel.onClose = () => this.onClose?.();
  }

  get closed(): boolean {
    return this.#channel.closed;
  }

  close(reason?: string): void {
    this.#channel.close(reason);
  }

  didInitialize(): void {
    this.#channel.sendEvent("extension.initialized", []);
  }

  tabClaimed(tab: ChromeTab): void {
    this.#channel.sendEvent("chrome.tabs.onCreated", [tab]);
  }

  tabReleased(tabId: number): void {
    this.debuggerDetached(tabId, "target_closed");
  }

  tabClosed(tabId: number, removeInfo: unknown): void {
    this.#channel.sendEvent("chrome.tabs.onRemoved", [tabId, removeInfo]);
  }

  debuggerDetached(tabId: number, reason: string): void {
    this.#channel.sendEvent("chrome.debugger.onDetach", [{ tabId }, reason]);
  }

  cdpEvent(source: ChromeDebuggee, method: string, params: unknown): void {
    this.#channel.sendEvent("chrome.debugger.onEvent", [
      source,
      method,
      params,
    ]);
  }

  userRequestedStop(): void {
    this.close("Stopped by user");
  }

  async #handleCommand(method: string, params: unknown[]): Promise<unknown> {
    switch (method) {
      case "chrome.debugger.attach": {
        const [target, requiredVersion] = params as [ChromeDebuggee, string];
        return await this.#ownedTab(target).attach(requiredVersion);
      }
      case "chrome.debugger.detach": {
        const [target] = params as [ChromeDebuggee];
        return await this.#ownedTab(target).detach();
      }
      case "chrome.debugger.sendCommand": {
        const [target, cdpMethod, cdpParams] = params as [
          ChromeDebuggee,
          string,
          Record<string, unknown> | undefined,
        ];
        assertAllowedCdpMethod(cdpMethod, cdpParams);
        return await this.#ownedTab(target).sendCommand(
          target.sessionId,
          cdpMethod,
          cdpParams,
        );
      }
      case "chrome.tabs.create": {
        const [input] = params as [{ url?: string; active?: boolean }?];
        assertAllowedNavigationUrl(input?.url);
        const createProps = {
          url: input?.url ?? "about:blank",
          active: this.options.background ? false : input?.active,
        };
        const existingWindowId = this.#preferredWindowId();
        let tab: ChromeTab;
        if (existingWindowId !== undefined) {
          tab = await this.#api.tabs
            .create({ ...createProps, windowId: existingWindowId })
            .catch(() => this.#api.tabs.create(createProps));
        } else {
          tab = await this.#api.tabs.create(createProps);
        }
        if (this.#channel.closed) {
          if (tab.id !== undefined) {
            await this.#api.tabs.remove(tab.id).catch(() => {});
          }
          throw new Error("Session closed while creating tab");
        }
        this.#registry.claim(tab, this, {
          announce: false,
          createdByExtension: true,
          grantId: this.options.grantId,
        });
        return tab;
      }
      case "chrome.tabs.remove": {
        const raw = params[0] as number | number[];
        const tabIds = Array.isArray(raw) ? raw : [raw];
        for (const tabId of tabIds) {
          this.#ownedTab({ tabId });
        }
        return await this.#api.tabs.remove(tabIds);
      }
      default:
        throw new Error(`Unknown method: ${method}`);
    }
  }

  #preferredWindowId(): number | undefined {
    for (const tabId of this.#registry.tabIdsOf(this)) {
      const windowId = this.#registry.ownedTab(tabId)?.windowId;
      if (windowId !== undefined) return windowId;
    }
    return undefined;
  }

  #ownedTab(target: ChromeDebuggee | undefined): OwnedTab {
    const tab =
      target?.tabId !== undefined &&
      target.targetId === undefined &&
      target.extensionId === undefined
        ? this.#registry.ownedTab(target.tabId)
        : undefined;
    if (tab?.session !== this) {
      const label =
        target?.tabId !== undefined ? String(target.tabId) : "unknown";
      throw new Error(`Tab ${label} is not owned by this client`);
    }
    return tab;
  }
}
