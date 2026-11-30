import { createSessionDismissalStore } from "@/lib/session-dismissal-store";

/**
 * Session-scoped dismissals for Wiki refresh failure notices.
 */
const store = createSessionDismissalStore(
  "linger.wiki.dismissed:refreshFailure:",
);

export function subscribeWikiRefreshDismissals(
  listener: () => void,
): () => void {
  return store.subscribe(listener);
}

export function readDismissedWikiRefreshFailure(
  tenantId: string,
): string | undefined {
  return store.read(tenantId);
}

export function dismissWikiRefreshFailure(
  tenantId: string,
  signature: string,
): void {
  const trimmed = signature.trim();
  if (!tenantId || !trimmed) return;
  store.write(tenantId, trimmed);
}

export function clearDismissedWikiRefreshFailure(tenantId: string): void {
  if (!tenantId) return;
  store.remove(tenantId);
}

export function clearAllWikiRefreshDismissals(): void {
  store.clearAll();
}
