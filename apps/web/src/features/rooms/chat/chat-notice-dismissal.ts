/**
 * Session-scoped dismissals for Room chat notices: Another Me background
 * failures and local Runtime notices. Backed by sessionStorage with an
 * in-memory fallback when storage is blocked so dismissals survive reloads and
 * Room switches within one browser session without permanently muting recurring
 * failures in a later session, and cleared on recovery or sign-out.
 */

const STORAGE_PREFIX = "linger.chat.dismissed:";
const BACKGROUND_FAILURE_PREFIX = `${STORAGE_PREFIX}backgroundFailure:`;
const RUNTIME_NOTICE_PREFIX = `${STORAGE_PREFIX}runtimeNotice:`;

const memory = new Map<string, string>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function readStoredValue(key: string): string | undefined {
  try {
    const value = window.sessionStorage.getItem(key);
    return value ?? undefined;
  } catch {
    return memory.get(key);
  }
}

function writeStoredValue(key: string, value: string): void {
  try {
    window.sessionStorage.setItem(key, value);
    memory.delete(key);
  } catch {
    memory.set(key, value);
  }
  notifyListeners();
}

function deleteStoredValue(key: string): void {
  let changed = memory.delete(key);
  try {
    if (window.sessionStorage.getItem(key) !== null) {
      window.sessionStorage.removeItem(key);
      changed = true;
    }
  } catch {
    // Blocked storage falls back to the in-memory map above.
  }
  if (changed) notifyListeners();
}

export function subscribeChatNoticeDismissals(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function backgroundFailureKey(tenantId: string, roomId: string): string {
  return `${BACKGROUND_FAILURE_PREFIX}${tenantId}:${roomId}`;
}

export function readDismissedBackgroundFailure(
  tenantId: string,
  roomId: string,
): string | undefined {
  return readStoredValue(backgroundFailureKey(tenantId, roomId));
}

export function dismissBackgroundFailure(
  tenantId: string,
  roomId: string,
  reason: string,
): void {
  const trimmed = reason.trim();
  if (!trimmed) return;
  writeStoredValue(backgroundFailureKey(tenantId, roomId), trimmed);
}

export function clearDismissedBackgroundFailure(
  tenantId: string,
  roomId: string,
): void {
  deleteStoredValue(backgroundFailureKey(tenantId, roomId));
}

function runtimeNoticeKey(scopeId: string): string {
  return `${RUNTIME_NOTICE_PREFIX}${scopeId}`;
}

export function readDismissedRuntimeNotice(
  scopeId: string,
): string | undefined {
  return readStoredValue(runtimeNoticeKey(scopeId));
}

export function dismissRuntimeNotice(scopeId: string, signature: string): void {
  const trimmed = signature.trim();
  if (!scopeId || !trimmed) return;
  writeStoredValue(runtimeNoticeKey(scopeId), trimmed);
}

export function clearDismissedRuntimeNotice(scopeId: string): void {
  if (!scopeId) return;
  deleteStoredValue(runtimeNoticeKey(scopeId));
}

export function clearAllChatNoticeDismissals(): void {
  let changed = memory.size > 0;
  memory.clear();
  try {
    const storage = window.sessionStorage;
    for (let index = storage.length - 1; index >= 0; index -= 1) {
      const key = storage.key(index);
      if (key?.startsWith(STORAGE_PREFIX)) {
        storage.removeItem(key);
        changed = true;
      }
    }
  } catch {
    // Blocked storage must not prevent Session cleanup.
  }
  if (changed) notifyListeners();
}
