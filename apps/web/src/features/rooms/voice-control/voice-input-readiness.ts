import type { TeamHubVoiceSession } from "@/features/teamhub/teamhub-types";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { waitForVoiceDelay } from "@/features/teamhub/voice-request-scope";
import { translate } from "@/i18n/language";

import { recordingMessages as m } from "./recording.messages";
import {
  describeVoiceAsrFailure,
  resolveVoiceAsrFailureTerminal,
  VoiceAsrFailureError,
  type VoiceAsrFailure,
} from "./voice-asr-failure";

export type VoiceReadinessSession = Pick<
  TeamHubVoiceSession,
  "input_ready_generation"
> &
  Partial<
    Pick<
      TeamHubVoiceSession,
      | "last_failure_code"
      | "runtime_failure_code"
      | "runtime_failure_terminal"
      | "status"
    >
  >;

export interface VoiceInputObserver {
  onFailure(failure: VoiceAsrFailure | undefined): void;
  onReady(): void;
}

export interface VoiceInputReadinessOptions {
  /** Live ASR failure observed directly from the LiveKit agent participant. */
  readonly getAsrFailure?: () => VoiceAsrFailure | undefined;
  readonly subscribeInput?: (observer: VoiceInputObserver) => () => void;
  /** Notified when TeamHub reports or clears a live runtime failure on the session. */
  readonly onAsrFailure?: (failure: VoiceAsrFailure | undefined) => void;
}

function terminalAsrFailureError(failure: VoiceAsrFailure | undefined) {
  if (!failure?.terminal) return undefined;
  return new VoiceAsrFailureError(failure.code, true);
}

export async function waitForVoiceInputReady(
  read: (signal: AbortSignal) => Promise<VoiceReadinessSession>,
  generation: number,
  isCurrent: () => boolean,
  timeoutMs = 30_000,
  options?: VoiceInputReadinessOptions,
) {
  let lastAsrFailure = options?.getAsrFailure?.();
  const initialTerminal = terminalAsrFailureError(lastAsrFailure);
  if (initialTerminal) throw initialTerminal;

  const terminalController = new AbortController();
  const terminalState: { error?: VoiceAsrFailureError } = {};
  const throwIfTerminal = () => {
    if (terminalState.error) throw terminalState.error;
  };
  // A matching LiveKit hint can interrupt one polling delay, including the
  // next one if a read is in flight. Only TeamHub can confirm readiness.
  const readyHint = new AbortController();
  let delaySignal = AbortSignal.any([
    terminalController.signal,
    readyHint.signal,
  ]);
  const unsubscribe = options?.subscribeInput?.({
    onReady: () => readyHint.abort(),
    onFailure(failure) {
      lastAsrFailure = failure;
      const fatal = terminalAsrFailureError(failure);
      if (fatal && !terminalState.error) {
        terminalState.error = fatal;
        terminalController.abort(fatal);
      }
    },
  });

  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      throwIfTerminal();
      if (!isCurrent())
        throw new Error("Voice input connection was superseded");
      const attempt = new AbortController();
      const abortOnTerminal = () => attempt.abort(terminalState.error);
      terminalController.signal.addEventListener("abort", abortOnTerminal, {
        once: true,
      });
      const timer = setTimeout(
        () => attempt.abort(),
        Math.min(5_000, deadline - Date.now()),
      );
      let session: VoiceReadinessSession | undefined;
      try {
        session = await read(attempt.signal);
      } catch (error) {
        throwIfTerminal();
        if (
          !attempt.signal.aborted &&
          !(error instanceof TeamHubTransportError) &&
          !(
            error instanceof TeamHubError &&
            (error.status === 429 || error.status >= 500)
          )
        )
          throw error;
      } finally {
        clearTimeout(timer);
        terminalController.signal.removeEventListener("abort", abortOnTerminal);
      }
      throwIfTerminal();
      if (!isCurrent())
        throw new Error("Voice input connection was superseded");
      if (session?.input_ready_generation === generation) {
        options?.onAsrFailure?.(undefined);
        return;
      }
      if (session?.status === "closed" || session?.status === "closing") {
        const code = session.last_failure_code ?? "unknown";
        throw new Error(describeVoiceAsrFailure(code, translate));
      }
      if (session?.runtime_failure_code) {
        const runtimeFailure: VoiceAsrFailure = {
          code: session.runtime_failure_code,
          terminal: resolveVoiceAsrFailureTerminal(
            session.runtime_failure_code,
            session.runtime_failure_terminal,
          ),
        };
        lastAsrFailure = runtimeFailure;
        options?.onAsrFailure?.(runtimeFailure);
        if (runtimeFailure.terminal) {
          throw new VoiceAsrFailureError(runtimeFailure.code, true);
        }
      } else if (
        session?.last_failure_code &&
        session.last_failure_code !== "publisher_absent"
      ) {
        // An open session can carry a stale transient last_failure_code from an
        // earlier outage or reconnect; record it as non-terminal so readiness
        // still recovers once the runtime becomes ready, while surfacing the
        // code if readiness times out.
        const failure: VoiceAsrFailure = {
          code: session.last_failure_code,
          terminal: false,
        };
        lastAsrFailure = failure;
        options?.onAsrFailure?.(failure);
      }
      const roomFailure = options?.getAsrFailure?.();
      if (roomFailure) {
        lastAsrFailure = roomFailure;
        const fatal = terminalAsrFailureError(roomFailure);
        if (fatal) throw fatal;
      }
      if (Date.now() >= deadline) break;
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        // Preserve the retry delay for transport errors and rate limits.
        await waitForVoiceDelay(
          Math.min(200, remaining),
          session ? delaySignal : terminalController.signal,
        );
        if (readyHint.signal.aborted) delaySignal = terminalController.signal;
      }
    }
    throwIfTerminal();
    const observed = options?.getAsrFailure?.() ?? lastAsrFailure;
    if (observed) {
      throw new VoiceAsrFailureError(observed.code, observed.terminal);
    }
    throw new Error(translate(m.inputNotReady));
  } finally {
    unsubscribe?.();
  }
}
