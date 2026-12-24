import { sameLocalPiModel } from "@linger/service-kit/local-pi-model";
import {
  type PointerEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useAgentAvatarRecord } from "@/features/rooms/members/actor-avatar-image";
import {
  agentAvatarAppearance,
  resolveAgentAvatarKey,
} from "@/features/rooms/members/agent-avatar";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { localModelsMessages as m } from "./local-models.messages";
import type { LocalModel } from "./local-models-queries";
import type {
  LocalModelMetricPoint,
  LocalModelStaticMetrics,
  LocalModelsStaticMetricsView,
} from "./local-models-static-metrics-queries";

const SPARK_WIDTH = 152;
const SPARK_HEIGHT = 38;
const SPARK_PAD_X = 4;
const SPARK_PAD_TOP = 4;
const SPARK_PLOT_BOTTOM = 30;
const SPARK_AXIS_Y = 34.5;
const SPARK_TICK_BOTTOM = 37.5;

const PERF_CELL_BASE =
  "flex min-w-0 flex-col justify-between text-left @max-[24rem]:px-0 @max-[24rem]:py-3";

const PERF_CELL_POSITION = [
  "pt-2 pr-4 pb-3 pl-0",
  "border-l border-border/45 pt-2 pr-0 pb-3 pl-4 @max-[24rem]:border-t @max-[24rem]:border-l-0",
  "border-t border-border/45 pt-3 pr-4 pb-1 pl-0",
  "border-t border-l border-border/45 pt-3 pr-0 pb-1 pl-4 @max-[24rem]:border-l-0",
] as const;

interface PlottedSparkPoint {
  readonly x: number;
  readonly y: number;
  readonly point: LocalModelMetricPoint;
}

interface AgentDirectoryIndex {
  readonly byManagementId: ReadonlyMap<string, TeamHubTenantAgent>;
  readonly byActorId: ReadonlyMap<string, TeamHubTenantAgent>;
}

/** Finds the static metrics entry belonging to one catalog model row. */
export function matchStaticMetricsForModel(
  model: Pick<LocalModel, "id" | "pi_model" | "name" | "display_name">,
  metricsView: LocalModelsStaticMetricsView | undefined,
): LocalModelStaticMetrics | undefined {
  if (!metricsView?.available || metricsView.models.length === 0) {
    return undefined;
  }
  const byId = metricsView.models.find(
    (item) => item.id === model.id || item.catalog_id === model.id,
  );
  if (byId) return byId;
  if (model.pi_model) {
    const byPi = metricsView.models.find(
      (item) =>
        item.pi_model && sameLocalPiModel(item.pi_model, model.pi_model),
    );
    if (byPi) return byPi;
  }
  const targetName = (model.display_name || model.name).trim().toLowerCase();
  if (!targetName) return undefined;
  return metricsView.models.find(
    (item) => item.display_name.trim().toLowerCase() === targetName,
  );
}

function formatMetricNumber(
  value: number | null | undefined,
  digits = 1,
): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return value.toFixed(digits);
}

function formatCleanGb(value: number): string {
  return value.toFixed(1).replace(/\.0$/, "");
}

function agentInitials(name: string): string {
  const words = name.trim().match(/[\p{L}\p{N}]+/gu) ?? [];
  if (words.length === 0) return "?";
  return words
    .slice(0, 2)
    .map((word) => [...word][0] ?? "")
    .join("")
    .toUpperCase();
}

function SparkPointAvatar({
  agentIndex,
  point,
}: {
  agentIndex: AgentDirectoryIndex;
  point: LocalModelMetricPoint;
}) {
  const matchedAgent =
    (point.agent_id
      ? agentIndex.byManagementId.get(point.agent_id)
      : undefined) ??
    (point.actor_id ? agentIndex.byActorId.get(point.actor_id) : undefined);
  const resolvedActorId = matchedAgent?.actor.id ?? point.actor_id ?? undefined;
  const record = useAgentAvatarRecord(resolvedActorId);
  const displayName =
    matchedAgent?.actor.display_name || point.agent_name || "Agent";
  const avatarKey = resolveAgentAvatarKey({
    actorId: resolvedActorId ?? point.agent_id ?? undefined,
    avatarKey: matchedAgent?.avatar_key ?? record?.avatarKey,
    name: displayName,
    storedKey: record?.avatarKey,
  });
  const appearance = agentAvatarAppearance(avatarKey);
  const uploadedUrl = matchedAgent?.avatar_image_url ?? record?.image;
  const isUploaded = appearance.kind === "image" && Boolean(uploadedUrl);
  const src = isUploaded
    ? uploadedUrl!
    : `/agent-avatars/${appearance.figure}.svg`;
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const showFallback = failedSrc === src;

  return (
    <span
      className="relative inline-flex size-[18px] shrink-0 items-center justify-center overflow-hidden rounded-[20%] shadow-[inset_0_0_0_1px_hsl(var(--town-border)/0.45)]"
      data-fallback={showFallback ? "true" : undefined}
      data-kind={isUploaded ? "image" : "figure"}
      data-spark-avatar=""
      style={{ backgroundColor: appearance.color }}
      title={displayName}
    >
      {showFallback ? (
        <span
          aria-hidden="true"
          className="inline-flex size-full items-center justify-center text-[8px] leading-none font-semibold tracking-[0.02em] text-white [text-shadow:0_1px_1px_rgb(0_0_0/0.18)]"
          data-spark-avatar-fallback=""
        >
          {agentInitials(displayName)}
        </span>
      ) : (
        <img
          alt={displayName}
          className={
            isUploaded
              ? "absolute inset-[12%] block size-[76%] rounded-[14%] object-cover select-none"
              : "block size-full object-cover select-none"
          }
          decoding="async"
          draggable={false}
          onError={() => setFailedSrc(src)}
          src={src}
        />
      )}
    </span>
  );
}

function EmptySparklineAxis() {
  return (
    <div
      aria-hidden="true"
      className="flex w-[152px] flex-col @max-[34rem]:w-[116px]"
      data-sparkline-empty-axis=""
    >
      <div className="h-[38px] w-[152px] @max-[34rem]:h-[29px] @max-[34rem]:w-[116px]">
        <svg
          className="block size-full overflow-visible"
          fill="none"
          height={SPARK_HEIGHT}
          viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
          width={SPARK_WIDTH}
        >
          <line
            className="pointer-events-none stroke-border/75"
            strokeWidth={1}
            x1={SPARK_PAD_X}
            x2={SPARK_WIDTH - SPARK_PAD_X}
            y1={SPARK_AXIS_Y}
            y2={SPARK_AXIS_Y}
          />
          <line
            className="pointer-events-none stroke-border/75"
            strokeWidth={1}
            x1={SPARK_PAD_X}
            x2={SPARK_PAD_X}
            y1={SPARK_AXIS_Y}
            y2={SPARK_TICK_BOTTOM}
          />
          <line
            className="pointer-events-none stroke-border/75"
            strokeWidth={1}
            x1={SPARK_WIDTH - SPARK_PAD_X}
            x2={SPARK_WIDTH - SPARK_PAD_X}
            y1={SPARK_AXIS_Y}
            y2={SPARK_TICK_BOTTOM}
          />
        </svg>
      </div>
    </div>
  );
}

function StaticSparkline({
  agentIndex,
  average,
  points,
  unit,
}: {
  agentIndex: AgentDirectoryIndex;
  average: number | null | undefined;
  points: readonly LocalModelMetricPoint[];
  unit: string;
}) {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [tooltipLeft, setTooltipLeft] = useState(0);

  const validPoints = useMemo(
    () =>
      points.filter(
        (point) =>
          typeof point.value === "number" && Number.isFinite(point.value),
      ),
    [points],
  );

  const { avgY, linePath, plotted } = useMemo(() => {
    if (validPoints.length === 0) {
      return {
        avgY: null as number | null,
        linePath: "",
        plotted: [] as PlottedSparkPoint[],
      };
    }
    const vals = validPoints.map((point) => point.value);
    const minVal = Math.min(...vals);
    const maxVal = Math.max(...vals);
    const span = maxVal - minVal;
    const mapY = (val: number) => {
      const norm = span > 1e-6 ? (val - minVal) / span : 0.5;
      const clamped = Math.max(0, Math.min(1, norm));
      return Number(
        (
          SPARK_PLOT_BOTTOM -
          clamped * (SPARK_PLOT_BOTTOM - SPARK_PAD_TOP)
        ).toFixed(1),
      );
    };
    const nextPlotted: PlottedSparkPoint[] = validPoints.map((point, index) => {
      const x =
        validPoints.length === 1
          ? SPARK_WIDTH / 2
          : SPARK_PAD_X +
            (index / (validPoints.length - 1)) *
              (SPARK_WIDTH - SPARK_PAD_X * 2);
      return {
        x: Number(x.toFixed(1)),
        y: mapY(point.value),
        point,
      };
    });
    const path =
      nextPlotted.length >= 2
        ? nextPlotted
            .map((pt, index) => `${index === 0 ? "M" : "L"}${pt.x} ${pt.y}`)
            .join(" ")
        : "";
    const nextAvgY =
      nextPlotted.length >= 2 &&
      typeof average === "number" &&
      Number.isFinite(average)
        ? mapY(average)
        : null;
    return { avgY: nextAvgY, linePath: path, plotted: nextPlotted };
  }, [average, validPoints]);

  const activePoint =
    hoverIndex !== null && hoverIndex >= 0 && hoverIndex < plotted.length
      ? plotted[hoverIndex]!
      : null;

  const hasAttributedAgent = Boolean(
    activePoint && (activePoint.point.agent_id || activePoint.point.actor_id),
  );

  useLayoutEffect(() => {
    if (!activePoint || !wrapRef.current) return;
    const rect = wrapRef.current.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pxX = (activePoint.x / SPARK_WIDTH) * rect.width;
    const measuredW =
      tooltipRef.current?.offsetWidth || (hasAttributedAgent ? 92 : 64);
    const minLeft = measuredW > rect.width ? rect.width - measuredW : 0;
    const maxLeft = Math.max(minLeft, rect.width - measuredW);
    const clamped = Math.max(minLeft, Math.min(maxLeft, pxX - measuredW / 2));
    setTooltipLeft(Math.round(clamped));
  }, [activePoint, hasAttributedAgent]);

  if (plotted.length === 0) return null;

  const last = plotted[plotted.length - 1]!;

  function handlePointerMove(event: PointerEvent<HTMLDivElement>) {
    const rect = wrapRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const ratio = Math.max(
      0,
      Math.min(1, (event.clientX - rect.left) / rect.width),
    );
    const targetX = ratio * SPARK_WIDTH;
    let bestIndex = 0;
    let bestDist = Number.POSITIVE_INFINITY;
    for (let index = 0; index < plotted.length; index += 1) {
      const dist = Math.abs(plotted[index]!.x - targetX);
      if (dist < bestDist) {
        bestDist = dist;
        bestIndex = index;
      }
    }
    setHoverIndex(bestIndex);
  }

  return (
    <div className="flex w-[152px] flex-col @max-[34rem]:w-[116px]">
      <div
        className="relative h-[38px] w-[152px] cursor-crosshair touch-none select-none @max-[34rem]:h-[29px] @max-[34rem]:w-[116px]"
        data-sparkline-wrap=""
        onPointerLeave={() => setHoverIndex(null)}
        onPointerMove={handlePointerMove}
        ref={wrapRef}
      >
        <svg
          aria-hidden="true"
          className="block size-full overflow-visible text-foreground/62"
          fill="none"
          height={SPARK_HEIGHT}
          viewBox={`0 0 ${SPARK_WIDTH} ${SPARK_HEIGHT}`}
          width={SPARK_WIDTH}
        >
          {avgY !== null ? (
            <line
              className="pointer-events-none stroke-foreground/14"
              strokeDasharray="2 3"
              strokeWidth={1}
              x1={SPARK_PAD_X}
              x2={SPARK_WIDTH - SPARK_PAD_X}
              y1={avgY}
              y2={avgY}
            />
          ) : null}
          <line
            className="pointer-events-none stroke-border/95"
            strokeWidth={1}
            x1={SPARK_PAD_X}
            x2={SPARK_WIDTH - SPARK_PAD_X}
            y1={SPARK_AXIS_Y}
            y2={SPARK_AXIS_Y}
          />
          <line
            className="pointer-events-none stroke-border/95"
            strokeWidth={1}
            x1={SPARK_PAD_X}
            x2={SPARK_PAD_X}
            y1={SPARK_AXIS_Y}
            y2={SPARK_TICK_BOTTOM}
          />
          <line
            className="pointer-events-none stroke-border/95"
            strokeWidth={1}
            x1={SPARK_WIDTH - SPARK_PAD_X}
            x2={SPARK_WIDTH - SPARK_PAD_X}
            y1={SPARK_AXIS_Y}
            y2={SPARK_TICK_BOTTOM}
          />
          {activePoint ? (
            <line
              className="pointer-events-none stroke-foreground/22"
              strokeDasharray="2 2"
              strokeWidth={1}
              x1={activePoint.x}
              x2={activePoint.x}
              y1={2}
              y2={SPARK_AXIS_Y}
            />
          ) : null}
          {linePath ? (
            <path
              d={linePath}
              stroke="currentColor"
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
            />
          ) : null}
          <circle
            className="fill-foreground/72 transition-opacity duration-100 ease-linear motion-reduce:transition-none"
            cx={last.x}
            cy={last.y}
            opacity={activePoint ? 0 : 1}
            r={2}
          />
          {activePoint ? (
            <circle
              className="pointer-events-none fill-foreground/92 stroke-card"
              cx={activePoint.x}
              cy={activePoint.y}
              r={3.5}
              strokeWidth={1.5}
            />
          ) : null}
        </svg>
        <div
          aria-hidden={!activePoint}
          className={cn(
            "pointer-events-none absolute bottom-[calc(100%+6px)] left-0 z-30 inline-flex items-center gap-1.5 rounded-lg border-0 bg-popover text-[11px] leading-[15px] font-medium whitespace-nowrap tabular-nums text-foreground shadow-xl transition-[opacity,transform] duration-[90ms] ease-out motion-reduce:transition-none",
            hasAttributedAgent ? "py-[3px] pr-2 pl-1" : "px-2 py-1",
            activePoint
              ? "translate-y-0 opacity-100"
              : "translate-y-0.5 opacity-0",
          )}
          data-has-avatar={hasAttributedAgent ? "true" : undefined}
          data-sparkline-tooltip=""
          data-visible={activePoint ? "true" : undefined}
          ref={tooltipRef}
          role="tooltip"
          style={{ left: `${tooltipLeft}px` }}
        >
          {activePoint ? (
            <>
              {hasAttributedAgent ? (
                <SparkPointAvatar
                  agentIndex={agentIndex}
                  point={activePoint.point}
                />
              ) : null}
              <span className="font-semibold tracking-[-0.01em]">
                {`${formatMetricNumber(activePoint.point.value, 1)} ${unit}`.trim()}
              </span>
            </>
          ) : null}
        </div>
      </div>
      <div
        className={cn(
          "mt-[3px] flex items-center gap-1 px-0.5 text-[10px] leading-3 font-normal whitespace-nowrap tabular-nums text-muted-foreground",
          plotted.length < 2 ? "justify-center" : "justify-between",
        )}
        data-single={plotted.length < 2 ? "true" : undefined}
        data-spark-axis-row=""
      >
        {plotted.length >= 2 ? (
          <>
            <span>{t(m.performanceAxisOlder)}</span>
            <span>{t(m.performanceAxisLatest)}</span>
          </>
        ) : (
          <span>{t(m.performanceAxisLatest)}</span>
        )}
      </div>
    </div>
  );
}

function SparklineMetricCell({
  agentIndex,
  average,
  cellIndex,
  label,
  points,
  unit,
  valueText,
}: {
  agentIndex: AgentDirectoryIndex;
  average: number | null | undefined;
  cellIndex: 0 | 1 | 2;
  label: string;
  points: readonly LocalModelMetricPoint[];
  unit: string;
  valueText: string;
}) {
  return (
    <div className={cn(PERF_CELL_BASE, PERF_CELL_POSITION[cellIndex])}>
      <span className="text-xs leading-4 font-medium text-foreground">
        {label}
      </span>
      <div className="mt-1.5 flex min-w-0 flex-1 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="inline-flex items-baseline gap-1 whitespace-nowrap">
            <span className="text-[22px] leading-[26px] font-semibold tracking-[-0.02em] tabular-nums text-foreground">
              {valueText}
            </span>
            {valueText !== "—" ? (
              <span className="text-xs leading-4 font-normal text-muted-foreground">
                {unit}
              </span>
            ) : null}
          </span>
        </div>
        <div className="flex shrink-0 items-center justify-end">
          {points.length > 0 ? (
            <StaticSparkline
              agentIndex={agentIndex}
              average={average}
              points={points}
              unit={unit}
            />
          ) : (
            <EmptySparklineAxis />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * Flat borderless 2x2 static performance section mounted inside Settings -> Models
 * expanded details for installed models. Strictly 0 Hz and free of nested cards.
 */
export function LocalModelPerformanceSection({
  agents = [],
  metrics,
}: {
  agents?: readonly TeamHubTenantAgent[];
  metrics: LocalModelStaticMetrics;
}) {
  const t = useT();
  const agentIndex = useMemo<AgentDirectoryIndex>(() => {
    const byManagementId = new Map<string, TeamHubTenantAgent>();
    const byActorId = new Map<string, TeamHubTenantAgent>();
    for (const agent of agents) {
      if (agent.agent_management_id) {
        byManagementId.set(agent.agent_management_id, agent);
      }
      if (agent.actor.id) {
        byActorId.set(agent.actor.id, agent);
      }
    }
    return { byManagementId, byActorId };
  }, [agents]);

  const sampleCount = metrics.sample_count;
  const vramHasVal =
    typeof metrics.vram_gb === "number" && Number.isFinite(metrics.vram_gb);
  const hasVramPct =
    typeof metrics.vram_pct === "number" && Number.isFinite(metrics.vram_pct);
  const hasRequestStats =
    sampleCount > 0 ||
    (typeof metrics.avg_decode_tok_per_sec === "number" &&
      Number.isFinite(metrics.avg_decode_tok_per_sec)) ||
    (typeof metrics.avg_ttft_seconds === "number" &&
      Number.isFinite(metrics.avg_ttft_seconds)) ||
    (typeof metrics.avg_prefill_tok_per_sec === "number" &&
      Number.isFinite(metrics.avg_prefill_tok_per_sec));
  const hasAnyStats = hasRequestStats || vramHasVal || hasVramPct;

  const genVal = formatMetricNumber(metrics.avg_decode_tok_per_sec, 1);
  const ttftVal = formatMetricNumber(metrics.avg_ttft_seconds, 1);
  const prefillVal = formatMetricNumber(metrics.avg_prefill_tok_per_sec, 1);
  const vramVal = vramHasVal ? formatMetricNumber(metrics.vram_gb, 1) : "—";
  const barPct = hasVramPct
    ? Math.max(metrics.vram_pct! > 0 ? 4 : 0, Math.min(100, metrics.vram_pct!))
    : 0;
  const poolKind = metrics.vram_pool_kind ?? "gpu";
  const limitNum =
    typeof metrics.vram_limit_gb === "number" && metrics.vram_limit_gb > 0
      ? formatCleanGb(metrics.vram_limit_gb)
      : null;
  const totalRamNum =
    typeof metrics.total_ram_gb === "number" && metrics.total_ram_gb > 0
      ? formatCleanGb(metrics.total_ram_gb)
      : null;

  let vramTooltipMain = hasVramPct ? `${metrics.vram_pct}%` : "";
  if (hasVramPct && vramHasVal && limitNum) {
    if (poolKind === "metal") {
      vramTooltipMain = t(m.performanceVramGpuCap, {
        limit: limitNum,
        percent: String(metrics.vram_pct),
        used: vramVal,
      });
    } else if (poolKind === "gpu") {
      vramTooltipMain = t(m.performanceVramDedicatedCap, {
        limit: limitNum,
        percent: String(metrics.vram_pct),
        used: vramVal,
      });
    } else {
      vramTooltipMain = t(m.performanceVramRamCap, {
        limit: limitNum,
        percent: String(metrics.vram_pct),
        used: vramVal,
      });
    }
  }

  let vramTooltipNote = "";
  if (poolKind === "metal") {
    vramTooltipNote = totalRamNum
      ? t(m.performanceVramMetalNoteWithRam, { ram: totalRamNum })
      : t(m.performanceVramMetalNote);
  } else if (poolKind === "gpu" && limitNum) {
    vramTooltipNote = t(m.performanceVramDedicatedNote, { limit: limitNum });
  }

  return (
    <section
      aria-label={t(m.performanceHeading)}
      className="mt-4 border-t border-border/45 pt-3.5"
      data-local-model-performance=""
    >
      {sampleCount > 0 ? (
        <div className="mb-1 flex justify-end">
          <span className="text-xs leading-4 font-normal tabular-nums text-muted-foreground">
            {t(m.performanceRequestCount, { count: sampleCount })}
          </span>
        </div>
      ) : null}

      {!hasAnyStats ? (
        <div className="pt-2 pb-1 text-left text-xs leading-4 text-muted-foreground">
          {t(m.performanceEmpty)}
        </div>
      ) : (
        <div
          className="grid grid-cols-2 @max-[24rem]:grid-cols-1"
          data-performance-grid="2x2"
        >
          <SparklineMetricCell
            agentIndex={agentIndex}
            average={metrics.avg_decode_tok_per_sec}
            cellIndex={0}
            label={t(m.performanceGenerationSpeed)}
            points={metrics.decode_points}
            unit="tok/s"
            valueText={genVal}
          />
          <SparklineMetricCell
            agentIndex={agentIndex}
            average={metrics.avg_ttft_seconds}
            cellIndex={1}
            label={t(m.performanceTimeToFirstToken)}
            points={metrics.ttft_points}
            unit="s"
            valueText={ttftVal}
          />
          <SparklineMetricCell
            agentIndex={agentIndex}
            average={metrics.avg_prefill_tok_per_sec}
            cellIndex={2}
            label={t(m.performancePrefill)}
            points={metrics.prefill_points}
            unit="tok/s"
            valueText={prefillVal}
          />

          <div
            className={cn(PERF_CELL_BASE, PERF_CELL_POSITION[3])}
            data-performance-vram-cell=""
          >
            <span className="text-xs leading-4 font-medium text-foreground">
              {t(m.performanceVram)}
            </span>
            <div className="mt-1.5 flex min-w-0 flex-1 items-center justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="inline-flex items-baseline gap-1 whitespace-nowrap">
                  <span className="text-[22px] leading-[26px] font-semibold tracking-[-0.02em] tabular-nums text-foreground">
                    {vramVal}
                  </span>
                  {vramHasVal ? (
                    <span className="text-xs leading-4 font-normal text-muted-foreground">
                      GB
                    </span>
                  ) : null}
                </span>
              </div>
              {hasVramPct ? (
                <div className="flex shrink-0 items-center justify-end">
                  <button
                    aria-label={vramTooltipMain}
                    className="group/vram relative flex w-[152px] cursor-default flex-col border-0 bg-transparent p-0 text-left outline-none @max-[34rem]:w-[116px]"
                    data-performance-vram-bar=""
                    type="button"
                  >
                    <span
                      aria-hidden="true"
                      className="relative block h-2 w-full overflow-hidden rounded-full bg-foreground/8"
                    >
                      <span
                        className={cn(
                          "block h-full rounded-full transition-[width] duration-150 ease-out motion-reduce:transition-none",
                          metrics.vram_pct! >= 85
                            ? "bg-app-warning"
                            : "bg-foreground/78",
                        )}
                        data-tone={
                          metrics.vram_pct! >= 85 ? "warning" : undefined
                        }
                        data-vram-bar-fill=""
                        style={{ width: `${barPct}%` }}
                      />
                      <span
                        className="pointer-events-none absolute inset-y-0 w-px bg-foreground/14 shadow-[1px_0_0_hsl(var(--town-card)/0.35)]"
                        data-vram-tick=""
                        style={{ left: "25%" }}
                      />
                      <span
                        className="pointer-events-none absolute inset-y-0 w-px bg-foreground/14 shadow-[1px_0_0_hsl(var(--town-card)/0.35)]"
                        data-vram-tick=""
                        style={{ left: "50%" }}
                      />
                      <span
                        className="pointer-events-none absolute inset-y-0 w-px bg-foreground/14 shadow-[1px_0_0_hsl(var(--town-card)/0.35)]"
                        data-vram-tick=""
                        style={{ left: "75%" }}
                      />
                    </span>
                    <span
                      className="pointer-events-none absolute right-0 bottom-[calc(100%+8px)] z-30 flex translate-y-0.5 flex-col gap-0.5 rounded-lg border-0 bg-popover px-2 py-[5px] text-[11px] leading-[15px] font-medium whitespace-nowrap tabular-nums text-foreground opacity-0 shadow-xl transition-[opacity,transform] duration-[90ms] ease-out group-hover/vram:translate-y-0 group-hover/vram:opacity-100 group-focus-visible/vram:translate-y-0 group-focus-visible/vram:opacity-100 motion-reduce:transition-none"
                      data-vram-tooltip=""
                      role="tooltip"
                    >
                      <span>{vramTooltipMain}</span>
                      {vramTooltipNote ? (
                        <span className="text-[10px] leading-[13px] font-normal text-muted-foreground">
                          {vramTooltipNote}
                        </span>
                      ) : null}
                    </span>
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
