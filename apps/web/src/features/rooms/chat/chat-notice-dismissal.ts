import { createSessionDismissalStore } from "@/lib/session-dismissal-store";

/**
 * Session-scoped dismissals for Room chat notices: Another Me background
 * failures and local Runtime notices.
 */
const store = createSessionDismissalStore("linger.chat.dismissed:");

function backgroundFailureKey(tenantId: string, roomId: string): string {
  return `backgroundFailure:${tenantId}:${roomId}`;
}

function runtimeNoticeKey(scopeId: string): string {
  return `runtimeNotice:${scopeId}`;
}

export function subscribeChatNoticeDismissals(
  listener: () => void,
): () => void {
  return store.subscribe(listener);
}

export function readDismissedBackgroundFailure(
  tenantId: string,
  roomId: string,
): string | undefined {
  return store.read(backgroundFailureKey(tenantId, roomId));
}

export function dismissBackgroundFailure(
  tenantId: string,
  roomId: string,
  reason: string,
): void {
  const trimmed = reason.trim();
  if (!trimmed) return;
  store.write(backgroundFailureKey(tenantId, roomId), trimmed);
}

export function clearDismissedBackgroundFailure(
  tenantId: string,
  roomId: string,
): void {
  store.remove(backgroundFailureKey(tenantId, roomId));
}

export function readDismissedRuntimeNotice(
  scopeId: string,
): string | undefined {
  return store.read(runtimeNoticeKey(scopeId));
}

export function dismissRuntimeNotice(scopeId: string, signature: string): void {
  const trimmed = signature.trim();
  if (!scopeId || !trimmed) return;
  store.write(runtimeNoticeKey(scopeId), trimmed);
}

export function clearDismissedRuntimeNotice(scopeId: string): void {
  if (!scopeId) return;
  store.remove(runtimeNoticeKey(scopeId));
}

export function clearAllChatNoticeDismissals(): void {
  store.clearAll();
}
