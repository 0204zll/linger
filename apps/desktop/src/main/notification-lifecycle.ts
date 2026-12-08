import type { Notification } from "electron";

// Electron emits the click event from inside the native libnotify
// activate_action stack and destroys the native notification immediately
// after the click delegate returns. Keeping the JS wrapper strongly
// referenced prevents GC from detaching the Electron delegate and dropping
// the click handler while the OS notification is live.
const retainedNotifications = new Set<Notification>();

export function retainNotification(
  notification: Notification,
  onClick?: () => void,
): Notification {
  retainedNotifications.add(notification);
  const release = () => {
    retainedNotifications.delete(notification);
  };
  notification.once("close", release);
  // A failed show never emits close.
  notification.once("failed", release);
  // One click listener schedules both teardown and the business activation
  // on a macrotask: the Node MakeCallback boundary drains microtasks while
  // the native click emit is still on the stack, and activation such as
  // opening an external URL can pump a nested run loop. Running either step
  // inside the click stack can re-enter notification teardown.
  notification.once("click", () =>
    setImmediate(() => {
      release();
      onClick?.();
    }),
  );
  return notification;
}

/** Drops every retained reference; intended for tests. */
export function clearRetainedNotifications(): void {
  retainedNotifications.clear();
}

/** Number of notifications currently kept alive; intended for tests. */
export function retainedNotificationCount(): number {
  return retainedNotifications.size;
}
