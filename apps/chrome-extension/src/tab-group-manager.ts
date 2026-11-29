import type { ChromeListeners } from "./chrome-listeners.js";
import type {
  ChromeApi,
  ChromeTab,
  ChromeTabGroupColor,
} from "./chrome-types.js";
import { isDebuggableTab, type OwnedTabSession } from "./owned-tab.js";
import type { TabRegistry } from "./tab-registry.js";

const VALID_GROUP_COLORS: readonly ChromeTabGroupColor[] = [
  "purple",
  "cyan",
  "orange",
  "blue",
  "green",
  "pink",
  "yellow",
  "red",
];
const DEFAULT_GROUP_COLOR: ChromeTabGroupColor = "purple";
const DEFAULT_GROUP_TITLE = "Linger";
const ORPHAN_COLOR: ChromeTabGroupColor = "grey";
const STORAGE_KEY = "lingerClientGroupIds";

export interface TabGroupOptions {
  readonly title?: string;
  readonly color?: ChromeTabGroupColor;
}

interface SessionGroupConfig {
  readonly title: string;
  readonly color: ChromeTabGroupColor;
  readonly groupIds: Set<number>;
}

/**
 * Organizes active Agent-controlled tabs into one clean purple `Linger` Chrome
 * Tab Group per window while preserving strict per-session tab isolation inside
 * TabRegistry. When no active sessions remain in a group, it dims to grey.
 */
export class TabGroupManager {
  readonly ready: Promise<void>;
  readonly #api: ChromeApi;
  readonly #registry: TabRegistry;
  readonly #sessions = new Map<OwnedTabSession, SessionGroupConfig>();
  readonly #windowGroups = new Map<number, number>();
  readonly #knownGroupIds = new Set<number>();

  constructor(
    api: ChromeApi,
    registry: TabRegistry,
    listeners: ChromeListeners,
  ) {
    this.#api = api;
    this.#registry = registry;
    this.ready = this.#orphanGroupsOfPreviousServiceWorker();
    this.#registry.onTabClaimed = (tab, session) => {
      void this.#moveIntoGroup(tab, session);
    };
    listeners.add(api.tabs.onUpdated, (_tabId, changeInfo, tab) => {
      if (changeInfo.groupId !== undefined) {
        void this.#onTabChangedGroup(tab);
      }
    });
    listeners.add(api.tabGroups.onRemoved, (removed) => {
      this.#forgetGroup(removed.id);
      void this.#recordClientGroups();
    });
  }

  register(session: OwnedTabSession, options?: TabGroupOptions): void {
    const requested = options?.color;
    const color =
      requested && VALID_GROUP_COLORS.includes(requested)
        ? requested
        : DEFAULT_GROUP_COLOR;
    const title = options?.title?.trim() || DEFAULT_GROUP_TITLE;
    this.#sessions.set(session, { title, color, groupIds: new Set() });
  }

  async orphan(
    session: OwnedTabSession,
    releasedTabIds: readonly number[] = [],
  ): Promise<void> {
    const config = this.#sessions.get(session);
    this.#sessions.delete(session);
    if (!config) return;

    for (const groupId of config.groupIds) {
      if (this.#hasActiveSessionInGroup(groupId)) {
        // Another Agent session is still active in this shared Linger group;
        // move only the stopped session's tabs out so the purple group only
        // highlights actively controlled tabs.
        if (releasedTabIds.length > 0) {
          await changeGroups(() =>
            this.#api.tabs.ungroup([...releasedTabIds]),
          ).catch(() => {});
        }
        continue;
      }
      this.#forgetGroup(groupId);
      await markOrphan(this.#api, groupId, config.title);
    }
    await this.#recordClientGroups();
  }

  async ungroup(tabId: number): Promise<void> {
    await changeGroups(() => this.#api.tabs.ungroup(tabId)).catch(() => {});
  }

  async #moveIntoGroup(
    tab: ChromeTab,
    session: OwnedTabSession,
  ): Promise<void> {
    const config = this.#sessions.get(session);
    const tabId = tab.id;
    if (!config || tabId === undefined) return;
    const windowId = tab.windowId ?? 0;

    let assignedGroupId: number | undefined;
    await changeGroups(async () => {
      const existingGroupId = this.#windowGroups.get(windowId);
      if (existingGroupId !== undefined && tab.groupId === existingGroupId) {
        assignedGroupId = existingGroupId;
        return;
      }
      if (existingGroupId !== undefined) {
        try {
          assignedGroupId = await this.#api.tabs.group({
            groupId: existingGroupId,
            tabIds: [tabId],
          });
          return;
        } catch (groupError) {
          // Verify whether the group actually disappeared before forgetting it
          // so a transient tab-drag failure retries instead of creating a duplicate.
          const currentGroups = await this.#api.tabGroups
            .query({ windowId })
            .catch(() => []);
          const stillExists = currentGroups.some(
            (group) => group.id === existingGroupId,
          );
          if (stillExists) {
            throw groupError;
          }
          this.#forgetGroup(existingGroupId);
        }
      }
      const created = await this.#api.tabs.group({ tabIds: [tabId] });
      assignedGroupId = created;
      this.#windowGroups.set(windowId, created);
      this.#knownGroupIds.add(created);
      await this.#api.tabGroups.update(created, {
        color: config.color,
        title: config.title,
      });
    }).catch(() => {});

    if (assignedGroupId !== undefined) {
      config.groupIds.add(assignedGroupId);
      await this.#recordClientGroups();
    }
  }

  async #onTabChangedGroup(tab: ChromeTab): Promise<void> {
    const tabId = tab.id;
    if (tabId === undefined) return;
    await pendingGroupChanges;
    // Re-read the live tab after queued group mutations settle so we never
    // act on a stale pre-await groupId or URL snapshot.
    const latest = await this.#api.tabs.get(tabId).catch(() => undefined);
    if (!latest) return;
    const groupId = latest.groupId;
    const inLingerGroup =
      groupId !== undefined && this.#knownGroupIds.has(groupId);
    const owner = this.#registry.ownerOf(tabId);
    if (inLingerGroup) {
      if (owner) return;
      if (this.#registry.isReserved(tabId) || !isDebuggableTab(latest)) {
        await this.ungroup(tabId);
        return;
      }
      const sole = this.#soleSessionInGroup(groupId);
      if (sole && !sole.closed) {
        // User dragged an existing tab into the Linger group; mark it as
        // user-created so revoking access detaches/ungroups without closing it.
        await this.#registry.transfer(latest, sole, {
          announce: true,
          createdByExtension: false,
        });
      }
    } else if (owner && this.#sessions.has(owner)) {
      await this.#registry.release(tabId);
    }
  }

  #hasActiveSessionInGroup(groupId: number): boolean {
    for (const config of this.#sessions.values()) {
      if (config.groupIds.has(groupId)) return true;
    }
    return false;
  }

  #soleSessionInGroup(groupId: number): OwnedTabSession | undefined {
    let found: OwnedTabSession | undefined;
    for (const [session, config] of this.#sessions) {
      if (!config.groupIds.has(groupId)) continue;
      if (found) return undefined;
      found = session;
    }
    return found;
  }

  #forgetGroup(groupId: number): void {
    this.#knownGroupIds.delete(groupId);
    for (const [winId, id] of this.#windowGroups) {
      if (id === groupId) this.#windowGroups.delete(winId);
    }
    for (const config of this.#sessions.values()) {
      config.groupIds.delete(groupId);
    }
  }

  async #recordClientGroups(): Promise<void> {
    const groupIds = [...this.#knownGroupIds];
    await this.#api.storage.session
      .set({ [STORAGE_KEY]: groupIds })
      .catch(() => {});
  }

  async #orphanGroupsOfPreviousServiceWorker(): Promise<void> {
    const stored: Record<string, unknown> = await this.#api.storage.session
      .get(STORAGE_KEY)
      .catch(() => ({}));
    const rawGroupIds = stored[STORAGE_KEY];
    const groupIds = Array.isArray(rawGroupIds)
      ? rawGroupIds.filter((id): id is number => typeof id === "number")
      : [];
    await Promise.all(
      groupIds.map((id) => markOrphan(this.#api, id, DEFAULT_GROUP_TITLE)),
    );
    await this.#api.storage.session.remove(STORAGE_KEY).catch(() => {});
  }
}

async function markOrphan(
  api: ChromeApi,
  groupId: number,
  title: string,
): Promise<void> {
  await changeGroups(() =>
    api.tabGroups.update(groupId, { color: ORPHAN_COLOR, title }),
  ).catch(() => {});
}

let pendingGroupChanges: Promise<unknown> = Promise.resolve();

function changeGroups<T>(change: () => Promise<T>): Promise<T> {
  const result = pendingGroupChanges.then(() => retryBounded(change));
  pendingGroupChanges = result.catch(() => {});
  return result;
}

async function retryBounded<T>(action: () => Promise<T>): Promise<T> {
  for (const delay of [100, 200, 400]) {
    try {
      return await action();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  return await action();
}
