import {
  useEffect,
  useEffectEvent,
  useMemo,
  useReducer,
  useState,
} from "react";

/** What one Agent's status line shows: dots while waiting, else a text. */
export type AgentStatusLineContent =
  | { tone: "wait"; queueAhead?: number }
  | {
      /**
       * `danger` and `warn` mark an ended Run; `waiting` an ended Run whose
       * Agent still waits on a Human's decision card.
       */
      tone: "live" | "muted" | "danger" | "warn" | "waiting";
      text: string;
      /** Subtle status glyph shown beside calm muted background wake lines. */
      indicator?: "dot" | "sparkle" | "clock";
      /** Tool kind for a stationary 14px outline glyph beside live status text. */
      iconKind?: string;
      /** A live placeholder that yields as soon as more specific work arrives. */
      transient?: "fallback" | "compose";
      /** An explicit Run phase or wait takes the frontier immediately. */
      phase?: true;
      /** The Activity that owns these words, including after it finishes. */
      activityId?: string;
      /** Stable identity for in-place numeric progress updates without rolling or turn-stealing. */
      progressKey?: string;
    };

/** One entry of an Agent's queue, keyed stably across renders. */
export interface AgentStatusLineItem {
  key: string;
  content: AgentStatusLineContent;
}

export interface AgentStatusLineTarget {
  id: string;
  runKey?: string;
  content: AgentStatusLineContent;
  /**
   * The entries of the Agent's current group in order, ending with
   * `content`. The Agent holding the line shows each of them in turn.
   */
  queue?: readonly AgentStatusLineItem[];
  /** Open Activities in the current Run snapshot, including parallel siblings. */
  activeActivityIds?: readonly string[];
}

export interface AgentStatusLineShown {
  id: string;
  runKey?: string;
  content: AgentStatusLineContent;
  key: string;
  /** The queue entry shown. */
  itemKey?: string;
  /** Its words remain at the handoff after the Activity finishes. */
  settled?: true;
  /** Whole minutes the named Activity has been running, from one on. */
  minutes?: number;
}

export interface AgentStatusLineState {
  current?: AgentStatusLineShown;
  /** The line rolling out, kept until its animation has finished. */
  previous?: AgentStatusLineShown;
  changedAt: number;
  /** When the current Agent's turn in the rotation began. */
  turnAt: number;
  lines: Readonly<Record<string, AgentLine>>;
}

/** What an Agent's line shows, since when, and since when its Activity runs. */
interface AgentLine {
  runKey?: string;
  /** Last queue entry actually displayed during this Run. */
  lastQueueKey?: string;
  shown: AgentStatusLineContent;
  shownAt: number;
  runningSince?: number;
  /** The text changed while another Agent held the line. */
  fresh?: boolean;
}

interface EffectiveTarget {
  activeActivityIds?: readonly string[];
  id: string;
  runKey?: string;
  content: AgentStatusLineContent;
  itemKey?: string;
}

// Status line cadence: 2s agent turns, 1.2s minimum dwell, and 320ms in-place
// blur-morph matching the Activity panel's single-line relay.
export const AGENT_STATUS_LINE_TIMING = {
  turnMs: 2000,
  minShowMs: 1200,
  rollMs: 320,
  tickMs: 200,
  queuedMax: 1,
};

const INITIAL_STATE: AgentStatusLineState = {
  changedAt: Number.NEGATIVE_INFINITY,
  lines: {},
  turnAt: Number.NEGATIVE_INFINITY,
};

const ended = (content: AgentStatusLineContent) =>
  content.tone === "danger" || content.tone === "warn";

const isTerminalOrWaiting = (content: AgentStatusLineContent) =>
  ended(content) || content.tone === "waiting";

const contentKey = (content: AgentStatusLineContent) =>
  content.tone === "wait"
    ? `wait:${content.queueAhead ?? 0}`
    : `${content.tone}:${content.indicator ?? ""}:${content.progressKey ?? content.text}`;

const lineKey = (content: AgentStatusLineContent) =>
  content.tone === "wait"
    ? contentKey(content)
    : `${contentKey(content)}|${content.text}|${content.iconKind ?? ""}|${content.activityId ?? ""}|${content.transient ?? ""}|${content.phase ?? ""}`;

function activityFinished(
  content: AgentStatusLineContent,
  activeActivityIds: readonly string[] | undefined,
) {
  return (
    content.tone !== "wait" &&
    content.activityId !== undefined &&
    activeActivityIds !== undefined &&
    !activeActivityIds.includes(content.activityId)
  );
}

function placeholderYields(
  shown: AgentStatusLineContent,
  next: AgentStatusLineContent,
) {
  if (shown.tone === "wait" || (shown.phase && !shown.activityId)) return true;
  if (!shown.transient || next.tone === "wait") return false;
  return (
    !next.transient ||
    (shown.transient === "fallback" && next.transient === "compose")
  );
}

/**
 * The entry an Agent's line moves to next. The Agent holding the line plays
 * its queue: the entry after the shown one, or the start of a new group, but
 * never more than `queuedMax` entries behind. Other Agents show their latest.
 */
function effectiveTarget(
  target: AgentStatusLineTarget,
  current: AgentStatusLineShown | undefined,
  previousLine: AgentLine | undefined,
): EffectiveTarget {
  const queue = target.queue;
  const identity = {
    id: target.id,
    runKey: target.runKey,
    activeActivityIds: target.activeActivityIds,
  };
  if (isTerminalOrWaiting(target.content) || !queue?.length)
    return { ...identity, content: target.content };
  const last = queue.length - 1;
  let next = last;
  if (current?.id === target.id && current.runKey === target.runKey) {
    const resumeKey = current.itemKey ?? previousLine?.lastQueueKey;
    const shown = queue.findIndex((item) => item.key === resumeKey);
    if (shown >= 0 || current.itemKey !== undefined) {
      next = Math.min(
        last,
        Math.max(shown + 1, last - AGENT_STATUS_LINE_TIMING.queuedMax),
      );
    }
  }
  // A batch can finish the intermediate entry before we get a turn to show it.
  while (
    next < last &&
    activityFinished(queue[next]!.content, target.activeActivityIds)
  )
    next++;
  const item = queue[next]!;
  return { ...identity, content: item.content, itemKey: item.key };
}

function shownTarget(
  target: EffectiveTarget,
  minutes: number | undefined,
): AgentStatusLineShown {
  return {
    id: target.id,
    runKey: target.runKey,
    content: target.content,
    key: contentKey(target.content),
    ...(activityFinished(target.content, target.activeActivityIds)
      ? { settled: true as const }
      : {}),
    ...(target.itemKey === undefined ? {} : { itemKey: target.itemKey }),
    ...(minutes === undefined ? {} : { minutes }),
  };
}

/**
 * Advances the one-line status of a Room's Agents. Running Agents take turns;
 * failed or unconfirmed ones show only after every other Agent is done.
 * Only a new status changes an Agent's line; time alone never does, except
 * that the Agent holding the line plays its queued entries one by one. An
 * Agent whose text changed while another held the line takes it next, the
 * earliest change first, without waiting for the turn. A shown line stays at
 * least `minShowMs` unless the Run changes, its Agent leaves, a placeholder yields,
 * its named Activity finishes, or the next line reports a warning, failure or decision wait.
 */
export function advanceAgentStatusLine(
  state: AgentStatusLineState,
  {
    now,
    paused,
    targets,
  }: {
    now: number;
    paused: boolean;
    targets: readonly AgentStatusLineTarget[];
  },
): AgentStatusLineState {
  const timing = AGENT_STATUS_LINE_TIMING;
  const lines: Record<string, AgentLine> = {};
  const effective = targets.map((target) => {
    const previous = state.lines[target.id];
    const sameRun = previous?.runKey === target.runKey ? previous : undefined;
    const next = effectiveTarget(target, state.current, sameRun);
    const shown = next.content;
    const sameContent =
      previous &&
      previous.runKey === target.runKey &&
      contentKey(previous.shown) === contentKey(shown);
    const running =
      shown.tone === "wait" || activityFinished(shown, target.activeActivityIds)
        ? undefined
        : shown.activityId;
    // Dots have nothing to read, and the lines already up when the Dock
    // first renders are not news.
    const fresh = previous
      ? shown.tone !== "wait" &&
        (previous.fresh ||
          previous.runKey !== target.runKey ||
          contentKey(previous.shown) !== contentKey(shown))
      : state.current !== undefined && shown.tone !== "wait";
    lines[target.id] = {
      runKey: target.runKey,
      lastQueueKey: sameRun?.lastQueueKey,
      shown,
      shownAt: sameContent ? previous.shownAt : now,
      ...(running === undefined
        ? {}
        : {
            runningSince:
              (sameRun?.shown.tone !== "wait" &&
              sameRun?.shown.activityId === running
                ? sameRun.runningSince
                : undefined) ?? now,
          }),
      ...(fresh ? { fresh } : {}),
    };
    return next;
  });
  const pending = effective.filter((target) => !ended(target.content));
  const pool = pending.length ? pending : effective;
  const previous =
    state.previous && now - state.changedAt < timing.rollMs
      ? state.previous
      : undefined;
  if (pool.length === 0) {
    const settled = settle(state, lines, previous);
    return settled.current ? { ...settled, current: undefined } : settled;
  }

  const shownId = state.current?.id;
  const current = pool.find((target) => target.id === shownId);
  if (current && current.runKey !== state.current?.runKey) {
    // The controls already belong to the new Run, so its old text cannot roll out.
    return {
      current: shownTarget(current, undefined),
      changedAt: now,
      lines: seen(lines, current.id, current.itemKey),
      turnAt: state.turnAt,
    };
  }
  const turnOver =
    !paused && pool.length > 1 && now - state.turnAt >= timing.turnMs;
  const changed =
    paused && current ? undefined : earliestFresh(pool, lines, shownId);
  const currentExpired =
    state.current &&
    current &&
    activityFinished(state.current.content, current.activeActivityIds);
  const keepTurn =
    currentExpired &&
    now - state.changedAt < timing.minShowMs &&
    !(changed && isTerminalOrWaiting(changed.content));
  const pick =
    (keepTurn ? current : changed) ??
    (current && !turnOver ? current : nextAfter(targets, pool, shownId));
  const minutes = runningMinutes(lines[pick.id], now);
  if (pick.id === shownId && contentKey(pick.content) === state.current?.key) {
    const next = settle(state, seen(lines, pick.id, pick.itemKey), previous);
    const turned = turnOver ? { ...next, turnAt: now } : next;
    // The same words from another queue entry or tool kind follow without rolling.
    return Boolean(state.current.settled) ===
      Boolean(activityFinished(pick.content, pick.activeActivityIds)) &&
      minutes === state.current.minutes &&
      pick.itemKey === state.current.itemKey &&
      lineKey(pick.content) === lineKey(state.current.content)
      ? turned
      : { ...turned, current: shownTarget(pick, minutes) };
  }
  if (
    current &&
    state.current &&
    !(
      pick.id === shownId &&
      (currentExpired || pick.content.tone === "wait" || pick.content.phase)
    ) &&
    !placeholderYields(state.current.content, pick.content) &&
    !isTerminalOrWaiting(pick.content) &&
    now - state.changedAt < timing.minShowMs
  )
    return settle(state, seen(lines, current.id), previous);
  return {
    current: shownTarget(pick, minutes),
    previous: targets.some(
      (target) =>
        target.id === shownId && target.runKey !== state.current?.runKey,
    )
      ? undefined
      : state.current,
    changedAt: now,
    lines: seen(lines, pick.id, pick.itemKey),
    turnAt: pick.id === shownId ? state.turnAt : now,
  };
}

/** Keeps the same object while nothing changed, so idle ticks do not render. */
function settle(
  state: AgentStatusLineState,
  lines: AgentStatusLineState["lines"],
  previous: AgentStatusLineShown | undefined,
) {
  return previous === state.previous && sameLines(lines, state.lines)
    ? state
    : { ...state, lines, previous };
}

/** The shown Agent has nothing unseen. */
function seen(lines: Record<string, AgentLine>, id: string, itemKey?: string) {
  const line = lines[id];
  if (!line) return lines;
  if (itemKey !== undefined) line.lastQueueKey = itemKey;
  delete line.fresh;
  return lines;
}

/** The other Agent whose unseen change is the oldest, roster order on ties. */
function earliestFresh(
  pool: readonly EffectiveTarget[],
  lines: Readonly<Record<string, AgentLine>>,
  shownId: string | undefined,
) {
  let found: EffectiveTarget | undefined;
  for (const target of pool) {
    const line = lines[target.id];
    if (target.id === shownId || !line?.fresh) continue;
    if (!found || line.shownAt < lines[found.id]!.shownAt) found = target;
  }
  return found;
}

function runningMinutes(line: AgentLine | undefined, now: number) {
  if (line?.runningSince === undefined) return undefined;
  const minutes = Math.floor((now - line.runningSince) / 60_000);
  return minutes >= 1 ? minutes : undefined;
}

function sameLines(
  next: AgentStatusLineState["lines"],
  current: AgentStatusLineState["lines"],
) {
  const ids = Object.keys(next);
  return (
    ids.length === Object.keys(current).length &&
    ids.every(
      (id) =>
        current[id] !== undefined &&
        next[id]!.runKey === current[id].runKey &&
        next[id]!.lastQueueKey === current[id].lastQueueKey &&
        lineKey(next[id]!.shown) === lineKey(current[id].shown) &&
        next[id]!.shownAt === current[id].shownAt &&
        next[id]!.runningSince === current[id].runningSince &&
        next[id]!.fresh === current[id].fresh,
    )
  );
}

function nextAfter(
  order: readonly AgentStatusLineTarget[],
  pool: readonly EffectiveTarget[],
  id: string | undefined,
) {
  const start = order.findIndex((target) => target.id === id);
  for (let step = 1; step <= order.length; step += 1) {
    const candidate = order[(start + step) % order.length];
    const match = pool.find((target) => target.id === candidate?.id);
    if (match) return match;
  }
  return pool[0]!;
}

/** Runs the status line on one timer for the lifetime of the Dock. */
export function useAgentStatusLine(
  targets: readonly AgentStatusLineTarget[],
  paused: boolean,
) {
  const [state, dispatch] = useReducer(
    advanceAgentStatusLine,
    { now: Date.now(), paused, targets },
    (input) => advanceAgentStatusLine(INITIAL_STATE, input),
  );
  const tick = useEffectEvent(() =>
    dispatch({ now: Date.now(), paused, targets }),
  );
  useEffect(() => {
    const timer = window.setInterval(
      () => tick(),
      AGENT_STATUS_LINE_TIMING.tickMs,
    );
    return () => window.clearInterval(timer);
  }, []);
  // Adjust during render so the committed text and controls belong to the
  // same snapshot, including for a parent reading the DOM in a layout effect.
  const inputKey = useMemo(
    () => JSON.stringify([targets, paused]),
    [targets, paused],
  );
  const [appliedKey, setAppliedKey] = useState(inputKey);
  if (inputKey !== appliedKey) {
    setAppliedKey(inputKey);
    dispatch({ now: Date.now(), paused, targets });
  }
  return state;
}
