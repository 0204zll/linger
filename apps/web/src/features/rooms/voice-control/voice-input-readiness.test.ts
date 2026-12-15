import { fetchDouble } from "@/features/teamhub/teamhub-client-test-support";
import { describe, expect, it, vi } from "vitest";
import { waitForVoiceInputReady } from "./voice-input-readiness";
import {
  VoiceAsrFailureError,
  type VoiceAsrFailure,
} from "./voice-asr-failure";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import { createHttpTeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";

describe("voice input readiness", () => {
  it("coalesces hints during a read, then keeps polling until TeamHub confirms the generation", async () => {
    vi.useFakeTimers();
    try {
      const read = vi
        .fn()
        .mockImplementationOnce(async () => {
          await new Promise((resolve) => setTimeout(resolve, 50));
          return { input_ready_generation: 0 };
        })
        .mockResolvedValueOnce({ input_ready_generation: 1 })
        .mockResolvedValue({ input_ready_generation: 2 });
      const unsubscribe = vi.fn();
      let hint!: () => void;
      const pending = waitForVoiceInputReady(read, 2, () => true, 5_000, {
        subscribeInput(observer) {
          hint = observer.onReady;
          return unsubscribe;
        },
      });
      hint();
      hint();
      await vi.advanceTimersByTimeAsync(49);
      expect(read).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(2);
      hint();
      await vi.advanceTimersByTimeAsync(199);
      expect(read).toHaveBeenCalledTimes(2);
      expect(unsubscribe).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(read).toHaveBeenCalledTimes(3);
      expect(unsubscribe).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the retry delay when a ready hint arrives during rate limiting", async () => {
    vi.useFakeTimers();
    try {
      const read = vi
        .fn()
        .mockRejectedValueOnce(
          new TeamHubError({
            status: 429,
            code: "RATE_LIMITED",
            message: "retry later",
          }),
        )
        .mockResolvedValue({ input_ready_generation: 1 });
      let hint!: () => void;
      const pending = waitForVoiceInputReady(read, 1, () => true, 5_000, {
        subscribeInput(observer) {
          hint = observer.onReady;
          return () => undefined;
        },
      });
      await vi.advanceTimersByTimeAsync(50);
      hint();
      await vi.advanceTimersByTimeAsync(149);
      expect(read).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a hanging HTTP read within the remaining total budget", async () => {
    vi.useFakeTimers();
    let attempt: AbortSignal | undefined;
    const fetchRequest = vi.fn<typeof fetch>(async (_input, options) => {
      const signal = options?.signal;
      if (!signal) throw new Error("Missing readiness request signal");
      attempt = signal;
      return new Promise<Response>((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
      });
    });
    const client = createHttpTeamHubClient({
      baseUrl: "http://voice.test",
      fetchRequest: fetchDouble((url, init) => fetchRequest(url, init)),
    });
    try {
      const result = expect(
        waitForVoiceInputReady(
          (signal) =>
            teamHubData(
              client.api.GET("/v0/voice-sessions/{voiceSessionId}", {
                params: { path: { voiceSessionId: "voice" } },
                signal,
              }),
            ),
          1,
          () => true,
          400,
        ),
      ).rejects.toThrow("did not become ready");
      await vi.advanceTimersByTimeAsync(400);
      await result;
      expect(attempt?.aborted).toBe(true);
      expect(fetchRequest).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers from transport and temporary provider errors while waiting", async () => {
    vi.useFakeTimers();
    try {
      const read = vi
        .fn()
        .mockRejectedValueOnce(new TeamHubTransportError("network interrupted"))
        .mockRejectedValueOnce(
          new TeamHubError({
            status: 502,
            code: "DEPENDENCY_UNAVAILABLE",
            message: "provider restarting",
          }),
        )
        .mockResolvedValue({ input_ready_generation: 2 });
      const result = waitForVoiceInputReady(read, 2, () => true).then(
        () => true,
        (error) => error,
      );
      await vi.advanceTimersByTimeAsync(400);
      expect(await result).toBe(true);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry rejected Room access", async () => {
    const error = new TeamHubError({
      status: 403,
      code: "FORBIDDEN",
      message: "membership revoked",
    });
    const read = vi.fn().mockRejectedValue(error);
    await expect(waitForVoiceInputReady(read, 2, () => true)).rejects.toBe(
      error,
    );
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("waits for the current publisher instead of accepting an older consumer", async () => {
    vi.useFakeTimers();
    const read = vi
      .fn()
      .mockResolvedValueOnce({ input_ready_generation: 1 })
      .mockResolvedValue({ input_ready_generation: 2 });
    try {
      const result = waitForVoiceInputReady(read, 2, () => true);
      await vi.advanceTimersByTimeAsync(200);
      await result;
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not enable a superseded connection after a late response", async () => {
    let current = true;
    const read = async () => {
      current = false;
      return { input_ready_generation: 1 };
    };
    await expect(
      waitForVoiceInputReady(read, 1, () => current),
    ).rejects.toThrow("superseded");
  });

  it("bounds a consumer that never becomes ready", async () => {
    vi.useFakeTimers();
    try {
      const result = expect(
        waitForVoiceInputReady(
          async () => ({ input_ready_generation: 0 }),
          1,
          () => true,
          400,
        ),
      ).rejects.toThrow("did not become ready");
      await vi.advanceTimersByTimeAsync(400);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails fast immediately when the LiveKit agent reports a terminal ASR failure", async () => {
    vi.useFakeTimers();
    try {
      let notify!: (failure: VoiceAsrFailure | undefined) => void;
      let readAborted = false;
      const read = vi.fn(
        (signal: AbortSignal) =>
          new Promise<{ input_ready_generation: number }>(
            (_resolve, reject) => {
              signal.addEventListener(
                "abort",
                () => {
                  readAborted = true;
                  reject(new DOMException("Aborted", "AbortError"));
                },
                { once: true },
              );
            },
          ),
      );
      const pending = waitForVoiceInputReady(read, 2, () => true, 30_000, {
        subscribeInput: (observer) => {
          notify = observer.onFailure;
          return () => undefined;
        },
      }).catch((error: unknown) => error);
      notify({ code: "asr_balance_exhausted", terminal: true });
      const error = await pending;
      expect(error).toBeInstanceOf(VoiceAsrFailureError);
      expect((error as VoiceAsrFailureError).code).toBe(
        "asr_balance_exhausted",
      );
      expect((error as VoiceAsrFailureError).message).toMatch(/Soniox balance/);
      expect(readAborted).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails fast when TeamHub reports a terminal runtime ASR failure on the session", async () => {
    const onAsrFailure = vi.fn();
    const read = vi.fn(async () => ({
      input_ready_generation: 0,
      runtime_failure_code: "asr_auth_rejected",
      runtime_failure_terminal: true,
    }));
    const error = await waitForVoiceInputReady(read, 2, () => true, 30_000, {
      onAsrFailure,
    }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(VoiceAsrFailureError);
    expect((error as VoiceAsrFailureError).code).toBe("asr_auth_rejected");
    expect((error as VoiceAsrFailureError).message).toMatch(/API key/);
    expect(onAsrFailure).toHaveBeenCalledWith({
      code: "asr_auth_rejected",
      terminal: true,
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("surfaces a non-terminal network failure and clears it if readiness recovers", async () => {
    vi.useFakeTimers();
    try {
      const onAsrFailure = vi.fn();
      const read = vi
        .fn()
        .mockResolvedValueOnce({
          input_ready_generation: 0,
          runtime_failure_code: "network_timeout",
          runtime_failure_terminal: false,
        })
        .mockResolvedValue({ input_ready_generation: 2 });
      const pending = waitForVoiceInputReady(read, 2, () => true, 5_000, {
        onAsrFailure,
      });
      await vi.advanceTimersByTimeAsync(200);
      await expect(pending).resolves.toBeUndefined();
      expect(onAsrFailure).toHaveBeenNthCalledWith(1, {
        code: "network_timeout",
        terminal: false,
      });
      expect(onAsrFailure).toHaveBeenNthCalledWith(2, undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("distinguishes an unresolved ASR network failure from a worker-not-joined timeout", async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn(async () => ({
        input_ready_generation: 0,
        runtime_failure_code: "network_timeout",
        runtime_failure_terminal: false,
      }));
      const pending = waitForVoiceInputReady(read, 2, () => true, 400).catch(
        (cause: unknown) => cause,
      );
      await vi.advanceTimersByTimeAsync(400);
      const error = await pending;
      expect(error).toBeInstanceOf(VoiceAsrFailureError);
      expect((error as VoiceAsrFailureError).code).toBe("network_timeout");
      expect((error as VoiceAsrFailureError).message).toMatch(
        /Cannot reach the speech service/,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers when an open reused or reconnecting session carries a stale last_failure_code", async () => {
    vi.useFakeTimers();
    try {
      const onAsrFailure = vi.fn();
      const read = vi
        .fn()
        .mockResolvedValueOnce({
          status: "reconnecting" as const,
          input_ready_generation: 0,
          last_failure_code: "provider_unavailable",
        })
        .mockResolvedValueOnce({
          status: "reconnecting" as const,
          input_ready_generation: 0,
          last_failure_code: "runtime_dispatch_unavailable",
        })
        .mockResolvedValue({
          status: "connected" as const,
          input_ready_generation: 2,
        });
      const pending = waitForVoiceInputReady(read, 2, () => true, 5_000, {
        onAsrFailure,
      });
      await vi.advanceTimersByTimeAsync(400);
      await expect(pending).resolves.toBeUndefined();
      expect(read).toHaveBeenCalledTimes(3);
      expect(onAsrFailure).toHaveBeenNthCalledWith(1, {
        code: "provider_unavailable",
        terminal: false,
      });
      expect(onAsrFailure).toHaveBeenNthCalledWith(2, {
        code: "runtime_dispatch_unavailable",
        terminal: false,
      });
      expect(onAsrFailure).toHaveBeenNthCalledWith(3, undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("surfaces unresolved runtime_dispatch_unavailable on timeout while tolerating publisher_absent and failing fast on closing sessions", async () => {
    vi.useFakeTimers();
    try {
      const readTimeout = vi
        .fn()
        .mockResolvedValueOnce({
          status: "reconnecting" as const,
          input_ready_generation: 0,
          last_failure_code: "publisher_absent",
        })
        .mockResolvedValue({
          status: "reconnecting" as const,
          input_ready_generation: 0,
          last_failure_code: "runtime_dispatch_unavailable",
        });
      const pending = waitForVoiceInputReady(
        readTimeout,
        2,
        () => true,
        400,
      ).catch((cause: unknown) => cause);
      await vi.advanceTimersByTimeAsync(400);
      const timeoutError = await pending;
      expect(timeoutError).toBeInstanceOf(VoiceAsrFailureError);
      expect((timeoutError as VoiceAsrFailureError).code).toBe(
        "runtime_dispatch_unavailable",
      );
      expect((timeoutError as VoiceAsrFailureError).terminal).toBe(false);

      for (const status of ["closing", "closed"] as const) {
        const onAsrFailure = vi.fn();
        const readClosed = vi.fn(async () => ({
          status,
          input_ready_generation: 0,
          last_failure_code: "membership_revoked",
        }));
        const closedError = await waitForVoiceInputReady(
          readClosed,
          2,
          () => true,
          5_000,
          { onAsrFailure },
        ).catch((cause: unknown) => cause);
        expect(closedError).toBeInstanceOf(Error);
        expect(closedError).not.toBeInstanceOf(VoiceAsrFailureError);
        expect((closedError as Error).message).toContain("membership_revoked");
        expect(onAsrFailure).not.toHaveBeenCalled();
        expect(readClosed).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors explicit terminal: false on recoverable local_asr_model_* retries while still aborting when terminal is true or absent", async () => {
    vi.useFakeTimers();
    try {
      let notify!: (failure: VoiceAsrFailure | undefined) => void;
      const onAsrFailure = vi.fn();
      const readRecoverable = vi
        .fn()
        .mockResolvedValueOnce({
          input_ready_generation: 0,
          runtime_failure_code: "local_asr_model_sidecar_http_500",
          runtime_failure_terminal: false,
        })
        .mockResolvedValue({
          input_ready_generation: 2,
        });
      const pending = waitForVoiceInputReady(
        readRecoverable,
        2,
        () => true,
        5_000,
        {
          getAsrFailure: () => ({
            code: "local_asr_model_sidecar_http_500",
            terminal: false,
          }),
          subscribeInput: (observer) => {
            notify = observer.onFailure;
            return () => undefined;
          },
          onAsrFailure,
        },
      );
      notify({
        code: "local_asr_model_sidecar_http_500",
        terminal: false,
      });
      await vi.advanceTimersByTimeAsync(200);
      await expect(pending).resolves.toBeUndefined();
      expect(onAsrFailure).toHaveBeenNthCalledWith(1, {
        code: "local_asr_model_sidecar_http_500",
        terminal: false,
      });
      expect(onAsrFailure).toHaveBeenNthCalledWith(2, undefined);

      // Explicit terminal: true aborts immediately.
      const explicitTerminal = await waitForVoiceInputReady(
        async () => ({
          input_ready_generation: 0,
          runtime_failure_code: "local_asr_model_sidecar_http_500",
          runtime_failure_terminal: true,
        }),
        2,
        () => true,
        5_000,
      ).catch((cause: unknown) => cause);
      expect(explicitTerminal).toBeInstanceOf(VoiceAsrFailureError);
      expect((explicitTerminal as VoiceAsrFailureError).terminal).toBe(true);

      // Absent runtime_failure_terminal falls back to isTerminalVoiceAsrFailureCode.
      const absentTerminal = await waitForVoiceInputReady(
        async () => ({
          input_ready_generation: 0,
          runtime_failure_code: "local_asr_model_sidecar_http_500",
        }),
        2,
        () => true,
        5_000,
      ).catch((cause: unknown) => cause);
      expect(absentTerminal).toBeInstanceOf(VoiceAsrFailureError);
      expect((absentTerminal as VoiceAsrFailureError).terminal).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
