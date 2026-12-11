import { useLayoutEffect, useRef, useState } from "react";
import type { RoomDraftScope } from "../room-drafts";

// Presentation-only, bounded to recently visited Rooms in this browser tab.
// No message content or durable event cursor lives here.
const readingPositions = new Map<
  string,
  {
    firstMessageId?: string;
    scrollTop: number;
    atBottom: boolean;
  }
>();

export function resetRoomTimelineReadingPositionsForTest() {
  readingPositions.clear();
}

/** Content changes this soon after the reader's own input are theirs to keep. */
const INPUT_SETTLE_MS = 1_000;

/** The first Message row in view, and where it sat when the lane was this wide. */
interface ReadingAnchor {
  element: Element;
  offset: number;
  width: number;
}

interface PendingPrepend {
  firstMessageId?: string;
  scrollHeight: number;
  scrollTop: number;
}

interface RoomTimelineScrollOptions {
  firstMessageId?: string;
  linkedMessageId: string | null;
  linkedMessageReady?: boolean;
  messageCount: number;
  pendingMessageCount: number;
  progressVersion?: string;
  scope?: RoomDraftScope;
  /** Glide smoothly on auto-follow updates (enabled during active Voice Mode). */
  smoothAutoFollow?: boolean;
}

export function useRoomTimelineScroll({
  firstMessageId,
  linkedMessageId,
  linkedMessageReady,
  messageCount,
  pendingMessageCount,
  progressVersion = "",
  scope,
  smoothAutoFollow = false,
}: RoomTimelineScrollOptions) {
  const scopeKey = scope
    ? JSON.stringify([
        scope.accountId,
        scope.tenantId,
        scope.roomId,
        scope.threadId,
      ])
    : undefined;
  const [timelineElement, setTimelineElement] = useState<HTMLDivElement | null>(
    null,
  );
  const previousTimelineRef = useRef<HTMLDivElement | null>(null);
  const [initialScrollReady, setInitialScrollReady] = useState(false);
  const initialScrollReadyRef = useRef(false);
  const [awayFromLatest, setAwayFromLatest] = useState(false);
  const shouldAutoFollowRef = useRef(true);
  const smoothAutoFollowRef = useRef(smoothAutoFollow);
  const glidingRef = useRef(false);
  const lastGlideTargetRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const pendingPrependRef = useRef<PendingPrepend | null>(null);
  const readingAnchorRef = useRef<ReadingAnchor | null>(null);
  // The scroll event of a resize correction arrives a frame late, after the
  // lane may have reflowed again; it must not count as the reader's choice.
  const correctedScrollTopRef = useRef<number | null>(null);
  const linkedPositionRef = useRef<{
    key: string;
    positioned: boolean;
  } | null>(null);

  useLayoutEffect(() => {
    smoothAutoFollowRef.current = smoothAutoFollow;
    if (!smoothAutoFollow) {
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
    }
  }, [smoothAutoFollow]);

  useLayoutEffect(() => {
    const timeline = timelineElement;

    if (!timeline) {
      return;
    }
    if (previousTimelineRef.current !== timeline) {
      previousTimelineRef.current = timeline;
      initialScrollReadyRef.current = false;
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
      shouldAutoFollowRef.current = true;
      pendingPrependRef.current = null;
      linkedPositionRef.current = null;
      const position = scopeKey ? readingPositions.get(scopeKey) : undefined;
      if (
        !linkedMessageId &&
        position &&
        !position.atBottom &&
        position.firstMessageId === firstMessageId
      ) {
        timeline.scrollTop = position.scrollTop;
        shouldAutoFollowRef.current = false;
      }
      lastScrollTopRef.current = timeline.scrollTop;
    }
    const linkKey = JSON.stringify([scopeKey, linkedMessageId]);
    if (linkedPositionRef.current?.key !== linkKey) {
      linkedPositionRef.current = { key: linkKey, positioned: false };
    }

    const pendingPrepend = pendingPrependRef.current;
    if (pendingPrepend && pendingPrepend.firstMessageId !== firstMessageId) {
      glidingRef.current = false;
      timeline.scrollTop =
        pendingPrepend.scrollTop +
        (timeline.scrollHeight - pendingPrepend.scrollHeight);
      lastScrollTopRef.current = timeline.scrollTop;
      pendingPrependRef.current = null;
      shouldAutoFollowRef.current = isNearTimelineBottom(timeline);
      initialScrollReadyRef.current = true;
      setInitialScrollReady(true);
      return;
    }
    if (linkedMessageId && !linkedPositionRef.current.positioned) {
      glidingRef.current = false;
      const target = timeline.querySelector(
        `[data-message-id="${CSS.escape(linkedMessageId)}"]`,
      );
      if (target instanceof HTMLElement) {
        target.scrollIntoView({ block: "center", inline: "nearest" });
        linkedPositionRef.current.positioned = true;
      } else {
        timeline.scrollTop = 0;
      }
      lastScrollTopRef.current = timeline.scrollTop;
      shouldAutoFollowRef.current = false;
      initialScrollReadyRef.current = true;
      setInitialScrollReady(true);
      return;
    }

    if (!pendingPrepend && shouldAutoFollowRef.current) {
      const target = Math.max(0, timeline.scrollHeight - timeline.clientHeight);
      if (
        smoothAutoFollow &&
        initialScrollReadyRef.current &&
        canSmoothGlide(timeline)
      ) {
        if (target - timeline.scrollTop >= 1) {
          if (!glidingRef.current || lastGlideTargetRef.current !== target) {
            glidingRef.current = true;
            lastGlideTargetRef.current = target;
            timeline.scrollTo({ top: target, behavior: "smooth" });
          }
        } else {
          // Already at or past bottom (for example after a minor height shrink
          // during live handoff): stay settled without snapping scrollTop and
          // fighting any browser scroll momentum.
          glidingRef.current = false;
          lastGlideTargetRef.current = null;
          lastScrollTopRef.current = Math.min(timeline.scrollTop, target);
        }
      } else {
        glidingRef.current = false;
        lastGlideTargetRef.current = null;
        timeline.scrollTop = timeline.scrollHeight;
        lastScrollTopRef.current = Math.min(
          timeline.scrollTop,
          Math.max(0, timeline.scrollHeight - timeline.clientHeight),
        );
      }
    }

    if (!glidingRef.current) {
      shouldAutoFollowRef.current = isNearTimelineBottom(timeline);
    }
    initialScrollReadyRef.current = true;
    setInitialScrollReady(true);
  }, [
    timelineElement,
    firstMessageId,
    linkedMessageId,
    linkedMessageReady,
    messageCount,
    pendingMessageCount,
    progressVersion,
    scopeKey,
    smoothAutoFollow,
  ]);

  useLayoutEffect(() => {
    const timeline = timelineElement;
    if (!timeline || typeof ResizeObserver === "undefined") {
      return;
    }
    // The panel sidebar animates the chat lane narrower, and content that
    // finishes rendering after the Room opens (images, code, embedded HTML)
    // grows the timeline. Either reflow would otherwise lift a reader who sat
    // at the newest Message off the bottom for a frame before the next render
    // caught up; ResizeObserver re-pins before that frame is painted. Content
    // the reader just changed themselves (Show more, a toggle) stays where
    // they put it, so the control they pressed does not slide away.
    let lastInputAt = -Infinity;
    const noteInput = () => {
      lastInputAt = performance.now();
    };
    const correct = (scrollTop: number) => {
      const before = timeline.scrollTop;
      timeline.scrollTop = scrollTop;
      lastScrollTopRef.current = timeline.scrollTop;
      if (timeline.scrollTop !== before) {
        correctedScrollTopRef.current = timeline.scrollTop;
      }
    };
    const observer = new ResizeObserver((entries) => {
      if (!shouldAutoFollowRef.current) {
        // A reader above the newest Message keeps the Message they were
        // reading in place while the lane narrows or widens and its text
        // rewraps; the timeline disables browser scroll anchoring.
        const anchor = readingAnchorRef.current;
        if (
          !anchor ||
          anchor.width === timeline.clientWidth ||
          !anchor.element.isConnected
        ) {
          return;
        }
        anchor.width = timeline.clientWidth;
        correct(
          timeline.scrollTop +
            anchor.element.getBoundingClientRect().top -
            timeline.getBoundingClientRect().top -
            anchor.offset,
        );
        return;
      }
      const contentOnly = entries.every((entry) => entry.target !== timeline);
      if (contentOnly && performance.now() - lastInputAt < INPUT_SETTLE_MS) {
        return;
      }
      if (
        contentOnly &&
        smoothAutoFollowRef.current &&
        initialScrollReadyRef.current &&
        canSmoothGlide(timeline)
      ) {
        const target = Math.max(
          0,
          timeline.scrollHeight - timeline.clientHeight,
        );
        if (target - timeline.scrollTop >= 1) {
          if (!glidingRef.current || lastGlideTargetRef.current !== target) {
            glidingRef.current = true;
            lastGlideTargetRef.current = target;
            timeline.scrollTo({ top: target, behavior: "smooth" });
          }
        } else {
          glidingRef.current = false;
          lastGlideTargetRef.current = null;
          lastScrollTopRef.current = Math.min(timeline.scrollTop, target);
        }
        return;
      }
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
      correct(timeline.scrollHeight);
    });

    observer.observe(timeline);
    // The timeline's content lane mounts with it and stays for its lifetime.
    for (const child of timeline.children) observer.observe(child);
    timeline.addEventListener("pointerdown", noteInput, true);
    timeline.addEventListener("keydown", noteInput, true);
    return () => {
      observer.disconnect();
      timeline.removeEventListener("pointerdown", noteInput, true);
      timeline.removeEventListener("keydown", noteInput, true);
    };
  }, [timelineElement]);

  function prepareForOlderMessages() {
    const timeline = timelineElement;

    if (!timeline) {
      return;
    }
    pendingPrependRef.current = {
      firstMessageId,
      scrollHeight: timeline.scrollHeight,
      scrollTop: timeline.scrollTop,
    };
  }

  function cancelOlderMessagesIfUnchanged(nextFirstMessageId?: string) {
    if (nextFirstMessageId === pendingPrependRef.current?.firstMessageId) {
      pendingPrependRef.current = null;
    }
  }

  function recordTimelineScroll(timeline: HTMLDivElement) {
    const corrected = correctedScrollTopRef.current === timeline.scrollTop;
    correctedScrollTopRef.current = null;
    const nearBottom = isNearTimelineBottom(timeline);
    const movingUp = timeline.scrollTop < lastScrollTopRef.current;
    lastScrollTopRef.current = timeline.scrollTop;
    if (nearBottom) {
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
    } else if (glidingRef.current && movingUp) {
      glidingRef.current = false;
      lastGlideTargetRef.current = null;
    }
    setAwayFromLatest(!nearBottom && !glidingRef.current);
    if (!corrected && !glidingRef.current) {
      shouldAutoFollowRef.current = nearBottom;
      readingAnchorRef.current = shouldAutoFollowRef.current
        ? null
        : readingAnchor(timeline);
    }
    if (scopeKey) {
      readingPositions.delete(scopeKey);
      readingPositions.set(scopeKey, {
        firstMessageId,
        scrollTop: timeline.scrollTop,
        atBottom: shouldAutoFollowRef.current,
      });
      if (readingPositions.size > 50) {
        readingPositions.delete(readingPositions.keys().next().value!);
      }
    }
  }

  function pinToLatest() {
    shouldAutoFollowRef.current = true;
  }

  function scrollToLatest() {
    const timeline = timelineElement;
    if (!timeline) {
      return;
    }
    // An instant jump: a smooth scroll's intermediate scroll events would
    // switch following off and aim at a bottom that streaming has moved.
    shouldAutoFollowRef.current = true;
    glidingRef.current = false;
    lastGlideTargetRef.current = null;
    timeline.scrollTop = timeline.scrollHeight;
    lastScrollTopRef.current = timeline.scrollTop;
  }

  /** Whether the reader follows the newest Message rather than history. */
  function isFollowingLatest() {
    return (
      timelineElement !== null &&
      pendingPrependRef.current === null &&
      shouldAutoFollowRef.current
    );
  }

  return {
    awayFromLatest,
    cancelOlderMessagesIfUnchanged,
    initialScrollReady,
    isFollowingLatest,
    pinToLatest,
    prepareForOlderMessages,
    recordTimelineScroll,
    scrollToLatest,
    timelineElement,
    timelineRef: setTimelineElement,
  };
}

function readingAnchor(timeline: HTMLDivElement): ReadingAnchor | null {
  const rows = timeline.querySelectorAll("[data-message-id]");
  const top = timeline.getBoundingClientRect().top;
  // Rows are in reading order, so the first one still in view is found in
  // a few layout reads even in a long history.
  let low = 0;
  let high = rows.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (rows[middle]!.getBoundingClientRect().bottom > top) high = middle;
    else low = middle + 1;
  }
  const element = rows[low];
  return element
    ? {
        element,
        offset: element.getBoundingClientRect().top - top,
        width: timeline.clientWidth,
      }
    : null;
}

function canSmoothGlide(timeline: HTMLDivElement) {
  const view = timeline.ownerDocument.defaultView;
  return (
    typeof timeline.scrollTo === "function" &&
    !view?.matchMedia?.("(prefers-reduced-motion: reduce)").matches
  );
}

function isNearTimelineBottom(timeline: HTMLDivElement) {
  return (
    timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 80
  );
}
