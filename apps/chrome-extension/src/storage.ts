import type { ChromeApi } from "./chrome-types.js";

const INSTALLATION_ID_KEY = "lingerInstallationId";
const GRANTS_KEY = "lingerGrants";
const PENDING_REVOCATIONS_KEY = "lingerPendingRevocations";

export interface StoredGrant {
  readonly grantId: string;
  readonly computerId: string;
  readonly computerName: string;
  readonly approvedAt: string;
}

export interface PendingRevocation {
  readonly grantId: string;
  readonly computerId?: string;
}

function parsePendingRevocation(value: unknown): PendingRevocation | undefined {
  if (typeof value === "string" && value.length > 0) {
    return { grantId: value };
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    if (typeof record["grantId"] === "string" && record["grantId"].length > 0) {
      const computerId =
        typeof record["computerId"] === "string" &&
        record["computerId"].length > 0
          ? record["computerId"]
          : undefined;
      return computerId
        ? { grantId: record["grantId"], computerId }
        : { grantId: record["grantId"] };
    }
  }
  return undefined;
}

function generateInstallationId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function isStoredGrant(value: unknown): value is StoredGrant {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record["grantId"] === "string" &&
    record["grantId"].length > 0 &&
    typeof record["computerId"] === "string" &&
    typeof record["computerName"] === "string" &&
    typeof record["approvedAt"] === "string"
  );
}

/**
 * Persists this Chrome profile's stable installation ID, its non-secret grant
 * references, and offline revocation tombstones. All read-modify-write paths
 * are serialized so concurrent service-worker wakes never drop updates.
 */
export class ExtensionStore {
  readonly #api: ChromeApi;
  #installIdPromise: Promise<string> | undefined;
  #writeQueue: Promise<void> = Promise.resolve();

  constructor(api: ChromeApi) {
    this.#api = api;
  }

  async getOrCreateInstallationId(): Promise<string> {
    if (!this.#installIdPromise) {
      this.#installIdPromise = (async () => {
        const data = await this.#api.storage.local.get(INSTALLATION_ID_KEY);
        const existing = data[INSTALLATION_ID_KEY];
        if (typeof existing === "string" && existing.length >= 16) {
          return existing;
        }
        const created = generateInstallationId();
        await this.#api.storage.local.set({ [INSTALLATION_ID_KEY]: created });
        return created;
      })().catch((error) => {
        this.#installIdPromise = undefined;
        throw error;
      });
    }
    return await this.#installIdPromise;
  }

  async listGrants(): Promise<StoredGrant[]> {
    const data = await this.#api.storage.local.get(GRANTS_KEY);
    const raw = data[GRANTS_KEY];
    if (!Array.isArray(raw)) return [];
    return raw.filter(isStoredGrant);
  }

  async getGrant(grantId: string): Promise<StoredGrant | undefined> {
    const grants = await this.listGrants();
    return grants.find((grant) => grant.grantId === grantId);
  }

  async saveGrant(grant: StoredGrant): Promise<void> {
    await this.#enqueueWrite(async () => {
      const existing = await this.listGrants();
      // Deduplicate only by grantId so multiple tenants/owners sharing one
      // Computer and Chrome profile never silently overwrite each other.
      const filtered = existing.filter(
        (item) => item.grantId !== grant.grantId,
      );
      filtered.push(grant);
      await this.#api.storage.local.set({ [GRANTS_KEY]: filtered });
    });
  }

  async removeGrant(grantId: string): Promise<boolean> {
    return await this.#enqueueWrite(async () => {
      const existing = await this.listGrants();
      const next = existing.filter((item) => item.grantId !== grantId);
      if (next.length === existing.length) return false;
      await this.#api.storage.local.set({ [GRANTS_KEY]: next });
      return true;
    });
  }

  async removeGrants(grantIds: readonly string[]): Promise<void> {
    if (grantIds.length === 0) return;
    await this.#enqueueWrite(async () => {
      const drop = new Set(grantIds);
      const existing = await this.listGrants();
      const next = existing.filter((item) => !drop.has(item.grantId));
      if (next.length !== existing.length) {
        await this.#api.storage.local.set({ [GRANTS_KEY]: next });
      }
    });
  }

  async listPendingRevocations(): Promise<PendingRevocation[]> {
    const data = await this.#api.storage.local.get(PENDING_REVOCATIONS_KEY);
    const raw = data[PENDING_REVOCATIONS_KEY];
    if (!Array.isArray(raw)) return [];
    const parsed: PendingRevocation[] = [];
    for (const item of raw) {
      const entry = parsePendingRevocation(item);
      if (entry) parsed.push(entry);
    }
    return parsed;
  }

  /**
   * Atomically removes a stored grant and records an offline revocation
   * tombstone in one chrome.storage.local write so quitting Chrome mid-revoke
   * can never drop the pending daemon notification.
   */
  async revokeGrantAtomic(grantId: string): Promise<PendingRevocation> {
    return await this.#enqueueWrite(async () => {
      const existingGrants = await this.listGrants();
      const target = existingGrants.find((item) => item.grantId === grantId);
      const nextGrants = existingGrants.filter(
        (item) => item.grantId !== grantId,
      );
      const existingPending = await this.listPendingRevocations();
      const entry: PendingRevocation = target?.computerId
        ? { grantId, computerId: target.computerId }
        : { grantId };
      const nextPending = existingPending.some(
        (item) => item.grantId === grantId,
      )
        ? existingPending.map((item) =>
            item.grantId === grantId && !item.computerId && entry.computerId
              ? entry
              : item,
          )
        : [...existingPending, entry];
      await this.#api.storage.local.set({
        [GRANTS_KEY]: nextGrants,
        [PENDING_REVOCATIONS_KEY]: nextPending,
      });
      return entry;
    });
  }

  async clearPendingRevocation(grantId: string): Promise<void> {
    if (!grantId) return;
    await this.#enqueueWrite(async () => {
      const existing = await this.listPendingRevocations();
      const next = existing.filter((item) => item.grantId !== grantId);
      if (next.length !== existing.length) {
        await this.#api.storage.local.set({ [PENDING_REVOCATIONS_KEY]: next });
      }
    });
  }

  async #enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#writeQueue.then(fn, fn);
    this.#writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }
}
