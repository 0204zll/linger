import {
  useCallback,
  useEffect,
  useEffectEvent,
  useRef,
  useState,
} from "react";

const VOICE_MODEL_DOWNLOAD_POLL_MS = 1_500;
// A Computer that accepted an action but never reports its effect stops
// holding the row's pending state after this long.
const VOICE_MODEL_UNREPORTED_ACTION_LIMIT_MS = 60_000;

interface VoiceModelRowSnapshot {
  readonly error?: { readonly message?: string | null } | null;
  readonly id: string;
  readonly state: string;
}

export interface VoiceModelLibraryView {
  readonly models: readonly VoiceModelRowSnapshot[];
  readonly observed_at?: string | null;
}

export interface RequestedVoiceModelSnapshot {
  readonly modelError: string | undefined;
  readonly modelState: string | undefined;
  readonly observedAt: string | undefined;
}

interface PendingVoiceModelAction<TAction extends string> {
  readonly action: TAction;
  readonly seq: number;
}

/**
 * A library action TeamHub accepted, paired with the snapshot shown when it was
 * requested. Until the Computer reports a newer snapshot or the model's state
 * moves, the row keeps its pending state and the list polls instead of waiting
 * for a realtime hint, which a hidden or reconnecting page may never receive.
 * The state check covers a report landing within the same observed_at second.
 * A download waits for the model itself to move: the Computer may report
 * snapshots before its download job starts, and those must not flip the row
 * back to Not downloaded.
 */
interface AcceptedVoiceModelAction<TAction extends string> {
  readonly action: TAction;
  readonly computerId: string;
  readonly expiresAt: number;
  readonly modelId: string;
  readonly requestedFrom: RequestedVoiceModelSnapshot;
  readonly seq: number;
  /** The Computer missed the answer deadline; say so if nothing moves. */
  readonly unconfirmed?: boolean;
}

export function voiceModelRowKey(computerId: string, modelId: string): string {
  return `${computerId}\0${modelId}`;
}

export function requestedVoiceModelSnapshot(
  view: VoiceModelLibraryView | undefined,
  modelId: string | undefined,
): RequestedVoiceModelSnapshot {
  const model = view?.models.find((item) => item.id === modelId);
  return {
    modelError: model?.error?.message ?? undefined,
    modelState: model?.state,
    observedAt: view?.observed_at ?? undefined,
  };
}

function isUnreportedVoiceModelAction(
  accepted: AcceptedVoiceModelAction<string>,
  view: VoiceModelLibraryView | undefined,
): boolean {
  const now = requestedVoiceModelSnapshot(view, accepted.modelId);
  const unmoved =
    now.modelState === accepted.requestedFrom.modelState &&
    now.modelError === accepted.requestedFrom.modelError;
  if (accepted.action === "download") return unmoved;
  return unmoved && now.observedAt === accepted.requestedFrom.observedAt;
}

/** Every row on the current Computer still waiting for its action's effect. */
function unreportedVoiceModelActions<TAction extends string>(
  acceptedByModel: Record<string, AcceptedVoiceModelAction<TAction>>,
  computerId: string | undefined,
  view: VoiceModelLibraryView | undefined,
): AcceptedVoiceModelAction<TAction>[] {
  if (!computerId) return [];
  return Object.values(acceptedByModel).filter(
    (accepted) =>
      accepted.computerId === computerId &&
      isUnreportedVoiceModelAction(accepted, view),
  );
}

export interface UseVoiceModelActionStateOptions {
  readonly computerId: string | undefined;
  readonly getLatestView: (
    targetComputerId: string,
  ) => VoiceModelLibraryView | undefined;
  readonly onUnconfirmedTimeout: (targetComputerId: string) => void;
}

/**
 * Shared per-(computer, model) pending, accepted, monotonic sequence, and
 * earliest-deadline expiry state machine for local speech and local TTS model
 * libraries.
 */
export function useVoiceModelActionState<
  TPendingAction extends string,
  TAcceptedAction extends TPendingAction = TPendingAction,
>({
  computerId,
  getLatestView,
  onUnconfirmedTimeout,
}: UseVoiceModelActionStateOptions) {
  // Keyed by Computer and model so one row settling or switching Computers
  // never clears or bleeds another row's pending or unreported state.
  const [pendingByModel, setPendingByModel] = useState<
    Record<string, PendingVoiceModelAction<TPendingAction>>
  >({});
  const [acceptedByModel, setAcceptedByModel] = useState<
    Record<string, AcceptedVoiceModelAction<TAcceptedAction>>
  >({});
  // Monotonic per-row mutation sequence so out-of-order responses from an
  // earlier action never overwrite or fail a newer action on the same row.
  const latestRowSeqRef = useRef<Map<string, number>>(new Map());

  const onExpiryTimer = useEffectEvent(
    (
      entries: readonly AcceptedVoiceModelAction<TAcceptedAction>[],
      nextExpiry: number,
    ) => {
      const cutoff = Math.max(Date.now(), nextExpiry);
      const expired = entries.filter((entry) => entry.expiresAt <= cutoff);
      setAcceptedByModel((current) => {
        let changed = false;
        let next = current;
        for (const entry of expired) {
          const key = voiceModelRowKey(entry.computerId, entry.modelId);
          if (current[key] !== entry) continue;
          if (!changed) {
            next = { ...current };
            changed = true;
          }
          delete next[key];
        }
        return changed ? next : current;
      });
      if (!computerId) return;
      const activeUnconfirmed = expired.filter(
        (entry) =>
          entry.unconfirmed &&
          entry.computerId === computerId &&
          latestRowSeqRef.current.get(
            voiceModelRowKey(entry.computerId, entry.modelId),
          ) === entry.seq,
      );
      if (!activeUnconfirmed.length) return;
      // Only inspect the actively polled Computer's cache; an inactive
      // Computer's cache is frozen while viewing another Computer.
      const latest = getLatestView(computerId);
      const hasUnconfirmed = activeUnconfirmed.some((entry) =>
        isUnreportedVoiceModelAction(entry, latest),
      );
      if (hasUnconfirmed) {
        onUnconfirmedTimeout(computerId);
      }
    },
  );

  // Track the earliest per-row deadline with a single timer so accepting a
  // later row never extends an earlier row's window.
  useEffect(() => {
    const entries = Object.values(acceptedByModel);
    if (!entries.length) return;
    const nextExpiry = Math.min(...entries.map((entry) => entry.expiresAt));
    const timer = setTimeout(
      () => onExpiryTimer(entries, nextExpiry),
      Math.max(0, nextExpiry - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [acceptedByModel]);

  function beginAction(
    targetComputerId: string,
    modelId: string,
    action: TPendingAction,
  ): number {
    const rowKey = voiceModelRowKey(targetComputerId, modelId);
    const seq = (latestRowSeqRef.current.get(rowKey) ?? 0) + 1;
    latestRowSeqRef.current.set(rowKey, seq);
    setPendingByModel((pending) => ({
      ...pending,
      [rowKey]: { action, seq },
    }));
    return seq;
  }

  function isLatestSeq(
    targetComputerId: string,
    modelId: string,
    seq: number | undefined,
  ): boolean {
    const rowKey = voiceModelRowKey(targetComputerId, modelId);
    return seq !== undefined && latestRowSeqRef.current.get(rowKey) === seq;
  }

  function recordAccepted({
    action,
    computerId: targetComputerId,
    modelId,
    requestedFrom,
    seq,
    unconfirmed,
  }: {
    readonly action: TAcceptedAction;
    readonly computerId: string;
    readonly modelId: string;
    readonly requestedFrom: RequestedVoiceModelSnapshot;
    readonly seq: number | undefined;
    readonly unconfirmed?: boolean;
  }): void {
    if (!isLatestSeq(targetComputerId, modelId, seq) || seq === undefined) {
      return;
    }
    const rowKey = voiceModelRowKey(targetComputerId, modelId);
    setAcceptedByModel((accepted) => ({
      ...accepted,
      [rowKey]: {
        action,
        computerId: targetComputerId,
        expiresAt: Date.now() + VOICE_MODEL_UNREPORTED_ACTION_LIMIT_MS,
        modelId,
        requestedFrom,
        seq,
        ...(unconfirmed ? { unconfirmed: true } : {}),
      },
    }));
  }

  function clearPending(
    targetComputerId: string,
    modelId: string,
    seq: number | undefined,
  ): void {
    const rowKey = voiceModelRowKey(targetComputerId, modelId);
    setPendingByModel((pending) => {
      if (pending[rowKey]?.seq !== seq) return pending;
      const { [rowKey]: _settled, ...rest } = pending;
      return rest;
    });
  }

  function getRowPendingAction(
    modelId: string,
    view: VoiceModelLibraryView | undefined,
  ): TPendingAction | undefined {
    if (!computerId) return undefined;
    const rowKey = voiceModelRowKey(computerId, modelId);
    const pending = pendingByModel[rowKey];
    if (pending) return pending.action;
    const accepted = acceptedByModel[rowKey];
    if (accepted && isUnreportedVoiceModelAction(accepted, view)) {
      return accepted.action;
    }
    return undefined;
  }

  function pollInterval(
    view: VoiceModelLibraryView | undefined,
  ): number | false {
    if (
      unreportedVoiceModelActions(acceptedByModel, computerId, view).length > 0
    ) {
      return VOICE_MODEL_DOWNLOAD_POLL_MS;
    }
    if (
      view?.models.some(
        (model) => model.state === "downloading" || model.state === "loading",
      )
    ) {
      return VOICE_MODEL_DOWNLOAD_POLL_MS;
    }
    return false;
  }

  const clearConfirmed = useCallback(
    (view: VoiceModelLibraryView | undefined): void => {
      if (!computerId || !view) return;
      setAcceptedByModel((current) => {
        let changed = false;
        let next = current;
        for (const [key, entry] of Object.entries(current)) {
          if (entry.computerId !== computerId) continue;
          if (isUnreportedVoiceModelAction(entry, view)) continue;
          if (!changed) {
            next = { ...current };
            changed = true;
          }
          delete next[key];
        }
        return changed ? next : current;
      });
    },
    [computerId],
  );

  return {
    beginAction,
    clearConfirmed,
    clearPending,
    getRowPendingAction,
    isLatestSeq,
    pollInterval,
    recordAccepted,
  };
}
