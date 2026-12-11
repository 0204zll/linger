import {
  advancePendingCard,
  channelIdempotencyKey,
  channelText,
  matchQuotedRoomMessage,
  parseNumberedAnswer,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import type {
  ChannelAdapter,
  ChannelProvider,
  InboundChannelMessage,
} from "./adapter.js";
import {
  deliverChannelEvent,
  sendTextWithRetry,
  type OutboundRunnerState,
} from "./outbound-delivery.js";
import {
  bindingFingerprint,
  parsePendingCardState,
} from "./pending-card-codec.js";
import {
  assertSafeWeChatUrl,
  WeChatClawBotAdapter,
} from "./providers/wechat-ilink.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
} from "./teamhub-client.js";

const RECONCILE_POLL_MS = 60_000;
const OUTBOUND_POLL_MS = 20_000;
const MAX_INBOUND_ATTACHMENTS = 5;
const MAX_HANDLED_CARD_IDS = 100;

export type AdapterFactory = (
  binding: InternalIMChannelBinding,
) => ChannelAdapter | undefined;

interface ActiveRunner extends OutboundRunnerState {
  readonly fingerprint: string;
  readonly controller: AbortController;
  readonly done: Promise<void>;
  readonly handledCardExternalIds: Set<string>;
  persistedOutboundRoomId: string | undefined;
  inboundChain: Promise<unknown>;
  drainPromise: Promise<void> | undefined;
  drainQueued: boolean;
}

function resolveInitialBindingRoomState(binding: InternalIMChannelBinding): {
  readonly roomId: string | undefined;
  readonly outboundSeq: number;
  readonly pendingCard: PendingCardState | undefined;
} {
  const switchedFromPersistedOutbound = Boolean(
    binding.another_me_room_id &&
    binding.outbound_room_id &&
    binding.another_me_room_id !== binding.outbound_room_id,
  );
  return {
    roomId: binding.another_me_room_id || binding.outbound_room_id,
    outboundSeq: switchedFromPersistedOutbound ? 0 : binding.outbound_room_seq,
    pendingCard: switchedFromPersistedOutbound
      ? undefined
      : parsePendingCardState(binding.pending_card),
  };
}

export interface ChannelSupervisorOptions {
  readonly teamHub: ChannelsTeamHubClient;
  readonly logger: JsonLogger;
  readonly createAdapter?: AdapterFactory;
  readonly reconcileIntervalMs?: number;
  readonly outboundIntervalMs?: number;
}

function defaultAdapterFactory(logger: JsonLogger): AdapterFactory {
  return (binding: InternalIMChannelBinding): ChannelAdapter | undefined => {
    if (binding.provider === "wechat") {
      const botToken =
        typeof binding.credentials.bot_token === "string"
          ? binding.credentials.bot_token.trim()
          : "";
      if (!botToken) return undefined;
      const rawBaseUrl =
        typeof binding.credentials.base_url === "string"
          ? binding.credentials.base_url.trim()
          : undefined;
      let baseUrl: string | undefined;
      if (rawBaseUrl) {
        try {
          baseUrl = assertSafeWeChatUrl(rawBaseUrl);
        } catch (err) {
          logger.log("warn", "channels.wechat_untrusted_stored_base_url", {
            binding_id: binding.id,
            error: String(err),
          });
          return undefined;
        }
      }
      const remoteUserId =
        typeof binding.config.remote_user_id === "string"
          ? binding.config.remote_user_id.trim()
          : undefined;
      const cooldownMs = binding.cooldown_until
        ? Date.parse(binding.cooldown_until)
        : 0;
      return new WeChatClawBotAdapter({
        bindingId: binding.id,
        botToken,
        ...(baseUrl ? { baseUrl } : {}),
        ...(remoteUserId ? { remoteUserId } : {}),
        initialState: binding.adapter_state,
        ...(Number.isFinite(cooldownMs) && cooldownMs > Date.now()
          ? { initialCooldownUntilMs: cooldownMs }
          : {}),
        logger,
      });
    }
    return undefined;
  };
}

/**
 * Supervises one active protocol adapter per enabled IM channel binding.
 * Reconciles bindings from TeamHub, bridges inbound messages and interactive
 * question/approval cards using the shared channel-bridge state machine, and
 * drains Another Me Channel Room outbound events without storing local state on disk.
 */
export class ChannelSupervisor {
  readonly #teamHub: ChannelsTeamHubClient;
  readonly #logger: JsonLogger;
  readonly #createAdapter: AdapterFactory;
  readonly #reconcileIntervalMs: number;
  readonly #outboundIntervalMs: number;
  readonly #runners = new Map<string, ActiveRunner>();

  #reconcileInFlight: Promise<number> | undefined;
  #reconcileQueued = false;
  #reconcileTimer: ReturnType<typeof setInterval> | undefined;
  #outboundTimer: ReturnType<typeof setInterval> | undefined;
  #stopped = false;
  #stopPromise: Promise<void> | undefined;

  constructor(options: ChannelSupervisorOptions) {
    this.#teamHub = options.teamHub;
    this.#logger = options.logger;
    this.#createAdapter =
      options.createAdapter ?? defaultAdapterFactory(options.logger);
    this.#reconcileIntervalMs =
      options.reconcileIntervalMs ?? RECONCILE_POLL_MS;
    this.#outboundIntervalMs = options.outboundIntervalMs ?? OUTBOUND_POLL_MS;
  }

  startBackgroundLoops(): void {
    if (this.#stopped) return;
    this.#reconcileBestEffort();
    this.#reconcileTimer = setInterval(() => {
      this.#reconcileBestEffort();
    }, this.#reconcileIntervalMs);
    this.#reconcileTimer.unref();

    this.#outboundTimer = setInterval(() => {
      for (const runner of this.#runners.values()) {
        void this.#drainOutbound(runner);
      }
    }, this.#outboundIntervalMs);
    this.#outboundTimer.unref();
  }

  activeCount(): number {
    return this.#runners.size;
  }

  #reconcileBestEffort(): void {
    void this.reconcile().catch((err) => {
      if (!this.#stopped) {
        this.#logger.log("error", "channels.reconcile_failed", {
          error: String(err),
        });
      }
    });
  }

  async reconcile(): Promise<number> {
    if (this.#stopped) return 0;
    if (this.#reconcileInFlight) {
      this.#reconcileQueued = true;
      return this.#reconcileInFlight;
    }
    const run = this.#reconcileLoop().finally(() => {
      this.#reconcileInFlight = undefined;
    });
    this.#reconcileInFlight = run;
    return run;
  }

  wakeRoom(roomId: string): void {
    if (this.#stopped) return;
    let matched = false;
    for (const runner of this.#runners.values()) {
      if (!runner.roomId || runner.roomId === roomId) {
        matched = true;
        void this.#drainOutbound(runner);
      }
    }
    if (!matched) {
      // A recreated Another Me (or a binding whose runner has not started yet)
      // may emit events before the periodic reconcile runs.
      this.#reconcileBestEffort();
    }
  }

  stop(): Promise<void> {
    if (this.#stopPromise) return this.#stopPromise;
    this.#stopped = true;
    this.#reconcileQueued = false;
    if (this.#reconcileTimer) {
      clearInterval(this.#reconcileTimer);
      this.#reconcileTimer = undefined;
    }
    if (this.#outboundTimer) {
      clearInterval(this.#outboundTimer);
      this.#outboundTimer = undefined;
    }
    const runners = [...this.#runners.values()];
    this.#runners.clear();
    for (const runner of runners) {
      runner.controller.abort();
    }
    const pending: Array<Promise<unknown>> = runners.flatMap((runner) =>
      runner.drainPromise
        ? [runner.done, runner.inboundChain, runner.drainPromise]
        : [runner.done, runner.inboundChain],
    );
    if (this.#reconcileInFlight) {
      pending.push(this.#reconcileInFlight);
    }
    this.#stopPromise = Promise.allSettled(pending).then(() => undefined);
    return this.#stopPromise;
  }

  async #reconcileLoop(): Promise<number> {
    let count: number;
    do {
      this.#reconcileQueued = false;
      count = await this.#reconcileOnce();
    } while (this.#reconcileQueued && !this.#stopped);
    return count;
  }

  async #reconcileOnce(): Promise<number> {
    const bindings = await this.#teamHub.listEnabledBindings();
    if (!bindings) return this.#runners.size;
    if (this.#stopped) return 0;

    const wanted = new Map<string, InternalIMChannelBinding>();
    for (const binding of bindings) {
      if (binding.enabled) {
        wanted.set(binding.id, binding);
      }
    }

    // Stop runners whose binding disappeared or changed credentials.
    const toStop: ActiveRunner[] = [];
    for (const [id, runner] of this.#runners) {
      const next = wanted.get(id);
      if (!next || bindingFingerprint(next) !== runner.fingerprint) {
        this.#runners.delete(id);
        runner.controller.abort();
        toStop.push(runner);
      } else {
        const nextRoomId = next.another_me_room_id || next.outbound_room_id;
        const roomSwitched =
          Boolean(nextRoomId && runner.roomId) && nextRoomId !== runner.roomId;
        runner.persistedOutboundRoomId = next.outbound_room_id;
        if (roomSwitched) {
          const hasMatchingPersistedWatermark =
            next.outbound_room_id === nextRoomId;
          runner.roomId = nextRoomId;
          runner.outboundSeq = hasMatchingPersistedWatermark
            ? next.outbound_room_seq
            : 0;
          runner.pendingCard = hasMatchingPersistedWatermark
            ? parsePendingCardState(next.pending_card)
            : undefined;
          runner.anotherMeActorId = next.another_me_actor_id;
          runner.humanActorId = next.human_actor_id;
          void this.#drainOutbound(runner);
        } else {
          if (
            (!nextRoomId || next.outbound_room_id === nextRoomId) &&
            next.outbound_room_seq > runner.outboundSeq
          ) {
            runner.outboundSeq = next.outbound_room_seq;
          }
          runner.roomId = nextRoomId;
          runner.anotherMeActorId = next.another_me_actor_id;
          runner.humanActorId = next.human_actor_id;
        }
      }
    }
    if (toStop.length > 0) {
      await Promise.allSettled(
        toStop.flatMap((runner) =>
          runner.drainPromise
            ? [runner.done, runner.inboundChain, runner.drainPromise]
            : [runner.done, runner.inboundChain],
        ),
      );
    }
    if (this.#stopped) return 0;

    // Start new runners for newly enabled bindings.
    for (const binding of wanted.values()) {
      if (this.#runners.has(binding.id)) continue;
      let adapter: ChannelAdapter | undefined;
      try {
        adapter = this.#createAdapter(binding);
      } catch (err) {
        this.#logger.log("warn", "channels.adapter_init_failed", {
          binding_id: binding.id,
          provider: binding.provider,
          error: String(err),
        });
        continue;
      }
      if (!adapter) {
        this.#logger.log("warn", "channels.adapter_unavailable", {
          binding_id: binding.id,
          provider: binding.provider,
        });
        continue;
      }
      this.#startRunner(binding, adapter);
    }
    return this.#runners.size;
  }

  #startRunner(
    binding: InternalIMChannelBinding,
    adapter: ChannelAdapter,
  ): void {
    const controller = new AbortController();
    const initialRoomState = resolveInitialBindingRoomState(binding);
    const runner: ActiveRunner = {
      bindingId: binding.id,
      fingerprint: bindingFingerprint(binding),
      adapter,
      controller,
      done: Promise.resolve(),
      roomId: initialRoomState.roomId,
      persistedOutboundRoomId: binding.outbound_room_id,
      anotherMeActorId: binding.another_me_actor_id,
      humanActorId: binding.human_actor_id,
      outboundSeq: initialRoomState.outboundSeq,
      pendingCard: initialRoomState.pendingCard,
      handledCardExternalIds: new Set<string>(),
      inboundChain: Promise.resolve(),
      drainPromise: undefined,
      drainQueued: false,
    };

    const done = adapter
      .start({
        signal: controller.signal,
        onInbound: (msg) => this.#enqueueInbound(runner, msg),
        onStatus: (update) =>
          this.#teamHub.reportStatus(runner.bindingId, {
            runtime_status: update.runtimeStatus,
            ...(update.errorCode === null
              ? { clear_error_code: true }
              : update.errorCode !== undefined
                ? { runtime_error_code: update.errorCode }
                : {}),
            ...(update.cooldownUntil === null
              ? { clear_cooldown: true }
              : update.cooldownUntil !== undefined
                ? { cooldown_until: update.cooldownUntil }
                : {}),
            ...(update.adapterStatePatch
              ? { adapter_state_patch: update.adapterStatePatch }
              : {}),
          }),
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          this.#logger.log("error", "channels.adapter_crashed", {
            binding_id: binding.id,
            provider: binding.provider,
            error: String(err),
          });
        }
      })
      .finally(() => {
        // Evict crashed/exited runners so the next reconcile restarts them.
        if (this.#runners.get(binding.id) === runner) {
          this.#runners.delete(binding.id);
        }
      });

    (runner as { done: Promise<void> }).done = done;
    this.#runners.set(binding.id, runner);
    void this.#drainOutbound(runner);
  }

  #enqueueInbound(
    runner: ActiveRunner,
    msg: InboundChannelMessage,
  ): Promise<boolean> {
    const run = runner.inboundChain.then(() =>
      this.#handleInbound(runner, msg),
    );
    runner.inboundChain = run.catch(() => undefined);
    return run;
  }

  async #handleInbound(
    runner: ActiveRunner,
    msg: InboundChannelMessage,
  ): Promise<boolean> {
    if (runner.handledCardExternalIds.has(msg.externalId)) {
      return false;
    }
    const trimmedText = msg.text.trim();
    const hasAttachments = Boolean(
      msg.attachments && msg.attachments.length > 0,
    );
    const hasQuote = Boolean(
      (msg.contextMessageIds && msg.contextMessageIds.length > 0) ||
      msg.quotedText?.trim(),
    );

    // Handle active pending question/approval cards through the single shared
    // channel-bridge state machine before falling back to normal chat ingest.
    if (trimmedText && !hasAttachments && !hasQuote && runner.pendingCard) {
      const cardResult = await this.#tryHandlePendingCardReply(
        runner,
        msg.externalId,
        trimmedText,
        msg.adapterStatePatch,
      );
      if (cardResult.handled) return cardResult.patchPersisted;
    }

    const attachmentUploadIds: string[] = [];
    if (hasAttachments && this.#teamHub.uploadAttachment) {
      let hadRetryableUploadFailure = false;
      const limit = Math.min(msg.attachments!.length, MAX_INBOUND_ATTACHMENTS);
      for (let index = 0; index < limit; index += 1) {
        const attachment = msg.attachments![index]!;
        const upload = await this.#teamHub.uploadAttachment(runner.bindingId, {
          idempotencyKey: channelIdempotencyKey(
            `${runner.adapter.provider}-att`,
            `${msg.externalId}:${String(index)}`,
          ),
          filename: attachment.filename,
          ...(attachment.mediaType ? { mediaType: attachment.mediaType } : {}),
          bytes: attachment.bytes,
        });
        if (upload.ok) {
          attachmentUploadIds.push(upload.value);
        } else if (upload.retryable) {
          hadRetryableUploadFailure = true;
        } else {
          this.#logger.log("warn", "channels.inbound_attachment_rejected", {
            binding_id: runner.bindingId,
            external_id: msg.externalId,
            filename: attachment.filename,
            status: upload.status,
          });
        }
      }
      if (hadRetryableUploadFailure) {
        // Retry the whole message rather than dropping attachments on transient 5xx.
        throw new Error("Failed to upload inbound channel attachments");
      }
      if (!trimmedText && attachmentUploadIds.length === 0) {
        return false;
      }
    }
    if (!trimmedText && attachmentUploadIds.length === 0) return false;

    let contextMessageIds = msg.contextMessageIds
      ? [...msg.contextMessageIds]
      : undefined;
    if (
      (!contextMessageIds || contextMessageIds.length === 0) &&
      msg.quotedText?.trim() &&
      this.#teamHub.listRecentMessages
    ) {
      const recent = await this.#teamHub.listRecentMessages(
        runner.bindingId,
        50,
      );
      if (recent && recent.length > 0) {
        const matched = matchQuotedRoomMessage(recent, msg.quotedText);
        if (matched) contextMessageIds = [matched];
      }
    }

    const ingest = await this.#teamHub.ingestInbound(runner.bindingId, {
      external_id: msg.externalId,
      sender_external_id: msg.senderExternalId,
      ...(msg.text ? { text: msg.text } : {}),
      ...(attachmentUploadIds.length > 0
        ? { attachment_upload_ids: attachmentUploadIds }
        : {}),
      ...(contextMessageIds && contextMessageIds.length > 0
        ? { context_message_ids: contextMessageIds }
        : {}),
      ...(msg.adapterStatePatch
        ? { adapter_state_patch: msg.adapterStatePatch }
        : {}),
    });
    if (!ingest.ok) {
      if (ingest.retryable) {
        // Throw on transient failures so the adapter does not advance its cursor.
        throw new Error(
          `TeamHub inbound ingest failed (HTTP ${String(ingest.status)})`,
        );
      }
      // Permanent 4xx rejections (e.g. >50k-rune text or mismatched sender)
      // are logged and skipped so one bad message never poison-pills the cursor.
      this.#logger.log("warn", "channels.inbound_rejected", {
        binding_id: runner.bindingId,
        external_id: msg.externalId,
        status: ingest.status,
      });
      return false;
    }
    const response = ingest.value;
    if (response.room_id) {
      if (runner.roomId && runner.roomId !== response.room_id) {
        this.#resetRunnerForRoomSwitch(runner, response.room_id);
        void this.#drainOutbound(runner);
      } else {
        runner.roomId = response.room_id;
      }
    }
    if (response.message_id && runner.adapter.recordInboundMessageId) {
      const patch = runner.adapter.recordInboundMessageId(
        msg.externalId,
        response.message_id,
      );
      if (patch) {
        await this.#teamHub.reportStatus(runner.bindingId, {
          adapter_state_patch: patch,
        });
      }
    }
    if (response.kind === "no_another_me") {
      return this.#teamHub.reportStatus(runner.bindingId, {
        runtime_error_code: "NO_ANOTHER_ME",
        ...(msg.adapterStatePatch
          ? { adapter_state_patch: msg.adapterStatePatch }
          : {}),
      });
    }
    this.#setTypingBestEffort(runner, true);
    return true;
  }

  #rememberHandledCard(runner: ActiveRunner, externalId: string): void {
    runner.handledCardExternalIds.delete(externalId);
    runner.handledCardExternalIds.add(externalId);
    while (runner.handledCardExternalIds.size > MAX_HANDLED_CARD_IDS) {
      const oldest = runner.handledCardExternalIds.values().next().value;
      if (oldest === undefined) break;
      runner.handledCardExternalIds.delete(oldest);
    }
  }

  async #tryHandlePendingCardReply(
    runner: ActiveRunner,
    externalId: string,
    trimmedText: string,
    adapterStatePatch: Record<string, unknown> | undefined,
  ): Promise<{ readonly handled: boolean; readonly patchPersisted: boolean }> {
    const card: PendingCardState | undefined = runner.pendingCard;
    if (!card) return { handled: false, patchPersisted: false };
    if (
      card.kind === "question" &&
      (card.lastExternalId === externalId ||
        card.handledExternalIds?.includes(externalId))
    ) {
      this.#rememberHandledCard(runner, externalId);
      return { handled: true, patchPersisted: false };
    }
    const step = advancePendingCard(card, trimmedText);
    if (step.action === "passthrough") {
      return { handled: false, patchPersisted: false };
    }

    if (step.action === "next_question") {
      if (card.kind !== "question") {
        return { handled: false, patchPersisted: false };
      }
      if (this.#teamHub.checkDecisionOpen) {
        const openState = await this.#teamHub.checkDecisionOpen(
          runner.bindingId,
          card.decisionId,
        );
        if (openState === "error") {
          throw new Error("Could not check pending decision state");
        }
        if (openState === "closed") {
          if (runner.pendingCard?.decisionId === card.decisionId) {
            runner.pendingCard = undefined;
          }
          await this.#teamHub.reportStatus(runner.bindingId, {
            clear_pending_card: true,
            clear_pending_card_decision_id: card.decisionId,
          });
          // Fall through so stale multi-question cards never swallow real chat.
          return { handled: false, patchPersisted: false };
        }
      }

      if (
        runner.pendingCard?.decisionId !== card.decisionId ||
        runner.pendingCard.kind !== "question" ||
        runner.pendingCard.currentIndex !== card.currentIndex
      ) {
        // Card was superseded or cleared while checkDecisionOpen was in flight.
        return { handled: false, patchPersisted: false };
      }

      // Deliver the next question prompt BEFORE advancing currentIndex so a
      // failed send never leaves the user answering an unseen question.
      let sendPatch: Record<string, unknown> | undefined;
      for (const chunk of channelText(
        step.nextPrompt,
        runner.adapter.capabilities.maxTextChars,
      )) {
        const outcome = await sendTextWithRetry(
          runner,
          chunk,
          runner.outboundSeq,
        );
        if (!outcome.ok) {
          if (outcome.runtimeStatus) {
            await this.#teamHub.reportStatus(runner.bindingId, {
              runtime_status: outcome.runtimeStatus,
              runtime_error_code: outcome.errorCode,
              ...(outcome.cooldownSec
                ? {
                    cooldown_until: new Date(
                      Date.now() + outcome.cooldownSec * 1000,
                    ).toISOString(),
                  }
                : {}),
            });
          }
          throw new Error(
            `Failed to deliver next question prompt (${outcome.errorCode})`,
          );
        }
        if (outcome.adapterStatePatch) {
          sendPatch = { ...sendPatch, ...outcome.adapterStatePatch };
        }
      }

      if (
        runner.pendingCard?.decisionId !== card.decisionId ||
        runner.pendingCard.kind !== "question" ||
        runner.pendingCard.currentIndex !== card.currentIndex
      ) {
        this.#rememberHandledCard(runner, externalId);
        return { handled: true, patchPersisted: false };
      }

      const priorHandled =
        card.handledExternalIds ??
        (card.lastExternalId ? [card.lastExternalId] : []);
      const handledExternalIds = priorHandled.includes(externalId)
        ? priorHandled
        : [...priorHandled, externalId];
      const nextState = {
        ...step.nextState,
        lastExternalId: externalId,
        handledExternalIds,
      };
      const mergedPatch =
        adapterStatePatch || sendPatch
          ? { ...adapterStatePatch, ...sendPatch }
          : undefined;
      const saved = await this.#teamHub.reportStatus(runner.bindingId, {
        pending_card: nextState,
        touch_inbound: true,
        ...(mergedPatch ? { adapter_state_patch: mergedPatch } : {}),
      });
      if (!saved) {
        throw new Error("Could not persist pending question card progress");
      }
      if (
        runner.pendingCard?.decisionId === card.decisionId &&
        runner.pendingCard.kind === "question" &&
        runner.pendingCard.currentIndex === card.currentIndex
      ) {
        runner.pendingCard = nextState;
      } else if (runner.pendingCard === undefined) {
        await this.#teamHub.reportStatus(runner.bindingId, {
          clear_pending_card: true,
          clear_pending_card_decision_id: card.decisionId,
        });
      } else if (runner.pendingCard.decisionId !== card.decisionId) {
        await this.#teamHub.reportStatus(runner.bindingId, {
          pending_card: runner.pendingCard as unknown as Record<
            string,
            unknown
          >,
        });
      }
      this.#rememberHandledCard(runner, externalId);
      return { handled: true, patchPersisted: true };
    }

    if (!this.#teamHub.decideCard) {
      return { handled: false, patchPersisted: false };
    }
    const outcome =
      step.action === "submit_question"
        ? await this.#teamHub.decideCard(runner.bindingId, step.decisionId, {
            expected_version: step.version,
            decision: "submit",
            answers: step.answers,
          })
        : await this.#teamHub.decideCard(runner.bindingId, step.decisionId, {
            expected_version: step.version,
            decision: step.decision,
          });

    if (outcome === "error") {
      throw new Error("Could not submit pending card decision");
    }

    if (runner.pendingCard?.decisionId === step.decisionId) {
      runner.pendingCard = undefined;
    }

    if (outcome === "ok") {
      this.#rememberHandledCard(runner, externalId);
      const saved = await this.#teamHub.reportStatus(runner.bindingId, {
        touch_inbound: true,
        clear_pending_card: true,
        clear_pending_card_decision_id: step.decisionId,
        ...(adapterStatePatch
          ? { adapter_state_patch: adapterStatePatch }
          : {}),
      });
      this.#setTypingBestEffort(runner, true);
      return { handled: true, patchPersisted: saved };
    }

    if (outcome === "conflict" || outcome === "not_found") {
      await this.#teamHub.reportStatus(runner.bindingId, {
        clear_pending_card: true,
        clear_pending_card_decision_id: step.decisionId,
      });
      // If a user typed free-form text (or an out-of-range number like "2026")
      // while an old question card was already closed in Linger, deliver it as
      // a normal chat message instead of swallowing it.
      if (card.kind === "question") {
        const currentQuestion = card.questions[card.currentIndex];
        const isValidNumberedPick =
          currentQuestion !== undefined &&
          parseNumberedAnswer(
            trimmedText,
            currentQuestion.input,
            currentQuestion.options.length,
          ) !== undefined;
        if (!isValidNumberedPick) {
          return { handled: false, patchPersisted: false };
        }
      }
      this.#rememberHandledCard(runner, externalId);
      await this.#sendNotice(
        runner,
        "That prompt was already answered or changed in Linger.",
      );
      return { handled: true, patchPersisted: false };
    }

    // forbidden or invalid
    this.#rememberHandledCard(runner, externalId);
    await this.#teamHub.reportStatus(runner.bindingId, {
      clear_pending_card: true,
      clear_pending_card_decision_id: step.decisionId,
    });
    await this.#sendNotice(
      runner,
      "Please open Linger to complete this prompt.",
    );
    return { handled: true, patchPersisted: false };
  }

  async #sendNotice(runner: ActiveRunner, text: string): Promise<void> {
    const notice = await runner.adapter.sendText({
      text,
      roomSeq: runner.outboundSeq,
    });
    if (notice.ok && notice.adapterStatePatch) {
      await this.#teamHub.reportStatus(runner.bindingId, {
        adapter_state_patch: notice.adapterStatePatch,
      });
    }
  }

  #drainOutbound(runner: ActiveRunner): Promise<void> {
    if (this.#stopped || runner.controller.signal.aborted) {
      return Promise.resolve();
    }
    if (runner.drainPromise) {
      runner.drainQueued = true;
      return runner.drainPromise;
    }
    const promise = this.#runDrainLoop(runner)
      .catch((err) => {
        if (!this.#stopped && !runner.controller.signal.aborted) {
          this.#logger.log("error", "channels.outbound_drain_failed", {
            binding_id: runner.bindingId,
            error: String(err),
          });
        }
      })
      .finally(() => {
        runner.drainPromise = undefined;
      });
    runner.drainPromise = promise;
    return promise;
  }

  #resetRunnerForRoomSwitch(runner: ActiveRunner, newRoomId: string): void {
    runner.roomId = newRoomId;
    runner.outboundSeq = 0;
    runner.pendingCard = undefined;
  }

  async #runDrainLoop(runner: ActiveRunner): Promise<void> {
    const deliveryCtx = {
      teamHub: this.#teamHub,
      logger: this.#logger,
      setTypingBestEffort: (target: OutboundRunnerState, active: boolean) => {
        this.#setTypingBestEffort(target, active);
      },
    };
    do {
      runner.drainQueued = false;
      let hasMore = true;
      while (hasMore && !this.#stopped && !runner.controller.signal.aborted) {
        const previousSeq = runner.outboundSeq;
        const page = await this.#teamHub.listOutbound(
          runner.bindingId,
          runner.outboundSeq,
          50,
        );
        if (!page) break;
        const eventRoomId = page.room_id;
        const switchedDuringFetch = Boolean(
          runner.roomId && eventRoomId !== runner.roomId,
        );
        runner.anotherMeActorId = page.another_me_actor_id;
        runner.humanActorId = page.human_actor_id;
        if (switchedDuringFetch) {
          this.#resetRunnerForRoomSwitch(runner, eventRoomId);
          if (previousSeq > 0) {
            // Re-fetch from seq 0 of the new Channel Room so early replies are not skipped.
            continue;
          }
        } else {
          runner.roomId = eventRoomId;
        }

        const roomWatermarkNeedsSync =
          runner.persistedOutboundRoomId !== eventRoomId;

        if (page.items.length === 0) {
          if (
            page.latest_room_seq > runner.outboundSeq ||
            roomWatermarkNeedsSync
          ) {
            const nextSeq = Math.max(page.latest_room_seq, runner.outboundSeq);
            const ok = await this.#teamHub.reportStatus(runner.bindingId, {
              outbound_room_id: eventRoomId,
              outbound_room_seq: nextSeq,
              ...(roomWatermarkNeedsSync && !runner.pendingCard
                ? { clear_pending_card: true }
                : {}),
            });
            if (!ok || runner.roomId !== eventRoomId) break;
            runner.outboundSeq = nextSeq;
            runner.persistedOutboundRoomId = eventRoomId;
          }
          if (!page.has_more || runner.outboundSeq <= previousSeq) {
            break;
          }
          continue;
        }

        let blocked = false;
        for (const event of page.items) {
          if (runner.roomId !== eventRoomId) {
            blocked = true;
            break;
          }
          const ok = await deliverChannelEvent(
            runner,
            event,
            deliveryCtx,
            eventRoomId,
          );
          if (!ok || runner.roomId !== eventRoomId) {
            blocked = true;
            break;
          }
          runner.persistedOutboundRoomId = eventRoomId;
        }
        if (blocked || runner.roomId !== eventRoomId) break;
        if (
          page.latest_room_seq > runner.outboundSeq ||
          runner.persistedOutboundRoomId !== eventRoomId
        ) {
          const nextSeq = Math.max(page.latest_room_seq, runner.outboundSeq);
          const ok = await this.#teamHub.reportStatus(runner.bindingId, {
            outbound_room_id: eventRoomId,
            outbound_room_seq: nextSeq,
          });
          if (!ok || runner.roomId !== eventRoomId) break;
          runner.outboundSeq = nextSeq;
          runner.persistedOutboundRoomId = eventRoomId;
        }
        hasMore = page.has_more && runner.outboundSeq > previousSeq;
      }
    } while (
      runner.drainQueued &&
      !this.#stopped &&
      !runner.controller.signal.aborted
    );
  }

  #setTypingBestEffort(runner: OutboundRunnerState, active: boolean): void {
    if (
      !runner.adapter.capabilities.supportsTyping ||
      !runner.adapter.setTyping
    ) {
      return;
    }
    try {
      void Promise.resolve(runner.adapter.setTyping(active)).catch(
        () => undefined,
      );
    } catch {
      // Typing indicator is best-effort and must not block delivery.
    }
  }
}

export function isSupportedChannelProvider(
  provider: string,
): provider is ChannelProvider {
  return provider === "wechat";
}
