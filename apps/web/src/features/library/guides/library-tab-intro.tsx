import { Mic01Icon, Share08Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { libraryGuideMessages as m } from "./library-guides.messages";

const intros = {
  meetings: {
    body: m.meetingsEmptyBody,
    icon: Mic01Icon,
    title: m.meetingsEmptyTitle,
  },
  shared: {
    body: m.sharedEmptyBody,
    icon: Share08Icon,
    title: m.sharedEmptyTitle,
  },
} as const;

/**
 * An empty Shared with me or Meetings tab: what arrives there and where it
 * comes from, in the same bar as My pages' first-page bar so switching tabs
 * only swaps the bar.
 */
export function LibraryTabIntro({ kind }: { kind: keyof typeof intros }) {
  const t = useT();
  const intro = intros[kind];
  return (
    <section className="mt-4 mb-16 flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-app-border-strong bg-app-surface-soft/40 p-3">
      <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-app-border bg-app-surface text-app-ink">
        <Icon icon={intro.icon} size={16} />
      </span>
      <div className="min-w-0 flex-1">
        <h3 className="m-0 text-sm font-medium text-app-ink">
          {t(intro.title)}
        </h3>
        <p className="m-0 text-xs text-app-muted">{t(intro.body)}</p>
      </div>
    </section>
  );
}
