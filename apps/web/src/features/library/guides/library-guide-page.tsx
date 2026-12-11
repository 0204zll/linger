import { ArrowLeft02Icon } from "@hugeicons/core-free-icons";
import { Link, Navigate, useParams } from "react-router";

import { ReadOnlyBlockNoteDocument } from "@/components/read-only-blocknote-document";
import { Icon } from "@/components/ui/icon";
import { requireRoomRouteParam } from "@/features/rooms/room-route-params";
import { useT } from "@/i18n/use-translation";

import { libraryMessages } from "../library.messages";
import { libraryGuides } from "./library-guides";
import { libraryGuideMessages as m } from "./library-guides.messages";

/** One built-in guide, read-only, in the Library's own column. */
export function LibraryGuidePage() {
  const params = useParams();
  const tenantId = requireRoomRouteParam(params.tenantId, "Tenant");
  const t = useT();
  const libraryPath = `/t/${encodeURIComponent(tenantId)}/library`;
  const guide = libraryGuides.find((item) => item.id === params.guideId);
  if (!guide) return <Navigate replace to={libraryPath} />;
  const title = t(guide.title);
  return (
    <main className="workspace-scrollbar min-w-0 flex-1 overflow-y-auto bg-app-surface [scrollbar-gutter:stable]">
      <img
        alt=""
        className="block h-48 w-full object-cover"
        src={guide.cover}
      />
      <article className="mx-auto max-w-[720px] px-8 pt-8 pb-20">
        <Link
          className="inline-flex items-center gap-1.5 text-sm text-app-muted hover:text-app-ink"
          to={libraryPath}
        >
          <Icon icon={ArrowLeft02Icon} size={16} />
          {t(libraryMessages.backToLibrary)}
        </Link>
        <p className="mt-6 mb-0">
          <span className="inline-block rounded-md bg-app-surface-soft px-2 py-0.5 text-xs text-app-ink">
            {t(m.guideMeta, { minutes: guide.minutes })}
          </span>
        </p>
        <h1 className="mt-3.5 font-(family-name:--app-font-slab) text-[32px] leading-tight font-bold tracking-[-0.015em] text-app-ink">
          {title}
        </h1>
        {/* The renderer pads its own column; line its text up with the title. */}
        <div className="-mx-6 -mt-2">
          <ReadOnlyBlockNoteDocument
            ariaLabel={title}
            documentTitle={title}
            markdown={t(guide.body)}
            presentation="knowledge"
          />
        </div>
      </article>
    </main>
  );
}
