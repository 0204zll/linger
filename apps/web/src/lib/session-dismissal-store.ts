/**
 * Session-scoped string dismissal store backed by sessionStorage with an
 * in-memory fallback when storage is blocked or quota-exhausted. Dismissals
 * survive reloads and route switches within one browser session and clear on
 * recovery or sign-out.
 */

export interface SessionDismissalStore {
  read(key: string): string | undefined;
  write(key: string, value: string): void;
  remove(key: string): void;
  clearAll(): void;
  subscribe(listener: () => void): () => void;
}

export function createSessionDismissalStore(
  storagePrefix: string,
): SessionDismissalStore {
  const memory = new Map<string, string | undefined>();
  const listeners = new Set<() => void>();

  function notifyListeners(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function storageKey(key: string): string {
    return `${storagePrefix}${key}`;
  }

  return {
    read(key: string): string | undefined {
      const fullKey = storageKey(key);
      if (memory.has(fullKey)) {
        return memory.get(fullKey);
      }
      try {
        const value = window.sessionStorage.getItem(fullKey);
        return value ?? undefined;
      } catch {
        return undefined;
      }
    },

    write(key: string, value: string): void {
      const fullKey = storageKey(key);
      try {
        window.sessionStorage.setItem(fullKey, value);
        memory.delete(fullKey);
      } catch {
        memory.set(fullKey, value);
      }
      notifyListeners();
    },

    remove(key: string): void {
      const fullKey = storageKey(key);
      let changed = memory.delete(fullKey);
      try {
        if (window.sessionStorage.getItem(fullKey) !== null) {
          window.sessionStorage.removeItem(fullKey);
          changed = true;
        }
      } catch {
        memory.set(fullKey, undefined);
        changed = true;
      }
      if (changed) notifyListeners();
    },

    clearAll(): void {
      let changed = memory.size > 0;
      memory.clear();
      try {
        const storage = window.sessionStorage;
        for (let index = storage.length - 1; index >= 0; index -= 1) {
          const key = storage.key(index);
          if (key?.startsWith(storagePrefix)) {
            storage.removeItem(key);
            changed = true;
          }
        }
      } catch {
        // Blocked storage must not prevent Session cleanup.
      }
      if (changed) notifyListeners();
    },

    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
