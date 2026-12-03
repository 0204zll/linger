import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useContext,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import type { TeamHubVoiceMediaPolicy } from "@/features/teamhub/teamhub-types";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { voicePollRetryDelay } from "./voice-poll-retry";
import {
  changesVoicePolicy,
  subscribeVoiceMediaPolicy,
} from "./use-voice-media-policy";
import {
  VoiceRequestScope,
  waitForVoiceDelay,
} from "@/features/teamhub/voice-request-scope";

import { VoiceControlContext } from "./voice-control-context";

import type { VoiceContexts } from "./voice-backend-provider";

const LiveKitProvider = lazy(async () => ({
  default: (await import("./voice-control-provider"))
    .LiveKitVoiceControlProvider,
}));

// The engines own their existing subscription/recording lifecycles. Only their
// context values cross into the stable workspace subtree, never their loading boundary.
function VoiceContextBridge({
  onChange,
}: {
  onChange: Dispatch<SetStateAction<VoiceContexts>>;
}) {
  const livekit = useContext(VoiceControlContext);
  useLayoutEffect(() => {
    onChange((current) => ({ ...current, livekit }));
  }, [livekit, onChange]);
  return null;
}

export function VoiceBackendController({
  tenantId,
  onChange,
}: {
  tenantId: string;
  onChange: Dispatch<SetStateAction<VoiceContexts>>;
}) {
  const { client, events } = useTeamHubRuntime();
  // The policy the engine started with. Later reads update the capabilities
  // only: a new active Room or a Computer dropping mid-meeting must not
  // remount the engine, which would end a running recording.
  const [engine, setEngine] = useState<TeamHubVoiceMediaPolicy>();
  const [error, setError] = useState<"recovering" | "failed">();
  const retryRef = useRef<(() => void) | undefined>(undefined);
  // The Meetings entry offers the retry where the Human uses voice.
  useEffect(() => {
    onChange((current) => ({
      ...current,
      retryConnection:
        error === "failed" ? () => retryRef.current?.() : undefined,
    }));
  }, [error, onChange]);
  useEffect(() => {
    let pending = false;
    // A policy hint that arrived during a read asks for one more read.
    let stale = false;
    let failures = 0;
    const controller = new AbortController();
    const requests = new VoiceRequestScope();
    setEngine(undefined);
    onChange({ livekit: null });
    const apply = (policy: TeamHubVoiceMediaPolicy) => {
      setEngine(
        (current) =>
          current ?? (policy.voice_media_supported ? policy : undefined),
      );
      setError(undefined);
      onChange((current) => ({ ...current, policy }));
    };
    setError(undefined);
    const attempt = async () => {
      if (controller.signal.aborted || pending) return;
      pending = true;
      try {
        while (!controller.signal.aborted) {
          try {
            const backend = await readVoiceBackend(
              client,
              tenantId,
              requests,
              controller.signal,
            );
            if (!controller.signal.aborted) apply(backend);
            return;
          } catch (cause) {
            if (controller.signal.aborted) return;
            const retryable =
              cause instanceof TeamHubTransportError ||
              (cause instanceof TeamHubError &&
                (cause.status === 429 || cause.status >= 500));
            setError(retryable ? "recovering" : "failed");
            if (!retryable) return;
            await waitForVoiceDelay(
              voicePollRetryDelay(++failures),
              controller.signal,
            );
          }
        }
      } finally {
        pending = false;
        if (stale && !controller.signal.aborted) {
          stale = false;
          void attempt();
        }
      }
    };
    const retry = () => {
      if (controller.signal.aborted || pending) return;
      failures = 0;
      setError("recovering");
      void attempt();
    };
    retryRef.current = retry;
    // A key saved in this tab publishes the policy that turned voice on, so
    // the LiveKit engine loads now instead of on the next reload.
    const unsubscribe = subscribeVoiceMediaPolicy((published, policy) => {
      if (published !== tenantId || controller.signal.aborted) return;
      apply(policy);
    });
    // A Computer that reconnects after Linger starts reports its local speech
    // here, so the engine loads without waiting for a voice click.
    const unsubscribeSignals = events.subscribeSignals((signal) => {
      if (controller.signal.aborted || !changesVoicePolicy(signal, tenantId))
        return;
      if (pending) {
        stale = true;
        return;
      }
      failures = 0;
      void attempt();
    });
    void attempt();
    return () => {
      unsubscribe();
      unsubscribeSignals();
      controller.abort();
      if (retryRef.current === retry) retryRef.current = undefined;
    };
  }, [client, events, tenantId, onChange]);
  return (
    <Suspense fallback={null}>
      {engine ? (
        <LiveKitProvider
          tenantId={tenantId}
          activeRoomId={engine.active_room_id}
          initialSpeechProvider={engine.active_speech_provider}
        >
          <VoiceContextBridge onChange={onChange} />
        </LiveKitProvider>
      ) : null}
    </Suspense>
  );
}

async function readVoiceBackend(
  client: TeamHubClient,
  tenantId: string,
  requests: VoiceRequestScope,
  signal: AbortSignal,
) {
  const policy = await requests.run(
    (requestSignal) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/voice-media-policy", {
          params: { path: { tenantId } },
          signal: requestSignal,
        }),
      ),
    signal,
  );
  signal.throwIfAborted();
  return policy;
}
