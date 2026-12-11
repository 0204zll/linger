import { describe, expect, it, vi } from "vitest";

import type { IMessageStatus } from "../shared/api.js";
import {
  IMESSAGE_PAIRING_TTL_MS,
  IMessageModule,
  type IMessageModuleOptions,
  type IMessagePairingHooks,
} from "./imessage.js";
import type { IMessageChecks } from "./imessage-permissions.js";
import { IMsgRuntimeError } from "./imsg-runtime.js";
import { EventBus } from "./modules.js";
import { testHost } from "./test-support.js";

const ALL_GRANTED: IMessageChecks = {
  fullDisk: "granted",
  messagesAutomation: "granted",
  iMessageSignedIn: "yes",
};

const setup = async (
  options: {
    installed?: boolean;
    ensure?: () => Promise<string>;
    checks?: IMessageChecks;
    enabled?: boolean;
    createBridge?: IMessageModuleOptions["createBridge"];
  } = {},
) => {
  let installed = options.installed ?? false;
  const runtime = {
    installed: vi.fn(async () => installed),
    ensure: vi.fn(
      options.ensure ??
        (async () => {
          installed = true;
          return "/data/imessage/imsg/0.21.1/imsg";
        }),
    ),
    executable: () => "/data/imessage/imsg/0.21.1/imsg",
  };
  const checks = { current: options.checks ?? ALL_GRANTED };
  const permissions = {
    checks: vi.fn(async () => checks.current),
    requestAutomation: vi.fn(async () => {}),
  };
  const openExternal = vi.fn(async (_url: string) => {});
  const module = new IMessageModule({
    runtime,
    permissions,
    openExternal,
    channelState: { clear: () => {}, resetTarget: () => {} },
    createBridge:
      options.createBridge ??
      (() => ({ start: () => {}, stop: async () => {} })),
  });
  const bus = new EventBus();
  const events: IMessageStatus[] = [];
  bus.on("imessage.changed", (status) => events.push(status));
  const host = testHost(
    [module],
    {
      imessage: {
        enabled: options.enabled ?? false,
        handles: [],
        automationAsked: false,
      },
    },
    bus,
  );
  await host.start();
  await module.refresh();
  return { module, runtime, permissions, openExternal, events, checks };
};

describe("IMessageModule pairing", () => {
  it("runs the bridge for a pairing code and adds the handle it came from", async () => {
    const bridges: Parameters<IMessageModuleOptions["createBridge"]>[0][] = [];
    const f = await setup({
      installed: true,
      enabled: true,
      createBridge: (input) => {
        bridges.push(input);
        return { start: () => {}, stop: async () => {} };
      },
    });
    await vi.waitFor(() => expect(f.module.status().runtime).toBe("ready"));
    expect(bridges).toHaveLength(0);

    const status = await f.module.act("start_pairing");
    expect(status.pairing?.code).toMatch(/^[0-9a-f]{32}$/u);
    await vi.waitFor(() => expect(bridges).toHaveLength(1));
    expect(bridges[0]!.handles).toEqual([]);
    expect(bridges[0]!.pairing.code()).toBe(status.pairing!.code);

    bridges[0]!.pairing.paired("+14155550100");
    expect(f.module.status().handles).toEqual(["+14155550100"]);
    expect(f.module.status().pairing).toBeUndefined();
    expect(bridges[0]!.pairing.code()).toBeUndefined();
    await vi.waitFor(() => expect(bridges).toHaveLength(2));
    expect(bridges[1]!.handles).toEqual(["+14155550100"]);
  });

  it("marks the pairing when its code came from this Mac's own Apple ID", async () => {
    const bridges: Parameters<IMessageModuleOptions["createBridge"]>[0][] = [];
    const f = await setup({
      installed: true,
      enabled: true,
      createBridge: (input) => {
        bridges.push(input);
        return { start: () => {}, stop: async () => {} };
      },
    });
    await vi.waitFor(() => expect(f.module.status().runtime).toBe("ready"));
    await f.module.act("start_pairing");
    await vi.waitFor(() => expect(bridges).toHaveLength(1));
    expect(f.module.status().pairing?.sameAppleId).toBeUndefined();

    bridges[0]!.pairing.sameAppleId?.();
    expect(f.module.status().pairing?.sameAppleId).toBe(true);

    // A fresh code starts clean.
    await f.module.act("start_pairing");
    expect(f.module.status().pairing?.sameAppleId).toBeUndefined();
  });

  it("locks and invalidates pairing after repeated failed unknown-sender attempts", async () => {
    const bridges: Parameters<IMessageModuleOptions["createBridge"]>[0][] = [];
    const f = await setup({
      installed: true,
      enabled: true,
      createBridge: (input) => {
        bridges.push(input);
        return { start: () => {}, stop: async () => {} };
      },
    });
    await vi.waitFor(() => expect(f.module.status().runtime).toBe("ready"));
    await f.module.act("start_pairing");
    await vi.waitFor(() => expect(bridges).toHaveLength(1));
    expect(f.module.status().pairing).toBeDefined();

    for (let i = 0; i < 4; i += 1) {
      bridges[0]!.pairing.failedAttempt?.();
      expect(f.module.status().pairing).toBeDefined();
    }
    bridges[0]!.pairing.failedAttempt?.();
    expect(f.module.status().pairing).toBeUndefined();
    expect(bridges[0]!.pairing.code()).toBeUndefined();
  });

  it("persists the paired handle and runs beforeRestart before stopping the old bridge, and skips beforeRestart when rejected", async () => {
    const order: string[] = [];
    const bridges: {
      handles: readonly string[];
      pairing: IMessagePairingHooks;
    }[] = [];
    const f = await setup({
      installed: true,
      enabled: true,
      createBridge: (input) => {
        const index = bridges.length;
        bridges.push(input);
        return {
          start: () => {
            order.push(`start:${String(index)}`);
          },
          stop: async () => {
            order.push(`stop:${String(index)}`);
          },
        };
      },
    });
    await vi.waitFor(() => expect(f.module.status().runtime).toBe("ready"));
    await f.module.act("start_pairing");
    await vi.waitFor(() => expect(bridges).toHaveLength(1));

    const accepted = bridges[0]!.pairing.paired("+14155550100", async () => {
      expect(f.module.status().handles).toEqual(["+14155550100"]);
      order.push("greeting");
    });
    expect(accepted).toBe(true);
    await vi.waitFor(() => expect(bridges).toHaveLength(2));
    expect(order).toEqual(["start:0", "greeting", "stop:0", "start:1"]);

    // When pairing is inactive, paired() returns false and never runs beforeRestart.
    const staleHook = vi.fn(async () => {});
    expect(bridges[1]!.pairing.paired("+14155550199", staleHook)).toBe(false);
    expect(staleHook).not.toHaveBeenCalled();

    // When handle count is already at the 10-handle limit, pairing is rejected before greeting.
    f.module.set({
      handles: Array.from(
        { length: 10 },
        (_, i) => `+141555501${String(i).padStart(2, "0")}`,
      ),
    });
    await vi.waitFor(() => expect(bridges).toHaveLength(3));
    await f.module.act("start_pairing");
    const overflowHook = vi.fn(async () => {});
    expect(bridges[2]!.pairing.paired("+14155559999", overflowHook)).toBe(
      false,
    );
    expect(overflowHook).not.toHaveBeenCalled();
  });

  it("forgets a code that expired or a channel turned off", async () => {
    vi.useFakeTimers();
    try {
      const f = await setup({ installed: true, enabled: true });
      await f.module.act("start_pairing");
      expect(f.module.status().pairing).toBeDefined();
      vi.advanceTimersByTime(IMESSAGE_PAIRING_TTL_MS);
      expect(f.module.status().pairing).toBeUndefined();

      await f.module.act("start_pairing");
      f.module.set({ enabled: false });
      expect(f.module.status().pairing).toBeUndefined();
      await f.module.act("start_pairing");
      expect(f.module.status().pairing).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("IMessageModule", () => {
  it("is ready only when enabled, installed, allowed and with a handle", async () => {
    const f = await setup({ installed: true });
    expect(f.module.status().ready).toBe(false);
    f.module.set({ enabled: true });
    expect(f.module.status().ready).toBe(false);
    f.module.set({ handles: ["me@icloud.com"] });
    await vi.waitFor(() => expect(f.module.status().runtime).toBe("ready"));
    expect(f.module.status()).toMatchObject({
      enabled: true,
      handles: ["me@icloud.com"],
      runtime: "ready",
      ready: true,
    });
    f.checks.current = { ...ALL_GRANTED, iMessageSignedIn: "no" };
    expect((await f.module.refresh()).ready).toBe(false);
  });

  it("checks again when turned back on", async () => {
    const f = await setup({ installed: true });
    const before = f.permissions.checks.mock.calls.length;
    f.module.set({ enabled: true });
    await vi.waitFor(() =>
      expect(f.permissions.checks.mock.calls.length).toBeGreaterThan(before),
    );
    await vi.waitFor(() =>
      expect(f.module.status().messagesAutomation).toBe("granted"),
    );
  });

  it("installs imsg when enabled", async () => {
    const f = await setup();
    expect(f.module.status().runtime).toBe("missing");
    f.module.set({ enabled: true });
    expect(f.module.status().runtime).toBe("installing");
    await vi.waitFor(() => expect(f.module.status().runtime).toBe("ready"));
    expect(f.runtime.ensure).toHaveBeenCalledOnce();
    expect(f.events.map((e) => e.runtime)).toEqual(
      expect.arrayContaining(["missing", "installing", "ready"]),
    );
  });

  it("installs on start when already enabled", async () => {
    const f = await setup({ enabled: true });
    await vi.waitFor(() => expect(f.module.status().runtime).toBe("ready"));
    expect(f.runtime.ensure).toHaveBeenCalledOnce();
  });

  it("reports a failed install by code and retries", async () => {
    const f = await setup({
      ensure: async () => {
        throw new IMsgRuntimeError("checksum_mismatch", "bad");
      },
    });
    f.module.set({ enabled: true });
    await vi.waitFor(() =>
      expect(f.module.status()).toMatchObject({
        runtime: "failed",
        runtimeError: "checksum_mismatch",
      }),
    );
    f.runtime.ensure.mockResolvedValueOnce("/x");
    await f.module.act("retry_install");
    await vi.waitFor(() => expect(f.module.status().runtime).toBe("ready"));
    expect(f.module.status().runtimeError).toBeUndefined();
  });

  it("rejects the whole handles patch on one invalid handle", async () => {
    const f = await setup();
    f.module.set({ handles: ["a@b.co"] });
    const result = f.module.set({ handles: ["c@d.co", "12345"] });
    expect(result).toMatchObject({ ok: false, code: "invalid_handle" });
    expect(f.module.status().handles).toEqual(["a@b.co"]);
  });

  it("emits only when the view changes", async () => {
    const f = await setup();
    const before = f.events.length;
    await f.module.refresh();
    expect(f.events.length).toBe(before);
    f.module.set({ handles: ["+8613800138000"] });
    expect(f.events.at(-1)?.handles).toEqual(["+8613800138000"]);
  });

  it("coalesces concurrent checks", async () => {
    const f = await setup();
    f.permissions.checks.mockClear();
    await Promise.all([f.module.refresh(), f.module.refresh()]);
    expect(f.permissions.checks).toHaveBeenCalledOnce();
  });

  it("asks to control Messages and opens settings panes", async () => {
    const f = await setup();
    await f.module.act("request_automation");
    expect(f.permissions.requestAutomation).toHaveBeenCalledOnce();
    await f.module.act("open_full_disk_settings");
    await f.module.act("open_automation_settings");
    await f.module.act("open_messages");
    expect(f.openExternal.mock.calls.map(([url]) => url)).toEqual([
      expect.stringContaining("Privacy_AllFiles"),
      expect.stringContaining("Privacy_Automation"),
      "messages://",
    ]);
  });
});

describe("IMessageModule bridge", () => {
  const bridgeSetup = async () => {
    const current = { checks: ALL_GRANTED };
    const events: string[] = [];
    const bridges: {
      handles: readonly string[];
      selfHandles: () => readonly string[];
      pairing: Parameters<IMessageModuleOptions["createBridge"]>[0]["pairing"];
      start: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
      onState: (state: "running" | "signed_out") => void;
    }[] = [];
    const module = new IMessageModule({
      runtime: {
        installed: async () => true,
        ensure: async () => "/imsg",
        executable: () => "/imsg",
      },
      permissions: {
        checks: async () => current.checks,
        requestAutomation: async () => {},
      },
      openExternal: async () => {},
      channelState: {
        clear: () => events.push("clear"),
        resetTarget: () => events.push("resetTarget"),
      },
      createBridge: ({ handles, selfHandles, onState, pairing }) => {
        const bridge = {
          handles,
          selfHandles,
          pairing: pairing!,
          start: vi.fn(),
          stop: vi.fn(async () => {
            events.push(`stop ${String(bridges.indexOf(bridge))}`);
          }),
          onState,
        };
        bridges.push(bridge);
        return bridge;
      },
    });
    const bus = new EventBus();
    const host = testHost([module], {}, bus);
    await host.start();
    await module.refresh();
    return { module, bridges, bus, host, current, events };
  };

  it("runs the bridge only while ready", async () => {
    const f = await bridgeSetup();
    expect(f.bridges).toHaveLength(0);
    f.module.set({ enabled: true, handles: ["a@b.co"] });
    await vi.waitFor(() => expect(f.bridges).toHaveLength(1));
    expect(f.bridges[0]!.start).toHaveBeenCalledOnce();
    f.bridges[0]!.onState("running");
    expect(f.module.status().bridge).toBe("running");
    f.module.set({ enabled: false });
    await vi.waitFor(() => expect(f.bridges[0]!.stop).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(f.module.status().bridge).toBe("stopped"));
    // Off forgets the cursors, after the bridge stopped.
    await vi.waitFor(() =>
      expect(f.events).toEqual(["resetTarget", "stop 0", "clear"]),
    );
    await f.host.stop("quit");
    expect(f.bridges).toHaveLength(1);
  });

  it("restarts the bridge on a new server", async () => {
    const f = await bridgeSetup();
    f.module.set({ enabled: true, handles: ["a@b.co"] });
    await vi.waitFor(() => expect(f.bridges).toHaveLength(1));
    f.bus.emit("server.changed", "https://other.test");
    await vi.waitFor(() => expect(f.bridges).toHaveLength(2));
    expect(f.bridges[0]!.stop).toHaveBeenCalledOnce();
    expect(f.bridges[1]!.start).toHaveBeenCalledOnce();
    await f.host.stop("quit");
  });

  it("restarts the bridge on server change even when a permission check is unknown", async () => {
    const f = await bridgeSetup();
    f.module.set({ enabled: true, handles: ["a@b.co"] });
    await vi.waitFor(() => expect(f.bridges).toHaveLength(1));

    // Simulate a transient AppleScript timeout marking automation unknown.
    f.current.checks = { ...ALL_GRANTED, messagesAutomation: "unknown" };
    await f.module.refresh();
    expect(f.bridges[0]!.stop).not.toHaveBeenCalled();

    // Server change must stop the old bridge and start a new one instead of
    // leaving the old bridge orphaned.
    f.bus.emit("server.changed", "https://moved.test");
    await vi.waitFor(() => expect(f.bridges).toHaveLength(2));
    expect(f.bridges[0]!.stop).toHaveBeenCalledOnce();
    expect(f.bridges[1]!.start).toHaveBeenCalledOnce();

    // Disabling afterwards still stops the replacement bridge cleanly.
    f.module.set({ enabled: false });
    await vi.waitFor(() => expect(f.bridges[1]!.stop).toHaveBeenCalledOnce());
    await f.host.stop("quit");
  });

  it("clears the cursors when turned off with no bridge", async () => {
    const f = await bridgeSetup();
    f.module.set({ enabled: true });
    f.module.set({ enabled: false });
    await vi.waitFor(() => expect(f.events).toEqual(["clear"]));
    await f.host.stop("quit");
  });

  it("still clears channel state on rapid off-then-on toggle while stop is in flight", async () => {
    const f = await bridgeSetup();
    f.module.set({ enabled: true, handles: ["a@b.co"] });
    await vi.waitFor(() => expect(f.bridges).toHaveLength(1));

    // Rapidly toggle off and immediately back on in the same tick.
    f.module.set({ enabled: false });
    f.module.set({ enabled: true });

    await vi.waitFor(() => expect(f.bridges).toHaveLength(2));
    expect(f.events).toContain("clear");
    await f.host.stop("quit");
  });

  it("keeps the bridge through a check that could not answer", async () => {
    const f = await bridgeSetup();
    f.module.set({ enabled: true, handles: ["a@b.co"] });
    await vi.waitFor(() => expect(f.bridges).toHaveLength(1));
    f.current.checks = {
      ...ALL_GRANTED,
      messagesAutomation: "unknown",
      iMessageSignedIn: "unknown",
    };
    expect((await f.module.refresh()).ready).toBe(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.bridges[0]!.stop).not.toHaveBeenCalled();
    f.current.checks = { ...ALL_GRANTED, messagesAutomation: "denied" };
    await f.module.refresh();
    await vi.waitFor(() => expect(f.bridges[0]!.stop).toHaveBeenCalledOnce());
    // Unknown again does not start it: starting needs every check passed.
    f.current.checks = { ...ALL_GRANTED, messagesAutomation: "unknown" };
    await f.module.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.bridges).toHaveLength(1);
    await f.host.stop("quit");
  });

  it("restarts the bridge with new handles and stops it with the app", async () => {
    const f = await bridgeSetup();
    f.module.set({ enabled: true, handles: ["a@b.co"] });
    await vi.waitFor(() => expect(f.bridges).toHaveLength(1));
    f.module.set({ handles: ["a@b.co", "+14155550100"] });
    await vi.waitFor(() => expect(f.bridges).toHaveLength(2));
    expect(f.bridges[0]!.stop).toHaveBeenCalledOnce();
    expect(f.bridges[1]!.handles).toEqual(["a@b.co", "+14155550100"]);
    // The reply target is forgotten between the stop and the new start.
    expect(f.events).toEqual(["resetTarget", "stop 0", "resetTarget"]);
    f.current.checks = {
      ...ALL_GRANTED,
      iMessageAccount: "bot@icloud.com · +14155550199",
    };
    await f.module.refresh();
    expect(f.bridges[1]!.selfHandles()).toEqual([
      "bot@icloud.com",
      "+14155550199",
    ]);
    await f.host.stop("quit");
    expect(f.bridges[1]!.stop).toHaveBeenCalledOnce();
    expect(f.bridges).toHaveLength(2);
  });

  it("keeps an active pairing bridge running across transient unknown permission checks and expires past wall-clock expiresAt", async () => {
    const f = await bridgeSetup();
    f.module.set({ enabled: true, handles: [] });
    await f.module.act("start_pairing");
    await vi.waitFor(() => expect(f.bridges).toHaveLength(1));

    f.current.checks = {
      ...ALL_GRANTED,
      messagesAutomation: "unknown",
    };
    await f.module.refresh();
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.bridges[0]!.stop).not.toHaveBeenCalled();

    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 301_000;
      expect(f.bridges[0]!.pairing.code()).toBeUndefined();
      expect(f.module.status().pairing).toBeUndefined();
    } finally {
      Date.now = realNow;
    }
    await f.host.stop("quit");
  });
});
