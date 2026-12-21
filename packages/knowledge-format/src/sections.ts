/**
 * Stable keys for structured model output and section matching. Wiki Markdown
 * stores the generated heading and field text in the language of each page.
 */

/** Session page H2 sections, in page order. */
export const SESSION_SECTIONS = {
  meetingNotes: "Meeting Notes",
  actionItems: "Action Items",
} as const;

/** Historical Session H2 sections retained for reading older persisted pages. */
export const LEGACY_SESSION_SECTIONS = {
  objectiveSummary: "Objective Summary",
  keywords: "Keywords",
  meetingSummary: "Meeting Summary",
  mainTopics: "Main Topics",
  decisionsAndOutcomes: "Decisions And Outcomes",
  pattern: "Pattern",
} as const;

/** Entity page sections that readers outside the Wiki generator look up. */
export const ENTITY_SECTIONS = {
  basicInfo: "Basic Info",
  projectSummary: "Project Summary",
  projectDirections: "Project Directions",
  related: "Related",
  openItems: "Open Items",
  closedItems: "Closed Items",
  interactionHistory: "Interaction History",
  changeLog: "Change Log",
} as const;

/** Entity page H2 sections omitted from reading views when empty. */
export const ENTITY_EMPTY_HIDEABLE_SECTIONS = [
  ENTITY_SECTIONS.basicInfo,
  ENTITY_SECTIONS.projectSummary,
  ENTITY_SECTIONS.projectDirections,
  "Relationship Context",
  "Collaboration Style",
  "Needs And Interests",
  "Needs And Constraints",
  "Overview",
  "Current Understanding",
  ENTITY_SECTIONS.related,
  ENTITY_SECTIONS.openItems,
  ENTITY_SECTIONS.closedItems,
  ENTITY_SECTIONS.interactionHistory,
] as const;

/**
 * Labels that lead the rendered list items of Decisions And Outcomes and
 * Action Items (`- Decision: …`) and their nested fields (`  - Owner: …`).
 */
export const SESSION_ITEM_LABELS = {
  decision: "Decision",
  completed: "Completed",
  action: "Action",
  details: "Details",
  owner: "Owner",
  deadline: "Deadline",
  resources: "Resources",
  priority: "Priority",
  evidence: "Evidence",
} as const;

/** Explicit Action Item priorities, rendered as `Priority: <value>`. */
export const SESSION_ACTION_PRIORITIES = ["high", "medium", "low"] as const;

/** Daily report H2 sections, in page order, before the Sources section. */
export const DAILY_REPORT_SECTIONS = {
  dailyWork: "Daily Work",
  resolvedItems: "Resolved Items",
  unresolvedItems: "Unresolved Items",
  tomorrowFocus: "Tomorrow Focus",
  changesComparedToYesterday: "Changes Compared To Yesterday",
  pattern: "Pattern",
} as const;

/** Weekly report H2 sections, in page order, before the Sources section. */
export const WEEKLY_REPORT_SECTIONS = {
  closedWorks: "Closed Works",
  ongoingWorks: "Ongoing Works",
  openWorks: "Open Works",
  bigChange: "Big Change",
  workIntensity: "Work Intensity",
  pattern: "Pattern",
} as const;

/** The last H2 of a Daily or Weekly report: links to its selected sources. */
export const REPORT_SOURCES_SECTION = "Sources";

/** Leads a Tomorrow Focus item the model proposed rather than one assigned. */
export const SUGGESTED_FOCUS_LABEL = "Suggested focus";

/** The whole body of a rendered section that has no content. */
export const EMPTY_SECTION_TEXT = "None observed.";

/** Only registered Wiki headings and structured field names have aliases.
 * User prose, identifiers, links and JSON properties are never translated. */
const sectionNames = new Map<string, string>([
  ["Basic Info", "\u57fa\u672c\u4fe1\u606f"],
  ["Project Summary", "\u9879\u76ee\u6982\u8981"],
  ["Project Directions", "\u9879\u76ee\u65b9\u5411"],
  ["Relationship Context", "\u5173\u7cfb\u80cc\u666f"],
  ["Collaboration Style", "\u534f\u4f5c\u65b9\u5f0f"],
  ["Needs And Interests", "\u9700\u6c42\u4e0e\u5173\u6ce8"],
  ["Needs And Constraints", "\u9700\u6c42\u4e0e\u7ea6\u675f"],
  ["Overview", "\u6982\u89c8"],
  ["Current Understanding", "\u5f53\u524d\u7406\u89e3"],
  ["Related", "\u76f8\u5173"],
  ["Open Items", "\u5f85\u5904\u7406"],
  ["Closed Items", "\u5df2\u5b8c\u7ed3"],
  ["Interaction History", "\u4e92\u52a8\u8bb0\u5f55"],
  ["Change Log", "\u53d8\u66f4\u8bb0\u5f55"],
  ["Meeting Notes", "\u4f1a\u8bae\u7eaa\u8981"],
  ["Action Items", "\u4e0b\u4e00\u6b65"],
]);
const fieldNames = new Map<string, string>([
  ["Organization", "\u7ec4\u7ec7"],
  ["Role", "\u89d2\u8272"],
  ["Aliases", "\u522b\u540d"],
  ["Email", "\u90ae\u7bb1"],
  ["Work Email", "\u5de5\u4f5c\u90ae\u7bb1"],
  ["Phone", "\u7535\u8bdd"],
  ["Mobile", "\u624b\u673a"],
  ["Office", "\u529e\u516c\u5730\u70b9"],
  ["Address", "\u5730\u5740"],
  ["Company", "\u516c\u53f8"],
  ["Department", "\u90e8\u95e8"],
  ["Location", "\u5730\u70b9"],
  ["Relationship Type", "\u5173\u7cfb\u7c7b\u578b"],
  ["Background", "\u80cc\u666f"],
  ["Lifecycle", "\u5173\u7cfb\u72b6\u6001"],
  ["Current Phase", "\u5f53\u524d\u9636\u6bb5"],
  ["Relationship Health", "\u5173\u7cfb\u72b6\u6001\u8bc4\u4f30"],
  ["Owner", "\u8d1f\u8d23\u4eba"],
  ["Outcome", "\u8fdb\u5c55\u7ed3\u679c"],
  ["Current goal", "\u5f53\u524d\u76ee\u6807"],
  ["Direction", "\u65b9\u5411"],
  ["Last updated", "\u6700\u540e\u66f4\u65b0"],
  ["Action", "\u884c\u52a8\u9879"],
  ["Details", "\u8be6\u60c5"],
  ["Deadline", "\u622a\u6b62\u65f6\u95f4"],
  ["Resources", "\u8d44\u6e90"],
  ["Priority", "\u4f18\u5148\u7ea7"],
  ["Evidence", "\u4f9d\u636e"],
]);

export type WikiOutputLanguage = "en" | "zh-CN";

const sectionKeys = new Map(
  [...sectionNames].map(([key, text]) => [text, key]),
);
const fieldKeys = new Map(
  [...fieldNames].flatMap(
    ([key, text]) =>
      [
        [key.toLowerCase(), key],
        [text, key],
      ] as const,
  ),
);

export function wikiSectionKey(title: string): string {
  return sectionKeys.get(title) ?? title;
}

export function wikiSectionTitle(
  key: string,
  language: WikiOutputLanguage,
): string {
  return language === "zh-CN" ? (sectionNames.get(key) ?? key) : key;
}

export function wikiFieldKey(label: string): string | undefined {
  return fieldKeys.get(label.toLowerCase());
}

export function wikiFieldPrefix(
  key: string,
  language: WikiOutputLanguage,
): string {
  const label = language === "zh-CN" && fieldNames.get(key);
  return label ? label + "\uFF1A" : key + ": ";
}

/** A registered field prefix in either stored format, for Markdown readers. */
export function wikiFieldPattern(key: string): string {
  const localized = fieldNames.get(key);
  if (!localized) throw new Error("Unknown Wiki field");
  return "(?:" + key + "|" + localized + ")[:\\uFF1A][ \\t]*";
}

/** Normalize structured Action Items for parsers only, keeping values verbatim. */
export function canonicalActionLine(line: string): string {
  return line.replace(
    /^([ \t]*(?:[-*+] )?)([^:\uFF1A\n]{1,36})[:\uFF1A][ \t]*/u,
    (prefix, bullet: string, label: string) => {
      const key = wikiFieldKey(label);
      return key && Object.values<string>(SESSION_ITEM_LABELS).includes(key)
        ? bullet + key + ": "
        : prefix;
    },
  );
}
