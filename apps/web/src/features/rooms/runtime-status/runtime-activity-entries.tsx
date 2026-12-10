import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import type { Message } from "@/i18n/messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import type {
  RuntimeActivityEntry,
  RuntimeActivityPresentation,
} from "./runtime-presentation-events";
import { runtimeActivityOutcomeLabel } from "./runtime-live-status";
import { runtimeStatusMessages as m } from "./runtime-status.messages";

const COPIED_RESET_MS = 1300;

const blockLabels = new Map<string, Message<string>>([
  ["input", m.blockInput],
  ["output", m.blockOutput],
  ["error", m.blockError],
  ["command", m.toolCommand],
  ["path", m.blockPath],
  ["file", m.blockFile],
  ["query", m.blockQuery],
  ["url", m.blockUrl],
  ["patch", m.blockPatch],
  ["diff", m.blockDiff],
  ["plan", m.blockPlan],
  ["result", m.blockResult],
  ["response", m.blockResponse],
  ["details", m.details],
  ["arguments", m.blockArguments],
]);

/**
 * Pure white hairline card shared across every Activity detail surface:
 * pure card-white header (`40px`, inner hairline divider), zero gray fill,
 * zero shadow, and an optional copy action with 1.3s green check confirmation.
 */
export function ActivityPureCard({
  ariaLabel,
  children,
  copyText,
  diffStats,
  headerText,
  monoHeader = false,
}: {
  ariaLabel?: string;
  children: ReactNode;
  copyText?: string;
  diffStats?: { added: number; removed: number };
  headerText?: string;
  monoHeader?: boolean;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), COPIED_RESET_MS);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const handleCopy = () => {
    if (!copyText) return;
    void writeClipboardText(copyText)
      .then(() => {
        if (mountedRef.current) setCopied(true);
      })
      .catch(() => {
        // Leave copy state untouched when clipboard access fails.
      });
  };

  return (
    <section
      aria-label={ariaLabel}
      className="activity-doc-card mt-[10px] mb-[6px] overflow-hidden rounded-[10px] border border-app-activity-hairline bg-card"
    >
      {headerText ? (
        <div className="flex h-10 items-center justify-between gap-2.5 border-b border-app-activity-hairline-inner bg-card pr-3 pl-4">
          <div className="flex min-w-0 items-baseline gap-2">
            <span
              className={cn(
                "min-w-0 truncate font-normal text-app-activity-muted",
                monoHeader ? "font-mono text-[12.2px]" : "text-[13px]",
              )}
              title={headerText}
            >
              {headerText}
            </span>
            {diffStats && (diffStats.added > 0 || diffStats.removed > 0) ? (
              <span className="shrink-0 font-mono text-[11.5px] whitespace-nowrap">
                <span className="mr-1 text-app-activity-diff-add">
                  +{diffStats.added}
                </span>
                <span className="text-app-activity-diff-del">
                  -{diffStats.removed}
                </span>
              </span>
            ) : null}
          </div>
          {copyText ? (
            <button
              aria-label={copied ? t(m.copiedDetails) : t(m.copyDetails)}
              className={cn(
                "inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[6px] transition-[background-color,color,transform] duration-150 hover:bg-app-activity-hover active:scale-[0.92] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus",
                copied
                  ? "text-app-activity-diff-add"
                  : "text-app-activity-chevron hover:text-app-ink",
              )}
              onClick={handleCopy}
              title={copied ? t(m.copiedDetails) : t(m.copyDetails)}
              type="button"
            >
              <Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />
            </button>
          ) : null}
        </div>
      ) : null}
      {children}
    </section>
  );
}

/** Reports whether a step carries detail payload worth expanding into a card. */
export function hasActivityDetails(
  entries: readonly RuntimeActivityEntry[],
  outcome?: RuntimeActivityPresentation["outcome"],
): boolean {
  if (entries.length > 0) return true;
  return (
    outcome === "failed" || outcome === "canceled" || outcome === "declined"
  );
}

/**
 * Renders one Activity step's daemon-published entries inside the unified pure
 * white hairline card, preserving full wrapped commands, allowlisted input
 * metadata, progress notes, error blocks, and outcome labels.
 */
export function RuntimeActivityEntries({
  entries,
  kind = "tool",
  outcome,
  title,
  tool,
}: {
  entries: readonly RuntimeActivityEntry[];
  kind?: RuntimeActivityPresentation["kind"];
  outcome?: RuntimeActivityPresentation["outcome"];
  title: string;
  tool: string;
}) {
  const t = useT();
  const translateBlockLabel = (label: string) => {
    const message = blockLabels.get(label.toLowerCase());
    return message ? t(message) : label;
  };
  const contentBlocks = entries.flatMap((entry) =>
    entry.type === "content" ? [entry.block] : [],
  );
  const progressNotes = entries.flatMap((entry) =>
    entry.type === "progress" ? [entry.detail] : [],
  );
  const copyPayload = contentBlocks
    .map((block) => block.content)
    .filter(Boolean)
    .join("\n\n");
  const isSearchLike = kind === "search" || kind === "browse";

  return (
    <ActivityPureCard
      ariaLabel={t(m.stepDetails, { title })}
      copyText={isSearchLike ? undefined : copyPayload || undefined}
      headerText={tool || title}
      monoHeader={Boolean(tool)}
    >
      <div className="workspace-scrollbar max-h-[248px] overflow-y-auto px-4 py-[14px]">
        <div className="space-y-2.5 text-[12px] leading-[1.7] text-app-body">
          {contentBlocks.map((block, index) => (
            <div
              className="space-y-1"
              key={`${block.format}:${block.label ?? ""}:${index}`}
            >
              {block.label ? (
                <p className="text-[11px] font-medium text-app-activity-muted">
                  {translateBlockLabel(block.label)}
                </p>
              ) : null}
              {block.format === "text" ? (
                <p
                  className={cn(
                    "whitespace-pre-wrap break-words",
                    block.label?.toLowerCase() === "error"
                      ? "text-app-danger"
                      : "text-app-body",
                  )}
                >
                  {block.content}
                </p>
              ) : (
                <pre className="workspace-scrollbar max-w-full overflow-x-auto font-mono text-[12px] leading-[1.7] whitespace-pre-wrap break-words text-app-body">
                  <code>{block.content}</code>
                </pre>
              )}
            </div>
          ))}
          {progressNotes.map((note, index) => (
            <p
              className="text-[12px] text-app-activity-muted"
              key={`${note}:${index}`}
            >
              {/* TeamHub's Task publication uses this fixed display text. */}
              {note === "Working" ? t(m.stateWorking) : note}
            </p>
          ))}
          {outcome ? (
            <p
              className={cn(
                "text-[12px]",
                outcome === "failed"
                  ? "text-app-danger"
                  : "text-app-activity-muted",
              )}
            >
              {runtimeActivityOutcomeLabel(t, outcome)}
            </p>
          ) : null}
        </div>
      </div>
    </ActivityPureCard>
  );
}

/** Renders color-coded unified diff lines inside a pure white hairline card. */
export function DiffLinesBody({ diff }: { diff: string }) {
  const lines = diff.replace(/\n+$/, "").split("\n");
  return (
    <div className="workspace-scrollbar max-h-[248px] overflow-y-auto py-2 font-mono text-[12px] leading-[1.7]">
      {lines.map((line, index) => {
        const added = line.startsWith("+") && !line.startsWith("+++");
        const removed = line.startsWith("-") && !line.startsWith("---");
        return (
          <div
            className={cn(
              "px-4 py-px whitespace-pre-wrap break-words",
              added &&
                "bg-app-activity-diff-add-surface text-app-activity-diff-add",
              removed &&
                "bg-app-activity-diff-del-surface text-app-activity-diff-del",
              !added && !removed && "text-app-body",
            )}
            key={index}
          >
            {line || " "}
          </div>
        );
      })}
    </div>
  );
}

/** Counts added/removed lines in a diff snippet for inline `+N -M` display. */
export function countDiffLines(diff: string): {
  added: number;
  removed: number;
} {
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) removed += 1;
  }
  return { added, removed };
}
