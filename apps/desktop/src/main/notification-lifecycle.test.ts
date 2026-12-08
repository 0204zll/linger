import { EventEmitter } from "node:events";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { Notification } from "electron";

import {
  clearRetainedNotifications,
  retainNotification,
  retainedNotificationCount,
} from "./notification-lifecycle.js";

function fakeNotification(): Notification {
  return new EventEmitter() as unknown as Notification;
}

describe("retainNotification", () => {
  afterEach(() => {
    clearRetainedNotifications();
    vi.useRealTimers();
  });

  it("keeps a strong reference until the notification closes", () => {
    clearRetainedNotifications();
    const notice = fakeNotification();

    retainNotification(notice);

    expect(retainedNotificationCount()).toBe(1);
    notice.emit("close");
    expect(retainedNotificationCount()).toBe(0);
  });

  it("tracks several notifications and releases only the closed one", () => {
    clearRetainedNotifications();
    const first = fakeNotification();
    const second = fakeNotification();

    retainNotification(first);
    retainNotification(second);

    expect(retainedNotificationCount()).toBe(2);
    first.emit("close");
    expect(retainedNotificationCount()).toBe(1);

    clearRetainedNotifications();
    expect(retainedNotificationCount()).toBe(0);
  });

  it("keeps the reference across click/show events and releases on close", async () => {
    clearRetainedNotifications();
    const notice = fakeNotification();

    retainNotification(notice);
    notice.emit("click");
    notice.emit("show");

    expect(retainedNotificationCount()).toBe(1);
    notice.emit("close");
    expect(retainedNotificationCount()).toBe(0);

    // Drain the macrotask scheduled by the click listener.
    await new Promise((resolve) => setImmediate(resolve));
  });

  it("defers both release and click activation to a macrotask past the microtask checkpoint", async () => {
    vi.useFakeTimers();
    clearRetainedNotifications();
    const notice = fakeNotification();
    const onClick = vi.fn();

    retainNotification(notice, onClick);
    notice.emit("click");

    // Electron's MakeCallback drains the V8 microtask queue at the emit
    // boundary; flush microtasks to model that checkpoint.
    await Promise.resolve();
    await Promise.resolve();
    expect(retainedNotificationCount()).toBe(1);
    expect(onClick).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(retainedNotificationCount()).toBe(0);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("invokes click activation once on a macrotask across duplicate clicks and synchronous close", async () => {
    vi.useFakeTimers();
    clearRetainedNotifications();
    const notice = fakeNotification();
    const onClick = vi.fn();

    retainNotification(notice, onClick);
    notice.emit("click");
    notice.emit("click");
    notice.emit("close");

    expect(retainedNotificationCount()).toBe(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(onClick).not.toHaveBeenCalled();

    await vi.runAllTimersAsync();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(retainedNotificationCount()).toBe(0);
  });

  it("releases the reference when the notification fails to show", () => {
    clearRetainedNotifications();
    const notice = fakeNotification();

    retainNotification(notice);
    notice.emit("failed");

    expect(retainedNotificationCount()).toBe(0);
  });
});
