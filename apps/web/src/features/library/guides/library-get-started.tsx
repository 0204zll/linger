import { Upload04Icon } from "@hugeicons/core-free-icons";
import { Link } from "react-router";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { libraryMessages } from "../library.messages";
import { WorkspaceFileIcon } from "../workspace-file-icon";
import { libraryGuidePath, libraryGuides } from "./library-guides";
import { libraryGuideMessages as m } from "./library-guides.messages";

/**
 * An empty My pages: the built-in guides as example rows in the file list,
 * then how to add a page of one's own: New above, or a drop on the Library's
 * drop target around it.
 */
export function LibraryGetStarted({ tenantId }: { tenantId: string }) {
  const t = useT();
  return (
    <>
      <div aria-label={t(m.examplePages)} className="workspace-file-list">
        {libraryGuides.map((guide) => (
          <div className="workspace-file-row" key={guide.id}>
            <Link
              className="workspace-file-name"
              to={libraryGuidePath(tenantId, guide.id)}
            >
              <WorkspaceFileIcon filename={`${t(guide.title)}.md`} />
              <span className="min-w-0">
                <span className="flex items-center gap-2">
                  <strong className="truncate">{t(guide.title)}</strong>
                  <span className="shrink-0 rounded-md bg-app-warning/10 px-1.5 text-xs text-app-warning">
                    {t(m.exampleBadge)}
                  </span>
                </span>
                <span className="workspace-file-context">
                  {t(guide.summary)}
                </span>
              </span>
            </Link>
            <span className="text-xs text-app-muted">{t(m.guideKind)}</span>
          </div>
        ))}
      </div>

      <div className="mt-3 mb-16 flex flex-wrap items-center gap-3 rounded-xl border border-dashed border-app-border-strong bg-app-surface-soft/40 p-3">
        <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-app-border bg-app-surface text-app-ink">
          <Icon icon={Upload04Icon} size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium text-app-ink">
            {t(m.addFirstPage)}
          </span>
          <span className="block text-xs text-app-muted">
            {t(m.addFirstPageHint)}
          </span>
        </span>
      </div>
    </>
  );
}

/** Recent before anything was opened: the guides, each with its cover. */
export function LibraryGuideRecents({ tenantId }: { tenantId: string }) {
  const t = useT();
  return (
    <section
      aria-label={t(libraryMessages.recent)}
      className="workspace-recent"
    >
      <h3 className="workspace-recent-title">{t(libraryMessages.recent)}</h3>
      <div className="workspace-recent-cards">
        {libraryGuides.map((guide) => (
          <Link
            className="flex min-w-0 flex-col overflow-hidden rounded-2xl border border-app-border bg-app-surface transition-colors hover:border-app-border-strong focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            key={guide.id}
            to={libraryGuidePath(tenantId, guide.id)}
          >
            <img
              alt=""
              className="block h-24 w-full object-cover"
              src={guide.cover}
            />
            <span className="flex min-w-0 flex-col gap-1 px-4 pt-3 pb-3.5">
              <span className="truncate text-sm font-medium text-app-ink">
                {t(guide.title)}
              </span>
              <span className="text-xs text-app-muted">
                {t(m.guideMeta, { minutes: guide.minutes })}
              </span>
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}
