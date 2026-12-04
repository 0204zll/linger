import { describe, expect, it, vi } from "vitest";

import { startLayers, type Module } from "./modules.js";
import { stubModule, testHost } from "./test-support.js";

const names = (layers: readonly (readonly Module[])[]): string[][] =>
  layers.map((layer) => layer.map((m) => m.name).sort());

describe("module host", () => {
  it("starts dependencies first and peers in the same layer", () => {
    expect(
      names(
        startLayers([
          stubModule("RuntimeHost", ["BridgeClient", "WorkspaceGrants"]),
          stubModule("BridgeClient", ["Config"]),
          stubModule("WorkspaceGrants", ["Config"]),
          stubModule("Config"),
        ]),
      ),
    ).toEqual([
      ["Config"],
      ["BridgeClient", "WorkspaceGrants"],
      ["RuntimeHost"],
    ]);
  });

  it("rejects cycles and unknown dependencies", () => {
    expect(() =>
      startLayers([stubModule("A", ["B"]), stubModule("B", ["A"])]),
    ).toThrow(/cycle: A, B/);
    expect(() => startLayers([stubModule("A", ["Missing"])])).toThrow(
      /unknown module Missing/,
    );
  });

  it("stops in reverse order and abandons a stuck module", async () => {
    vi.useFakeTimers();
    try {
      const stopped: string[] = [];
      const module = (name: string, deps: string[], stuck = false): Module => ({
        ...stubModule(name, deps),
        stop: () => {
          stopped.push(name);
          return stuck ? new Promise(() => {}) : Promise.resolve();
        },
      });
      const host = testHost([
        module("Config", []),
        module("BridgeClient", ["Config"], true),
        module("RuntimeHost", ["BridgeClient"]),
      ]);
      await host.start();
      const stopping = host.stop("quit");
      await vi.advanceTimersByTimeAsync(5_000);
      await stopping;
      expect(stopped).toEqual(["RuntimeHost", "BridgeClient", "Config"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops peers in the same layer concurrently after dependents and stays idempotent", async () => {
    const events: string[] = [];
    const peerEntered = new Set<string>();
    let releasePeers!: () => void;
    const peersBarrier = new Promise<void>((resolve) => {
      releasePeers = resolve;
    });

    const host = testHost([
      {
        ...stubModule("Config"),
        stop: async () => {
          events.push("stop:Config");
        },
      },
      {
        ...stubModule("BridgeClient", ["Config"]),
        stop: async () => {
          events.push("begin:BridgeClient");
          peerEntered.add("BridgeClient");
          if (peerEntered.size === 2) releasePeers();
          await peersBarrier;
          events.push("end:BridgeClient");
        },
      },
      {
        ...stubModule("WorkspaceGrants", ["Config"]),
        stop: async () => {
          events.push("begin:WorkspaceGrants");
          peerEntered.add("WorkspaceGrants");
          if (peerEntered.size === 2) releasePeers();
          await peersBarrier;
          events.push("end:WorkspaceGrants");
          throw new Error("peer error");
        },
      },
      {
        ...stubModule("RuntimeHost", ["BridgeClient", "WorkspaceGrants"]),
        stop: async () => {
          events.push("stop:RuntimeHost");
        },
      },
    ]);

    await host.start();
    await host.stop("quit");
    expect(events[0]).toBe("stop:RuntimeHost");
    expect(peerEntered).toEqual(new Set(["BridgeClient", "WorkspaceGrants"]));
    expect(events.at(-1)).toBe("stop:Config");

    // Repeated stop() does not stop already-stopped modules again.
    events.length = 0;
    await host.stop("quit");
    expect(events).toEqual([]);
  });

  it("stops an in-flight start after the active layer and tears down started layers in reverse order", async () => {
    const events: string[] = [];
    let layer1Entered!: () => void;
    const layer1EnteredPromise = new Promise<void>((resolve) => {
      layer1Entered = resolve;
    });
    let releaseLayer1!: () => void;
    const layer1Gate = new Promise<void>((resolve) => {
      releaseLayer1 = resolve;
    });

    const host = testHost([
      {
        ...stubModule("Layer0"),
        start: async () => {
          events.push("start:Layer0");
        },
        stop: async () => {
          events.push("stop:Layer0");
        },
      },
      {
        ...stubModule("Layer1", ["Layer0"]),
        start: async () => {
          events.push("start:Layer1");
          layer1Entered();
          await layer1Gate;
        },
        stop: async () => {
          events.push("stop:Layer1");
        },
      },
      {
        ...stubModule("Layer2", ["Layer1"]),
        start: async () => {
          events.push("start:Layer2");
        },
        stop: async () => {
          events.push("stop:Layer2");
        },
      },
    ]);

    const starting = host.start();
    await layer1EnteredPromise;

    const stopping = host.stop("quit");
    // Layer1 is still starting, so nothing has been stopped yet.
    expect(events).toEqual(["start:Layer0", "start:Layer1"]);

    releaseLayer1();
    await Promise.all([starting, stopping]);

    expect(events).toEqual([
      "start:Layer0",
      "start:Layer1",
      "stop:Layer1",
      "stop:Layer0",
    ]);
  });

  it("prevents remaining layers from starting after abortStart", async () => {
    const preAbortedStarts: string[] = [];
    const preAborted = testHost([
      {
        ...stubModule("Layer0"),
        start: async () => {
          preAbortedStarts.push("Layer0");
        },
      },
    ]);
    preAborted.abortStart();
    await preAborted.start();
    expect(preAbortedStarts).toEqual([]);

    const midAbortedStarts: string[] = [];
    let layer0Entered!: () => void;
    const layer0EnteredPromise = new Promise<void>((resolve) => {
      layer0Entered = resolve;
    });
    let releaseLayer0!: () => void;
    const layer0Gate = new Promise<void>((resolve) => {
      releaseLayer0 = resolve;
    });
    const midAborted = testHost([
      {
        ...stubModule("Layer0"),
        start: async () => {
          midAbortedStarts.push("Layer0");
          layer0Entered();
          await layer0Gate;
        },
      },
      {
        ...stubModule("Layer1", ["Layer0"]),
        start: async () => {
          midAbortedStarts.push("Layer1");
        },
      },
    ]);

    const starting = midAborted.start();
    await layer0EnteredPromise;
    midAborted.abortStart();
    releaseLayer0();
    await starting;

    expect(midAbortedStarts).toEqual(["Layer0"]);
  });

  it("bounds stop while a module is hung in start, stops lower layers, and stops the late module once it resolves", async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      let hungEntered!: () => void;
      const hungEnteredPromise = new Promise<void>((resolve) => {
        hungEntered = resolve;
      });
      let releaseHung!: () => void;
      const hungGate = new Promise<void>((resolve) => {
        releaseHung = resolve;
      });

      const host = testHost([
        {
          ...stubModule("Layer0"),
          start: async () => {
            events.push("start:Layer0");
          },
          stop: async (reason) => {
            events.push(`stop:Layer0:${reason}`);
          },
        },
        {
          ...stubModule("Layer1Hung", ["Layer0"]),
          start: async () => {
            events.push("start:Layer1Hung");
            hungEntered();
            await hungGate;
          },
          stop: async (reason) => {
            events.push(`stop:Layer1Hung:${reason}`);
          },
        },
        {
          ...stubModule("Layer2", ["Layer1Hung"]),
          start: async () => {
            events.push("start:Layer2");
          },
          stop: async (reason) => {
            events.push(`stop:Layer2:${reason}`);
          },
        },
      ]);

      const starting = host.start();
      await hungEnteredPromise;

      const stopping = host.stop("quit");
      await vi.advanceTimersByTimeAsync(5_000);
      await stopping;

      expect(events).toEqual([
        "start:Layer0",
        "start:Layer1Hung",
        "stop:Layer0:quit",
      ]);

      // When the hung module eventually resolves, it is stopped immediately
      // and Layer2 never starts.
      releaseHung();
      await starting;

      expect(events).toEqual([
        "start:Layer0",
        "start:Layer1Hung",
        "stop:Layer0:quit",
        "stop:Layer1Hung:quit",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares a single stop pass across concurrent stop calls", async () => {
    let stopEntered!: () => void;
    const stopEnteredPromise = new Promise<void>((resolve) => {
      stopEntered = resolve;
    });
    let releaseStop!: () => void;
    const stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const stopSpy = vi.fn(async () => {
      stopEntered();
      await stopGate;
    });

    const host = testHost([
      {
        ...stubModule("Config"),
        stop: stopSpy,
      },
    ]);
    await host.start();

    const first = host.stop("quit");
    const second = host.stop("quit");
    await stopEnteredPromise;
    expect(stopSpy).toHaveBeenCalledTimes(1);

    releaseStop();
    await Promise.all([first, second]);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(stopSpy).toHaveBeenCalledWith("quit");
  });
});
