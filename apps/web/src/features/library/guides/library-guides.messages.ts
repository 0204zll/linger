import { defineMessages } from "@/i18n/messages";

export const libraryGuideMessages = defineMessages("libraryGuides", {
  examplePages: "Example pages",
  exampleBadge: "Example",
  guideKind: "Guide",
  guideMeta: "Guide · {minutes} min read",
  addFirstPage: "Add your first page",
  addFirstPageHint:
    "Drop files or a folder here, or use New above. Examples step aside once you have your own.",
  sharedEmptyTitle: "Nothing shared with you yet",
  sharedEmptyBody:
    "When Linger shares a page with you, or adds one to a Room you're in, it shows up here.",
  meetingsEmptyTitle: "Record your first meeting",
  meetingsEmptyBody:
    "Start one with New Meeting at the top of your chat list. The recording and transcript land here.",

  gettingStartedTitle: "Getting started with Linger",
  gettingStartedSummary: "Rooms, Library and Wiki in five minutes.",
  gettingStartedBody: `Linger is your own Agent. It learns how you work from your chats, meetings and pages, and helps the way you would. Three places cover almost everything.

## Rooms

Chats with people and Agents. Ask for something in a Room and an Agent does the work on your computer.

## Library

Your pages, imported files and recorded meetings, all in one place. Drop files anywhere on the Library to add them.

## Wiki

Pages Linger writes about the people, projects and topics in your work. You never write them by hand.

## Your first ten minutes

1. Ask Linger to plan your week.
2. Write a page, or import one you already have.
3. Record your next meeting.`,

  wikiGuideTitle: "How your Wiki learns",
  wikiGuideSummary:
    "What Linger reads, what it writes, and when each update arrives.",
  wikiGuideBody: `Your Wiki is a set of pages Linger writes about your work: who you work with, what you are building and what you decided. You don't write it by hand. You give Linger things to read.

## What it reads, and when

- **Profile sources.** Connect an account, upload a file or import from another AI, and Linger starts on your profile right away.
- **Recorded meetings.** Your Wiki starts updating once a meeting's transcript is ready.
- **Your mailbox.** The first update starts shortly after your mailbox finishes its first sync.
- **Chats and Library pages.** Read in the nightly update.

## What it writes

- **Profile:** who you are and what you do.
- **Daily report:** a short summary of each day.
- **Projects and Topics:** what you are working on and what keeps coming up.
- **People and Companies:** who you work with.

## You stay in charge

Edit your profile any time. Every Wiki page lists the sources it was written from, so you can check where a fact came from.`,
});
