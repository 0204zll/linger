import type { Message } from "@/i18n/messages";

import gettingStartedCover from "./cover-getting-started.svg";
import wikiCover from "./cover-wiki.svg";
import { libraryGuideMessages as m } from "./library-guides.messages";

export interface LibraryGuide {
  body: Message<string>;
  cover: string;
  id: string;
  minutes: number;
  summary: Message<string>;
  title: Message<string>;
}

/**
 * Read-only guides shipped with the Web client. They are not Documents, so
 * the Wiki never reads them and every empty Library can show them.
 */
export const libraryGuides: readonly LibraryGuide[] = [
  {
    body: m.gettingStartedBody,
    cover: gettingStartedCover,
    id: "getting-started",
    minutes: 5,
    summary: m.gettingStartedSummary,
    title: m.gettingStartedTitle,
  },
  {
    body: m.wikiGuideBody,
    cover: wikiCover,
    id: "how-your-wiki-learns",
    minutes: 3,
    summary: m.wikiGuideSummary,
    title: m.wikiGuideTitle,
  },
];

export function libraryGuidePath(tenantId: string, guideId: string) {
  return `/t/${encodeURIComponent(tenantId)}/library/guides/${encodeURIComponent(guideId)}`;
}
