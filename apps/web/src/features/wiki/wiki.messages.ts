import { defineMessages } from "@/i18n/messages";

/** The Wiki pages: the Profile and Wiki tabs, collections and sidebar trees. */
export const wikiMessages = defineMessages("wiki", {
  // The Wiki home: its two tabs and the overview of generated pages.
  title: "Wiki",
  views: "Wiki views",
  profileTab: "Profile",
  loadingProfile: "Loading Profile…",
  backToWiki: "Back to Wiki",
  viewAll: "View all",
  pagesUnavailable: "Pages are unavailable.",
  dailyReport: "Daily report",
  loadingReports: "Loading reports…",
  reportsUnavailable: "Reports are unavailable.",
  noDailyReports: "No daily reports yet.",
  noProjects: "No projects yet.",
  noTopics: "No topics yet.",
  noPeople: "No people yet.",
  noCompanies: "No companies yet.",

  // Collections and the directory beside an opened page.
  timeline: "Timeline",
  projects: "Projects",
  topics: "Topics",
  people: "People",
  companies: "Companies",
  loadingTimeline: "Loading timeline…",
  collectionUnavailable: "Wiki collection unavailable.",
  searchProjects: "Search projects",
  searchTopics: "Search topics",
  searchPeople: "Search people",
  searchCompanies: "Search companies",
  noProjectsMatch: "No projects match “{query}”.",
  noTopicsMatch: "No topics match “{query}”.",
  noPeopleMatch: "No people match “{query}”.",
  noCompaniesMatch: "No companies match “{query}”.",
  noGeneratedProjects: "No generated projects yet.",
  noGeneratedTopics: "No generated topics yet.",
  noGeneratedPeople: "No generated people yet.",
  noGeneratedCompanies: "No generated companies yet.",
  projectFiles: "Projects files",
  topicFiles: "Topics files",
  peopleFiles: "People files",
  companyFiles: "Companies files",
  directory: "Wiki directory",
  loadingDocuments: "Loading Wiki Documents…",
  documentsUnavailable: "Wiki Documents are unavailable.",
  retryWiki: "Retry Wiki",
  keep: "Keep",
  keepPage: "Keep {title}",
  deletePage: "Delete {title}",

  // The sidebar trees: generated pages and Meetings.
  pages: "Pages",
  noGeneratedPages: "No generated pages yet.",
  meetingsTree: "Meetings tree",
  expandMeetings: "Expand Meetings",
  collapseMeetings: "Collapse Meetings",
  openMeetings: "Open Meetings",
  loadingMeetings: "Loading Meetings…",
  retryMeetings: "Retry Meetings",
  meetingsUnavailable: "Meetings are unavailable.",
  noMeetings: "No completed meetings yet.",
  meetingsOn: "Meetings on {date}",
  meetingLabel: "Meeting {date} {time}",
  meetingTitle: "Meeting · {date} {time}",
  meetingWhen: "Meeting {when}",

  // Daily and Weekly report cards.
  openTimelineToRead: "Open the timeline to read this report.",
  dailyReportFor: "Daily report {day}",
  weeklyReportFor: "Weekly report {day}",
  openDaily: "Open Daily for {day}",
  openWeekly: "Open Weekly for {day}",
  noDailyReport: "No daily report for this day.",
  noWeeklyReport: "No weekly report for this week.",
  next: "Next",

  // The Profile tab.
  background: "Background",
  employment: "Employment",
  education: "Education",
  communicationStyle: "Communication style",
  workingStyle: "Working style",
  preferences: "Preferences",
  writingStyle: "Writing style",
  profileChanged:
    "Your Profile changed while you were editing, perhaps because Another Me updated it. Cancel to see the latest version, then edit again.",
  retryProfile: "Retry Profile",
  organization: "Organization",
  email: "Email",
  profileDetails: "Profile details",
  updatingProfile: "Another Me is updating your profile",
  profileContent: "Profile content",
  profileSection: "Profile section",
  gettingToKnowYou: "Getting to know you…",
  profileEmpty: "Your profile is not available yet.",
  editProfile: "Edit profile",
  editYourProfile: "Edit your profile",
  editProfileForm: "Edit Profile",
  editHint:
    "Keep the five <code>##</code> sections. Under Background, <code>### Employment</code> and <code>### Education</code> (or <code>### Timeline</code>) list <code>- years · organization</code> entries newest first with years only (<code>2019</code> start, <code>–2013</code> end, <code>≤2013</code> ended by then, <code>Present</code> ongoing); any other <code>###</code> starts a point.",
  profileMarkdown: "Profile Markdown",

  // The Sources row of the Profile infobox.
  sources: "Sources",
  sourcesHint: "Another Me learns from these to write this page",
  profileSources: "Profile sources",
  connectSource: "Connect {app}",
  reconnectSource: "Reconnect {app}",
  connectedSource: "{app} · {account} — connected",
  connectedAccount: "Connected account",
  addSource: "Add source",

  // A refresh that is writing pages, or paused after a failure.
  writingWiki: "Another Me is writing your Wiki",
  updatePaused: "Wiki couldn't update right now.",
  updatePausedComputerOffline:
    "Wiki hasn't updated because your Computer was offline. Open Linger on your Computer to resume.",
  updatePausedSignIn:
    "Wiki update paused — sign in to your local Runtime to resume.",
  updatePausedIncompatible:
    "Wiki update paused — update your local Runtime or check its model setting.",
  updatePausedRuntimeUnavailable:
    "Wiki update paused — your local Runtime isn't ready right now.",
  openComputerSettings: "Open Settings › Computers",
  dismissUpdateNotice: "Dismiss Wiki update notice",

  // A page the running refresh has written but not published.
  notWrittenYet: "This page is not written yet.",
  notPublished: "This page was not published.",
  notPublishedHint: "Not published yet. This page may still change.",
  generating: "Generating",

  // Links between Wiki pages.
  linkNotWikiPage: "This link does not point to an available Wiki page.",
  linkCouldNotOpen:
    "This linked Wiki page could not be opened. It may be unavailable or you may no longer have access. Please try again.",
});
