import {
  ArrowRight01Icon,
  BubbleChatIcon,
  File01Icon,
  Mic01Icon,
} from "@hugeicons/core-free-icons";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";

import { buttonClassName } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  libraryGuidePath,
  libraryGuides,
} from "@/features/library/guides/library-guides";
import { anotherMeQueryOptions } from "@/features/rooms/room-queries";
import type { SourcePane } from "@/features/settings/account-more-dialog";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Message } from "@/i18n/messages";
import { formatLocale } from "@/i18n/language";
import { useT, useTranslation } from "@/i18n/use-translation";
import { dayKey } from "@/lib/date-format";
import { formatMeetingWeekday } from "@/features/memory/meetings-calendar";

import companiesCover from "./art/cover-companies.svg";
import dailyCover from "./art/cover-daily.svg";
import peopleCover from "./art/cover-people.svg";
import profileCover from "./art/cover-profile.svg";
import projectsCover from "./art/cover-projects.svg";
import topicsCover from "./art/cover-topics.svg";
import type { WikiCollection } from "./wiki-display-state";
import { wikiMessages as m } from "./wiki.messages";

type IntroKind = "daily" | WikiCollection;

const intros: Record<
  IntroKind,
  {
    body: Message<string>;
    cover: string;
    label: Message<string>;
    path: string;
    tile: Message<string>;
    title: Message<string>;
  }
> = {
  daily: {
    label: m.dailyReport,
    body: m.dailyIntroBody,
    cover: dailyCover,
    path: "graph",
    tile: m.dailyTile,
    title: m.dailyIntroTitle,
  },
  projects: {
    label: m.projects,
    body: m.projectsIntroBody,
    cover: projectsCover,
    path: "projects",
    tile: m.projectsTile,
    title: m.projectsIntroTitle,
  },
  topics: {
    label: m.topics,
    body: m.topicsIntroBody,
    cover: topicsCover,
    path: "topics",
    tile: m.topicsTile,
    title: m.topicsIntroTitle,
  },
  contacts: {
    label: m.people,
    body: m.peopleIntroBody,
    cover: peopleCover,
    path: "contacts",
    tile: m.peopleTile,
    title: m.peopleIntroTitle,
  },
  clients: {
    label: m.companies,
    body: m.companiesIntroBody,
    cover: companiesCover,
    path: "clients",
    tile: m.companiesTile,
    title: m.companiesIntroTitle,
  },
};

const card =
  "rounded-xl bg-app-surface px-4 py-3 text-left shadow-outline transition-colors hover:bg-app-surface-soft/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none";

function WikiGuideLink({ tenantId }: { tenantId: string }) {
  const t = useT();
  const guide = libraryGuides.find(
    (item) => item.id === "how-your-wiki-learns",
  );
  if (!guide) return null;
  return (
    <Link
      className="inline-flex items-center gap-1 text-sm text-app-muted hover:text-app-ink"
      to={libraryGuidePath(tenantId, guide.id)}
    >
      {t(guide.title)}
      <Icon icon={ArrowRight01Icon} size={14} />
    </Link>
  );
}

/** Where Linger reads from, each with when it is read. */
function useFeedActions(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const roomId = useQuery(anotherMeQueryOptions(client, tenantId)).data
    ?.room_id;
  const tenant = `/t/${encodeURIComponent(tenantId)}`;
  // Meetings start from New Meeting in the chats and land in Another Me's.
  const chat = roomId
    ? `${tenant}/rooms/${encodeURIComponent(roomId)}/chat`
    : `${tenant}/rooms`;
  return [
    { hint: m.feedChatHint, icon: BubbleChatIcon, label: m.feedChat, to: chat },
    {
      hint: m.feedMeetingHint,
      icon: Mic01Icon,
      label: m.feedMeeting,
      to: chat,
    },
    {
      hint: m.feedPageHint,
      icon: File01Icon,
      label: m.feedPage,
      to: `${tenant}/library`,
    },
  ];
}

function WikiFeedActions({ tenantId }: { tenantId: string }) {
  const t = useT();
  const actions = useFeedActions(tenantId);
  return (
    <div className="flex flex-wrap justify-center gap-3">
      {actions.map((action) => (
        <Link
          className={`${card} w-[220px]`}
          key={action.label.id}
          to={action.to}
        >
          <span className="block text-sm font-medium text-app-ink">
            {t(action.label)}
          </span>
          <span className="mt-0.5 block text-xs text-app-muted">
            {t(action.hint)}
          </span>
        </Link>
      ))}
    </div>
  );
}

/** An empty Daily report or Wiki collection: what will appear and what feeds it. */
export function WikiCollectionIntro({
  kind,
  tenantId,
}: {
  kind: IntroKind;
  tenantId: string;
}) {
  const t = useT();
  const intro = intros[kind];
  return (
    <section className="flex flex-col items-center pt-10 pb-16 text-center">
      <img
        alt=""
        className="h-[140px] w-[280px] rounded-xl"
        src={intro.cover}
      />
      <h2 className="mt-6 font-(family-name:--app-font-slab) text-xl font-medium text-app-ink">
        {t(intro.title)}
      </h2>
      <p className="mt-2 max-w-[460px] text-sm leading-normal text-app-muted">
        {t(intro.body)}
      </p>
      <div className="mt-6">
        <WikiFeedActions tenantId={tenantId} />
      </div>
    </section>
  );
}

/**
 * A Wiki home card's title row, as Library titles a section.
 */
export function WikiCardHeader({ title }: { title: string }) {
  return (
    <div className="wiki-card-header">
      <h2 className="wiki-card-title">{title}</h2>
    </div>
  );
}

const collectionKinds: WikiCollection[] = [
  "projects",
  "topics",
  "contacts",
  "clients",
];

/**
 * The Wiki tab before anything was written: the home's cards in their places,
 * each led by its section's cover and opening its intro, then the ways to give
 * Linger something to read.
 */
export function WikiOverviewIntro({ tenantId }: { tenantId: string }) {
  const { language, t } = useTranslation();
  const locale = formatLocale(language);
  // Tonight's report is the first; its tile dates it as the reports will be.
  const today = dayKey(new Date());
  const base = `/t/${encodeURIComponent(tenantId)}/library/wiki`;
  const cover = (kind: IntroKind) => (
    <span className="wiki-card-cover" data-kind={kind}>
      <img alt="" src={intros[kind].cover} />
    </span>
  );
  return (
    <>
      <div className="wiki-overview">
        <Link className="wiki-card" to={`${base}/${intros.daily.path}`}>
          {cover("daily")}
          <WikiCardHeader title={t(m.dailyReport)} />
          <div className="wiki-card-rows">
            <span className="wiki-card-row" data-latest="">
              <span className="meeting-date-tile" data-today="">
                <span>{formatMeetingWeekday(today, locale)}</span>
                <span>{Number(today.slice(8))}</span>
              </span>
              <span className="wiki-card-text">
                <span className="wiki-daily-summary">
                  {t(m.dailyFirstReport)}
                </span>
              </span>
            </span>
            <span
              aria-hidden="true"
              className="wiki-card-row"
              data-placeholder=""
            />
            <span
              aria-hidden="true"
              className="wiki-card-row"
              data-placeholder=""
            />
          </div>
        </Link>
        <div className="wiki-overview-cards">
          {collectionKinds.map((kind) => (
            <Link
              className="wiki-card"
              key={kind}
              to={`${base}/${intros[kind].path}`}
            >
              {cover(kind)}
              <WikiCardHeader title={t(intros[kind].label)} />
              <p className="wiki-card-caption">{t(intros[kind].tile)}</p>
            </Link>
          ))}
        </div>
      </div>
      <WikiOverviewFeed tenantId={tenantId} />
    </>
  );
}

/** Below an unwritten Wiki tab, in one row: the ways to feed the Wiki. */
function WikiOverviewFeed({ tenantId }: { tenantId: string }) {
  const t = useT();
  const actions = useFeedActions(tenantId);
  return (
    <section className="mt-4 mb-8 flex flex-wrap items-center gap-2 rounded-xl bg-app-surface p-3 pl-4 shadow-outline">
      <div className="min-w-56 flex-1">
        <p className="m-0 text-sm font-semibold text-app-ink">
          {t(m.feedPrompt)}
        </p>
        <p className="m-0 text-xs text-app-muted">{t(m.feedHint)}</p>
      </div>
      {actions.map((action) => (
        <Link
          className={buttonClassName({ size: "compact", tone: "subtle" })}
          key={action.label.id}
          to={action.to}
        >
          <Icon icon={action.icon} size={14} />
          {t(action.label)}
        </Link>
      ))}
    </section>
  );
}

/** An empty Profile: each way to add a first source opens its own pane. */
export function WikiProfileIntro({
  accounts,
  onPick,
  tenantId,
}: {
  /** Whether any account app can be connected here. */
  accounts: boolean;
  onPick: (pane: SourcePane) => void;
  tenantId: string;
}) {
  const t = useT();
  const sources = [
    ...(accounts
      ? [
          {
            hint: m.sourceAccountsHint,
            label: m.sourceAccounts,
            pane: "accounts" as const,
          },
        ]
      : []),
    { hint: m.sourceFilesHint, label: m.sourceFiles, pane: "files" as const },
  ];
  return (
    <section>
      <img
        alt=""
        className="block h-[150px] w-full rounded-xl object-cover"
        src={profileCover}
      />
      <h2 className="mt-6 font-(family-name:--app-font-slab) text-xl font-medium text-app-ink">
        {t(m.profileIntroTitle)}
      </h2>
      <p className="mt-2 text-sm leading-normal text-app-muted">
        {t(m.profileIntroBody)}
      </p>
      <div className="mt-5 grid gap-2.5">
        {sources.map((source) => (
          <button
            className={`${card} flex items-center justify-between gap-3`}
            key={source.pane}
            onClick={() => onPick(source.pane)}
            type="button"
          >
            <span>
              <span className="block text-sm font-medium text-app-ink">
                {t(source.label)}
              </span>
              <span className="mt-0.5 block text-xs text-app-muted">
                {t(source.hint)}
              </span>
            </span>
            <Icon
              className="shrink-0 text-app-muted"
              icon={ArrowRight01Icon}
              size={16}
            />
          </button>
        ))}
      </div>
      <div className="mt-4">
        <WikiGuideLink tenantId={tenantId} />
      </div>
    </section>
  );
}
