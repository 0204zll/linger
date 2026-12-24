import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { CompactModelBrandIcon } from "@/features/local-models/local-model-brand-icon";
import {
  fetchLocalModelRequestMetrics,
  type LocalModelRequestMetrics,
} from "@/features/local-models/local-models-static-metrics-queries";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import { useT } from "@/i18n/use-translation";

import { chatMessages } from "./chat.messages";
import type { LocalModelMetricsTarget } from "./local-model-message-metrics";

const POPOVER_MAX_WIDTH_PX = 304;
const POPOVER_MARGIN_PX = 12;
const POPOVER_GAP_PX = 8;
const ESTIMATED_LOADED_HEIGHT_PX = 188;

function formatNumber(value: number | null | undefined, digits = 1): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

function formatTokenCount(tokens: number | null | undefined): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
    return null;
  }
  if (tokens >= 1000) {
    const k = tokens / 1000;
    return k >= 10
      ? `${Math.round(k)}K`
      : `${k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  return String(Math.round(tokens));
}

function formatWindowTokens(tokens: number | null | undefined): string | null {
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) {
    return null;
  }
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}K`;
  return String(Math.round(tokens));
}

export interface PopoverPosition {
  readonly left: number;
  readonly top: number;
  readonly placement: "top" | "bottom";
}

/**
 * Computes fixed-viewport coordinates for the single-request popover.
 * Respects both viewport edges and the enclosing timeline scroll container
 * (`[data-voice-scroll]` / `.room-timeline`) so clicking the bottom-most
 * message flips upward instead of overlapping the composer dock below.
 */
export function computePopoverPosition(
  anchor: HTMLElement,
  popoverWidth: number,
  popoverHeight: number,
  flipHeight = popoverHeight,
): PopoverPosition {
  const rect = anchor.getBoundingClientRect();
  const effectiveWidth =
    popoverWidth > 0
      ? popoverWidth
      : Math.min(
          POPOVER_MAX_WIDTH_PX,
          Math.max(200, window.innerWidth - POPOVER_MARGIN_PX * 2),
        );

  let left = rect.right - effectiveWidth;
  if (left < POPOVER_MARGIN_PX) left = rect.left;
  if (left + effectiveWidth > window.innerWidth - POPOVER_MARGIN_PX) {
    left = Math.max(
      POPOVER_MARGIN_PX,
      window.innerWidth - effectiveWidth - POPOVER_MARGIN_PX,
    );
  }

  const viewportTop = POPOVER_MARGIN_PX;
  const viewportBottom = window.innerHeight - POPOVER_MARGIN_PX;
  const scrollContainer = anchor.closest<HTMLElement>(
    "[data-voice-scroll], .room-timeline",
  );
  const containerRect = scrollContainer?.getBoundingClientRect();
  const hasUsableContainer =
    containerRect !== undefined && containerRect.height > 0;
  const topBound = hasUsableContainer
    ? Math.max(viewportTop, containerRect.top + POPOVER_MARGIN_PX)
    : viewportTop;
  const bottomBound = hasUsableContainer
    ? Math.min(viewportBottom, containerRect.bottom - POPOVER_MARGIN_PX)
    : viewportBottom;

  const requiredHeight = Math.max(popoverHeight, flipHeight);
  const spaceBelow = bottomBound - (rect.bottom + POPOVER_GAP_PX);
  const spaceAbove = rect.top - POPOVER_GAP_PX - topBound;

  let placement: "top" | "bottom";
  let top: number;
  if (spaceBelow >= requiredHeight) {
    placement = "bottom";
    top = rect.bottom + POPOVER_GAP_PX;
  } else if (spaceAbove >= requiredHeight) {
    placement = "top";
    top = rect.top - popoverHeight - POPOVER_GAP_PX;
  } else if (spaceAbove >= spaceBelow) {
    placement = "top";
    top = Math.max(
      viewportTop,
      Math.min(
        rect.top - popoverHeight - POPOVER_GAP_PX,
        viewportBottom - popoverHeight,
      ),
    );
  } else {
    placement = "bottom";
    top = Math.max(
      viewportTop,
      Math.min(
        rect.bottom + POPOVER_GAP_PX,
        Math.max(viewportTop, bottomBound - popoverHeight),
      ),
    );
  }

  return { left: Math.round(left), top: Math.round(top), placement };
}

export interface LocalModelRequestMetricsPopoverProps {
  readonly anchor: HTMLElement;
  readonly messageCreatedAt: string;
  readonly onClose: () => void;
  readonly roomId: string;
  readonly target: LocalModelMetricsTarget;
  readonly tenantId: string;
}

/**
 * Lazy-loaded on-demand popover displaying strictly the four single-request
 * local inference metrics (Generation speed, TTFT, Prefill, Context fill).
 */
export function LocalModelRequestMetricsPopover({
  anchor,
  messageCreatedAt,
  onClose,
  roomId,
  target,
  tenantId,
}: LocalModelRequestMetricsPopoverProps) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const popoverRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [matched, setMatched] = useState<LocalModelRequestMetrics | null>(null);
  const [position, setPosition] = useState<PopoverPosition>(() =>
    computePopoverPosition(
      anchor,
      0,
      ESTIMATED_LOADED_HEIGHT_PX,
      ESTIMATED_LOADED_HEIGHT_PX,
    ),
  );

  useEffect(() => {
    const createdAtMs = Date.parse(messageCreatedAt);
    if (!Number.isFinite(createdAtMs) || createdAtMs <= 0) {
      setMatched(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    void fetchLocalModelRequestMetrics(client, {
      tenantId,
      computerId: target.computerId,
      roomId,
      messageCreatedAtMs: Math.round(createdAtMs),
      agentId: target.agentId,
      agentActorId: target.agentActorId,
      agentName: target.agentName,
      modelLabel: target.modelLabel,
      signal: controller.signal,
    })
      .then((view) => {
        if (controller.signal.aborted) return;
        setMatched(view.matched ?? null);
        setLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setMatched(null);
        setLoading(false);
      });
    return () => controller.abort();
  }, [
    client,
    messageCreatedAt,
    roomId,
    target.agentActorId,
    target.agentId,
    target.agentName,
    target.computerId,
    target.modelLabel,
    tenantId,
  ]);

  useLayoutEffect(() => {
    const el = popoverRef.current;
    const width = el?.offsetWidth ?? 0;
    const height = el?.offsetHeight || ESTIMATED_LOADED_HEIGHT_PX;
    const flipHeight = loading
      ? Math.max(height, ESTIMATED_LOADED_HEIGHT_PX)
      : height;
    setPosition(computePopoverPosition(anchor, width, height, flipHeight));
  }, [anchor, loading, matched]);

  useEffect(() => {
    const handlePointerDown = (event: Event) => {
      const node = event.target instanceof Node ? event.target : null;
      if (node && popoverRef.current?.contains(node)) return;
      if (node && anchor.contains(node)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    const handleViewportChange = () => onClose();
    document.addEventListener("pointerdown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener("scroll", handleViewportChange, true);
    window.addEventListener("resize", handleViewportChange);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("scroll", handleViewportChange, true);
      window.removeEventListener("resize", handleViewportChange);
    };
  }, [anchor, onClose]);

  const modelName =
    matched?.model_name ||
    target.modelLabel ||
    t(chatMessages.requestMetricsFallbackModel);
  const modelId = matched?.model_id || target.modelId || modelName;

  const genStr =
    matched?.generation_speed != null
      ? `${formatNumber(matched.generation_speed, 1)} tok/s`
      : "—";
  const ttftStr =
    matched?.ttft_seconds != null
      ? `${formatNumber(matched.ttft_seconds, 1)} s`
      : "—";
  const prefillStr =
    matched?.prefill_speed != null
      ? `${formatNumber(matched.prefill_speed, 1)} tok/s`
      : matched?.read_tokens === 0 && (matched.prompt_tokens ?? 0) > 0
        ? t(chatMessages.requestMetricsCached)
        : "—";
  const ctxPctStr =
    matched?.context_fill_pct != null ? `${matched.context_fill_pct}%` : "—";
  const ctxUsedStr = formatTokenCount(matched?.context_used_tokens);
  const ctxWinStr = formatWindowTokens(matched?.context_window);
  const ctxSub =
    ctxUsedStr && ctxWinStr ? `${ctxUsedStr} / ${ctxWinStr}` : undefined;

  return createPortal(
    <div
      aria-label={t(chatMessages.requestMetrics)}
      className="local-model-request-popover fixed z-[120] w-[min(304px,calc(100vw-24px))] overflow-hidden rounded-[var(--chat-card-radius)] border-0 bg-[var(--chat-card-bg)] font-(family-name:--app-room-font) tracking-normal text-foreground shadow-[var(--chat-card-shadow)]"
      data-local-model-request-popover=""
      data-placement={position.placement}
      ref={popoverRef}
      role="dialog"
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
    >
      <div className="flex items-center gap-2.5 border-b border-[var(--chat-card-line)] px-4 py-3.5">
        <CompactModelBrandIcon modelId={modelId} modelName={modelName} />
        <span
          className="line-clamp-2 min-w-0 flex-1 text-[13px] leading-[18px] font-semibold wrap-anywhere text-foreground"
          data-request-metrics-model-name=""
          title={modelName}
        >
          {modelName}
        </span>
      </div>

      {loading ? (
        <div className="px-4 py-4 text-center text-xs leading-[18px] text-muted-foreground">
          {t(chatMessages.requestMetricsLoading)}
        </div>
      ) : !matched ? (
        <div className="px-4 py-4 text-center text-xs leading-[18px] text-muted-foreground">
          {t(chatMessages.requestMetricsEmpty)}
        </div>
      ) : (
        <div className="grid grid-cols-2" data-request-metrics-grid="">
          <div
            className="flex min-w-0 flex-col gap-1 px-4 py-3"
            data-request-metrics-cell=""
          >
            <span className="text-xs leading-4 font-normal text-foreground">
              {t(chatMessages.requestMetricsGenerationSpeed)}
            </span>
            <span className="text-[15px] leading-5 font-semibold whitespace-nowrap tabular-nums text-foreground">
              {genStr}
            </span>
          </div>
          <div
            className="flex min-w-0 flex-col gap-1 border-l border-[var(--chat-card-line)] px-4 py-3"
            data-request-metrics-cell=""
          >
            <span className="text-xs leading-4 font-normal text-foreground">
              {t(chatMessages.requestMetricsTimeToFirstToken)}
            </span>
            <span className="text-[15px] leading-5 font-semibold whitespace-nowrap tabular-nums text-foreground">
              {ttftStr}
            </span>
          </div>
          <div
            className="flex min-w-0 flex-col gap-1 border-t border-[var(--chat-card-line)] px-4 py-3"
            data-request-metrics-cell=""
          >
            <span className="text-xs leading-4 font-normal text-foreground">
              {t(chatMessages.requestMetricsPrefill)}
            </span>
            <span className="text-[15px] leading-5 font-semibold whitespace-nowrap tabular-nums text-foreground">
              {prefillStr}
            </span>
          </div>
          <div
            className="flex min-w-0 flex-col gap-1 border-t border-l border-[var(--chat-card-line)] px-4 py-3"
            data-request-metrics-cell=""
          >
            <span className="text-xs leading-4 font-normal text-foreground">
              {t(chatMessages.requestMetricsContextFill)}
            </span>
            <span className="inline-flex min-w-0 items-baseline gap-1.5 whitespace-nowrap">
              <span className="text-[15px] leading-5 font-semibold tabular-nums text-foreground">
                {ctxPctStr}
              </span>
              {ctxSub ? (
                <span className="truncate text-xs leading-4 font-normal tabular-nums text-muted-foreground">
                  {ctxSub}
                </span>
              ) : null}
            </span>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
