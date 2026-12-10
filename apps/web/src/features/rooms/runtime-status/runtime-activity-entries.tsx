import { Copy01Icon, Tick02Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import { cn } from "@/lib/cn";

import {
  activityBlockDetail,
  activityDetailText,
  type ActivityDetailField,
} from "./runtime-activity-details";
import type {
  RuntimeActivityEntry,
  RuntimeActivityPresentation,
} from "./runtime-presentation-events";
import {
  isAbnormalActivityOutcome,
  runtimeActivityOutcomeLabel,
} from "./runtime-live-status";
import { runtimeStatusMessages as m } from "./runtime-status.messages";
import { toolNameLabel } from "./runtime-tool-presentation";

export { hasActivityDetails } from "./runtime-activity-details";

const COPIED_RESET_MS = 1300;

interface ActivityStatusBadgeProps {
  label: string;
  tone: "danger" | "muted";
}

export function ActivityStatusBadge({ label, tone }: ActivityStatusBadgeProps) {
  return (
    <span
      className={cn(
        "shrink-0 text-[11.5px] whitespace-nowrap",
        tone === "danger"
          ? "font-medium text-app-danger"
          : "text-app-activity-muted",
      )}
    >
      {label}
    </span>
  );
}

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
  statusBadge,
}: {
  ariaLabel?: string;
  children: ReactNode;
  copyText?: string;
  diffStats?: { added: number; removed: number };
  headerText?: string;
  monoHeader?: boolean;
  statusBadge?: ActivityStatusBadgeProps;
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
        <div className="flex h-10 items-center justify-between gap-2.5 border-b border-app-activity-hairline-inner bg-card pr-3 pl-4 last:border-b-0">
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
            {statusBadge ? <ActivityStatusBadge {...statusBadge} /> : null}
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

export function ActivityFieldRows({
  fields,
}: {
  fields: readonly ActivityDetailField[];
}) {
  return (
    <dl className="space-y-1">
      {fields.map(({ key, label, text }) => (
        <div className="flex items-baseline gap-3" key={key}>
          <dt className="max-w-[40%] shrink-0 break-words text-app-activity-muted">
            {label}
          </dt>
          <dd
            className={cn(
              "min-w-0 whitespace-pre-wrap break-words",
              key === "script" && "font-mono",
            )}
          >
            {text}
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** Renders published tool details and progress in the shared Activity card. */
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
  const contentBlocks = entries.flatMap((entry) => {
    if (entry.type !== "content") return [];
    const block = activityBlockDetail(t, kind, entry.block);
    return block ? [block] : [];
  });
  const progressNotes = entries.flatMap((entry) => {
    const note = entry.type === "progress" && activityDetailText(entry.detail);
    return note ? [note] : [];
  });
  const copyPayload = contentBlocks
    .flatMap((block) => (block.copyText ? [block.copyText] : []))
    .join("\n\n");
  const isSearchLike = kind === "search" || kind === "browse";
  const heading = contentBlocks.find((block) => block.headerText);
  const statusBadge: ActivityStatusBadgeProps | undefined =
    isAbnormalActivityOutcome(outcome)
      ? {
          label: runtimeActivityOutcomeLabel(t, outcome),
          tone: outcome === "failed" ? "danger" : "muted",
        }
      : undefined;
  const diff = contentBlocks
    .flatMap((block) => (block.isDiff ? [block.text] : []))
    .join("\n");

  return (
    <ActivityPureCard
      ariaLabel={t(m.stepDetails, { title })}
      copyText={isSearchLike ? undefined : copyPayload || undefined}
      diffStats={diff && !statusBadge ? countDiffLines(diff) : undefined}
      headerText={heading?.headerText ?? (tool ? toolNameLabel(tool) : title)}
      monoHeader={heading?.monoHeader}
      statusBadge={statusBadge}
    >
      {contentBlocks.length || progressNotes.length ? (
        <div className="workspace-scrollbar max-h-[248px] overflow-y-auto text-[12px] leading-[1.7] text-app-body">
          {contentBlocks.map((block, index) => (
            <div
              className={cn(
                "space-y-1 border-b border-app-activity-hairline-inner last:border-b-0",
                !block.isDiff &&
                  (isSearchLike ? "px-4 pt-2.5 pb-3" : "px-4 py-[14px]"),
                block.danger && "text-app-danger",
              )}
              key={index}
            >
              {block.label ? (
                <p
                  className={cn(
                    "text-[11px] font-medium text-app-activity-muted",
                    block.isDiff && "px-4 pt-2",
                  )}
                >
                  {block.label}
                </p>
              ) : null}
              {block.text ? (
                block.isDiff ? (
                  <DiffLinesBody diff={block.text} />
                ) : block.monoBody ? (
                  <pre
                    className={cn(
                      "font-mono whitespace-pre-wrap break-words select-text",
                      block.danger ? "text-app-danger" : "text-app-body",
                    )}
                  >
                    <code>{block.text}</code>
                  </pre>
                ) : (
                  <p
                    className={cn(
                      "whitespace-pre-wrap break-words",
                      block.danger ? "text-app-danger" : "text-app-body",
                    )}
                  >
                    {block.text}
                  </p>
                )
              ) : null}
              {block.fields.length ? (
                <ActivityFieldRows fields={block.fields} />
              ) : null}
            </div>
          ))}
          {progressNotes.map((note, index) => (
            <p className="px-4 py-2 text-app-activity-muted" key={index}>
              {/* TeamHub's Task publication uses this fixed display text. */}
              {note === "Working" ? t(m.stateWorking) : note}
            </p>
          ))}
        </div>
      ) : null}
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
