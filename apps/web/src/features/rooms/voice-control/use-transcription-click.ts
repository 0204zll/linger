import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useOptionalTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";

import {
  resolveLocalSpeechPolicy,
  transcriptionReady,
} from "./local-speech-policy-wait";

/**
 * A Meetings or dictation click whose policy offers no transcription. Right
 * after Linger starts that can mean the Computer has not reported its local
 * speech yet, so `resolve` reads the policy again and waits for a saved local
 * choice before calling `onKeyNeeded`.
 */
export function useTranscriptionClick(
  tenantId: string,
  handlers: { onReady: () => void; onKeyNeeded: () => void },
) {
  const runtime = useOptionalTeamHubRuntime();
  const [waitingForLocal, setWaitingForLocal] = useState(false);
  const waiting = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => waiting.current?.abort(), []);
  const latest = useRef(handlers);
  useLayoutEffect(() => {
    latest.current = handlers;
  });

  function resolve() {
    if (!runtime) {
      latest.current.onKeyNeeded();
      return;
    }
    if (waiting.current) return;
    const wait = new AbortController();
    waiting.current = wait;
    void resolveLocalSpeechPolicy({
      client: runtime.client,
      tenantId,
      ready: transcriptionReady,
      signal: wait.signal,
      onWaitingForLocalSpeech: () => setWaitingForLocal(true),
    })
      .then(
        (fresh) => {
          if (wait.signal.aborted) return;
          if (fresh && transcriptionReady(fresh)) latest.current.onReady();
          else latest.current.onKeyNeeded();
        },
        () => {
          if (!wait.signal.aborted) latest.current.onKeyNeeded();
        },
      )
      .finally(() => {
        if (waiting.current !== wait) return;
        waiting.current = undefined;
        setWaitingForLocal(false);
      });
  }

  return { resolve, waitingForLocal };
}
