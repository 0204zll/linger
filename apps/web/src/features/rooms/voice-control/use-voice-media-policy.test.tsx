import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubEventSignal } from "@/features/teamhub/event-transport";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { useVoiceMediaPolicy } from "./use-voice-media-policy";

const policyPath = "/v0/tenants/{tenantId}/voice-media-policy";

function Reader({ tenantId, label }: { tenantId: string; label: string }) {
  const policy = useVoiceMediaPolicy(tenantId);
  return (
    <output data-label={label}>
      {policy?.voice_media_supported ? "on" : "off"}
    </output>
  );
}

function hint(resource: string, tenantId: string): TeamHubEventSignal {
  return {
    type: "resource.invalidated",
    hint: { resource, id: "computer-studio", tenant_id: tenantId },
  } as TeamHubEventSignal;
}

afterEach(() => cleanup());

describe("useVoiceMediaPolicy", () => {
  it("reads the policy again when its Tenant's local speech or Computers change", async () => {
    const runtime = createTestTeamHubRuntime();
    let supported = false;
    runtime.server.on("GET", policyPath, () => ({
      voice_media_supported: supported,
    }));
    const view = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <Reader label="a" tenantId="tenant-northstar" />
      </TeamHubRuntimeProvider>,
    );
    await waitFor(() =>
      expect(runtime.server.requestsTo("GET", policyPath)).toHaveLength(1),
    );
    supported = true;
    act(() => runtime.events.emitSignal(hint("rooms", "tenant-northstar")));
    act(() => runtime.events.emitSignal(hint("local-speech", "tenant-other")));
    act(() => runtime.events.emitSignal(hint("local-tts", "tenant-other")));
    expect(runtime.server.requestsTo("GET", policyPath)).toHaveLength(1);
    act(() =>
      runtime.events.emitSignal(hint("local-speech", "tenant-northstar")),
    );
    await waitFor(() => expect(view.container).toHaveTextContent("on"));
    act(() => runtime.events.emitSignal(hint("computers", "tenant-northstar")));
    await waitFor(() =>
      expect(runtime.server.requestsTo("GET", policyPath)).toHaveLength(3),
    );
    act(() => runtime.events.emitSignal(hint("local-tts", "tenant-northstar")));
    await waitFor(() =>
      expect(runtime.server.requestsTo("GET", policyPath)).toHaveLength(4),
    );
  });

  it("keeps one signal subscription across rerenders and cleans it up once per Tenant change", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", policyPath, () => ({
      voice_media_supported: true,
    }));
    const unsubscribed = vi.fn();
    const subscribe = runtime.events.subscribeSignals.bind(runtime.events);
    const subscribeSignals = vi
      .spyOn(runtime.events, "subscribeSignals")
      .mockImplementation((listener) => {
        const unsubscribe = subscribe(listener);
        return () => {
          unsubscribed();
          unsubscribe();
        };
      });
    const view = render(
      <TeamHubRuntimeProvider runtime={runtime}>
        <Reader label="a" tenantId="tenant-northstar" />
      </TeamHubRuntimeProvider>,
    );
    view.rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <Reader label="b" tenantId="tenant-northstar" />
      </TeamHubRuntimeProvider>,
    );
    expect(subscribeSignals).toHaveBeenCalledOnce();
    expect(unsubscribed).not.toHaveBeenCalled();
    view.rerender(
      <TeamHubRuntimeProvider runtime={runtime}>
        <Reader label="b" tenantId="tenant-other" />
      </TeamHubRuntimeProvider>,
    );
    expect(subscribeSignals).toHaveBeenCalledTimes(2);
    expect(unsubscribed).toHaveBeenCalledOnce();
    view.unmount();
    expect(unsubscribed).toHaveBeenCalledTimes(2);
  });
});
