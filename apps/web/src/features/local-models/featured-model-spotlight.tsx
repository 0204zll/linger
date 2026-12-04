import { Cancel01Icon, LinkSquare02Icon } from "@hugeicons/core-free-icons";
import {
  INKLING_2_MINI_ANNOUNCEMENT_URL,
  INKLING_2_MINI_HF_URL,
} from "@linger/service-kit/featured-models";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { ThinkingMachinesMark } from "./local-model-brand-icon";
import {
  baselineSavingsCopy,
  recommendationStripItems,
} from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import type { LocalModel } from "./local-models-queries";

const INKLING_TITLE = "Inkling 2 Mini";
const FEATURED_SPOTLIGHT_STORAGE_KEY =
  "linger.models.dismissedSpotlight:inkling-2-mini";

export function isFeaturedSpotlightDismissed(): boolean {
  try {
    return window.localStorage.getItem(FEATURED_SPOTLIGHT_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function dismissFeaturedSpotlight(): void {
  try {
    window.localStorage.setItem(FEATURED_SPOTLIGHT_STORAGE_KEY, "1");
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

/**
 * Editorial partner frame for Thinking Machines' Inkling 2 Mini at the top of
 * the local model library. Wraps the matching `ModelRow` when present so
 * status, progress, details and actions stay in one place, and falls back to a
 * partner highlight when the Computer's catalog does not include it.
 */
export function FeaturedModelSpotlight({
  children,
  model,
  onDismiss,
}: {
  children?: ReactNode;
  model?: LocalModel;
  onDismiss: () => void;
}) {
  const t = useT();
  const hasEntry = Boolean(children);
  const stripItems = model ? recommendationStripItems(model, t) : [];
  const savings = model ? baselineSavingsCopy(model, t) : undefined;
  const stripParts = savings ? [...stripItems, savings] : stripItems;

  return (
    <section
      aria-label={t(m.featuredSpotlightRegion)}
      className="overflow-hidden rounded-2xl bg-card shadow-sm"
      data-featured-spotlight="inkling-2-mini"
      data-in-catalog={hasEntry ? "true" : "false"}
    >
      <div
        className={cn(
          "flex flex-col gap-2 bg-muted/35 px-4 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-4",
          hasEntry && "border-b border-border/50",
        )}
      >
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {!hasEntry ? <ThinkingMachinesMark className="mt-0.5" /> : null}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5 text-xs">
              <span className="font-medium text-foreground/80">
                {t(m.featuredByThinkingMachines)}
              </span>
            </div>
            {hasEntry && stripParts.length > 0 ? (
              <p
                className="mt-0.5 truncate text-xs text-muted-foreground"
                data-recommendation-strip=""
                title={stripParts.join(" · ")}
              >
                {stripParts.join(" · ")}
              </p>
            ) : null}
            {!hasEntry ? (
              <h2 className="mt-1 text-sm font-medium text-foreground">
                {INKLING_TITLE}
              </h2>
            ) : null}
            {!hasEntry ? (
              <p className="mt-1 text-xs text-muted-foreground">
                {t(m.featuredNotInCatalog)}
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
          <a
            className="inline-flex items-center gap-1 font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            href={INKLING_2_MINI_ANNOUNCEMENT_URL}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span>{t(m.featuredReadAnnouncement)}</span>
            <Icon className="shrink-0" icon={LinkSquare02Icon} size={13} />
          </a>
          <a
            className="inline-flex items-center gap-1 font-medium text-muted-foreground transition-colors duration-150 hover:text-foreground focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            href={INKLING_2_MINI_HF_URL}
            rel="noopener noreferrer"
            target="_blank"
          >
            <span>{t(m.featuredHuggingFace)}</span>
            <Icon className="shrink-0" icon={LinkSquare02Icon} size={13} />
          </a>
          <button
            aria-label={t(m.featuredDismiss)}
            className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
            data-voice-close
            onClick={onDismiss}
            title={t(m.featuredDismiss)}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </div>
      </div>
      {children ? <div>{children}</div> : null}
    </section>
  );
}
