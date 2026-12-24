import type {
  TeamHubMessage,
  TeamHubRoomListItem,
} from "@/features/teamhub/teamhub-types";
import {
  SOURCE_LANGUAGE,
  type Language,
  type Translate,
} from "@/i18n/language";

import { agentOpeningMessages as m } from "./agent-opening.messages";
import { cardPromptsMessages } from "./card-prompts.messages";
import type { DecisionMessageCard } from "./room-message-card-contract";

type Question = NonNullable<
  DecisionMessageCard["question"]
>["questions"][number];
type OpeningOption = Extract<keyof typeof m, `opening_${string}`>;

const openingOptions = (Object.keys(m) as (keyof typeof m)[]).filter(
  (key): key is OpeningOption => key.startsWith("opening_"),
);

function openingOptionKeys(card: DecisionMessageCard) {
  const [question] = card.question?.questions ?? [];
  if (
    card.kind !== "question" ||
    card.expires_at ||
    card.question?.questions.length !== 1 ||
    question?.id !== "q1" ||
    question.input !== "radio" ||
    question.options?.length !== 3
  ) {
    return;
  }
  const keys = question.options.map(({ id, label }, index) =>
    openingOptions.find(
      (key) =>
        key === id ||
        // Older openings assigned their IDs by position.
        (card.title === m.title.source &&
          question.prompt === m.question.source &&
          id === `o${index + 1}` &&
          m[key].source === label),
    ),
  );
  if (keys.every((key) => key !== undefined) && new Set(keys).size === 3)
    return keys;
}

export function isBlankAgentOpeningCard(card: DecisionMessageCard): boolean {
  return openingOptionKeys(card) !== undefined;
}

/** The display copy keeps the original IDs, including in answered notices. */
export function displayAgentOpeningQuestion(
  card: DecisionMessageCard,
  question: Question,
  t: Translate,
): Question {
  const keys = openingOptionKeys(card);
  if (!keys) return question;
  return {
    ...question,
    prompt: t(m.question),
    options: question.options.map((option, index) => ({
      ...option,
      label: t(m[keys[index]!]),
    })),
  };
}

/**
 * Blank Agent openings are stored in canonical English. When a Human clicks a
 * preset option in another UI language, submit the localized label so TeamHub
 * hands off that language to the Agent.
 */
export function openingSubmissionAnswers(
  card: DecisionMessageCard,
  answers: Record<string, string | string[]>,
  language: Language,
  t: Translate,
): Record<string, string | string[]> {
  if (language === SOURCE_LANGUAGE) return answers;
  const keys = openingOptionKeys(card);
  const question = card.question?.questions[0];
  if (!keys || !question) return answers;
  const chosen = answers[question.id];
  if (typeof chosen !== "string") return answers;
  const index = question.options?.findIndex((option) => option.id === chosen);
  if (index === undefined || index < 0) return answers;
  return { ...answers, [question.id]: t(m[keys[index]!]) };
}

function greetingName(body: string, template: string): string | undefined {
  const [start, end] = template.split("{name}") as [string, string];
  if (!body.startsWith(start) || !body.endsWith(end)) return;
  const name = body.slice(start.length, -end.length);
  if (name && !/[\s@]/u.test(name)) return name;
}

function openingGreetingBody(message: TeamHubMessage): string | undefined {
  const segment = message.segments[0];
  if (
    message.author.kind !== "agent" ||
    message.message_kind !== "conversation" ||
    message.card ||
    message.card_title ||
    message.routine_name ||
    message.attachments.length ||
    message.context_messages?.length ||
    message.reply_to_message_id ||
    message.segments.length !== 1 ||
    segment?.type !== "text"
  ) {
    return;
  }
  return segment.content;
}

const OPENING_SEED_WINDOW_MS = 5_000;
const OPENING_SEED_CLOCK_SKEW_MS = 1_000;

export interface AgentOpeningGreetingContext {
  readonly directPeerId?: string;
  /**
   * True when the caller knows earlier messages exist before `message` in the
   * Room (for example `index > 0` or `canLoadOlder === true` on a timeline
   * page containing `message`). Prevents any room-creation timestamp fallback
   * from suppressing a later reply.
   */
  readonly hasEarlierMessages?: boolean;
  /**
   * True only when the message is confirmed to be the earliest message in the
   * Room (`index === 0` and no older pages remain).
   */
  readonly isEarliestInRoom?: boolean;
  readonly next?: TeamHubMessage;
  /**
   * Direct Room `created_at` ISO timestamp, used only as a fallback for
   * detached views rendered outside the parent timeline (such as a Thread root
   * without cached parent history or `LinkedSourceMessagePanel` for an older
   * unloaded message): `PostAgentOpening` writes the greeting in the same DB
   * transaction as the Direct Room.
   */
  readonly roomCreatedAt?: string;
}

/**
 * Identifies TeamHub's server-seeded Agent opening greetings posted by
 * `collaboration.PostAgentOpening` (without a `local_run_id` or model turn):
 * - Another Me direct chat: `"Hi {name}, I'm Linger — your personal AI."`
 * - Uninitialized General Agent direct chat: `"Hi {name}, I'm your new Agent. ..."`
 *
 * Requires verified opening context in a direct chat with the author so a real
 * local Agent reply reproducing the same text later in a conversation never
 * loses its single-request metrics button:
 * 1. Adjacent matching opening card (`profile_setup_apps` or blank-agent
 *    opening question card) authored by `directPeerId` in the same room; OR
 * 2. Confirmed start-of-room opening position (`isEarliestInRoom: true`) in
 *    that direct room when the adjacent card is absent (e.g. pagination
 *    boundary or a room holding only the opening message); OR
 * 3. For detached views (`next` and timeline position unavailable, and not
 *    known to have earlier messages), `message.created_at` matching the Direct
 *    Room's `created_at` within the transactional seed window.
 */
export function isServerSeededAgentOpeningGreeting(
  message: TeamHubMessage,
  context: AgentOpeningGreetingContext = {},
): boolean {
  const {
    directPeerId,
    hasEarlierMessages = false,
    isEarliestInRoom = false,
    next,
    roomCreatedAt,
  } = context;
  if (!directPeerId || message.author.id !== directPeerId) return false;

  const body = openingGreetingBody(message);
  if (body === undefined) return false;

  const isAnotherMeTemplate =
    greetingName(body, m.anotherMeGreeting.source) !== undefined;
  const isBlankAgentTemplate =
    greetingName(body, m.blankGreeting.source) !== undefined;
  if (!isAnotherMeTemplate && !isBlankAgentTemplate) return false;

  if (next) {
    const opening = next.card;
    if (
      opening?.intent === "decision_requested" &&
      next.room_id === message.room_id &&
      next.author.id === directPeerId &&
      opening.requester?.id === directPeerId
    ) {
      if (opening.kind === "profile_setup_apps" && isAnotherMeTemplate) {
        return true;
      }
      if (isBlankAgentOpeningCard(opening) && isBlankAgentTemplate) {
        return true;
      }
    }
    return false;
  }

  if (isEarliestInRoom) return true;
  if (hasEarlierMessages) return false;

  if (roomCreatedAt) {
    const roomCreatedMs = Date.parse(roomCreatedAt);
    const messageCreatedMs = Date.parse(message.created_at);
    if (Number.isFinite(roomCreatedMs) && Number.isFinite(messageCreatedMs)) {
      const deltaMs = messageCreatedMs - roomCreatedMs;
      if (
        deltaMs >= -OPENING_SEED_CLOCK_SKEW_MS &&
        deltaMs <= OPENING_SEED_WINDOW_MS
      ) {
        return true;
      }
    }
  }

  return false;
}

/** Both opening messages are posted together. The adjacent card identifies
 * the template even after the Agent is renamed or the card is answered. */
export function displayAgentOpeningGreeting(
  message: TeamHubMessage,
  next: TeamHubMessage | undefined,
  directPeerId: string | undefined,
  t: Translate,
): string | undefined {
  // The greeting only needs the adjacent decision identity, even in a partial history.
  const opening = next?.card;
  const body = openingGreetingBody(message);
  if (
    !directPeerId ||
    body === undefined ||
    opening?.intent !== "decision_requested" ||
    next?.room_id !== message.room_id ||
    next.author.id !== directPeerId ||
    opening.requester?.id !== directPeerId ||
    message.author.id !== directPeerId
  ) {
    return;
  }

  if (opening.kind === "profile_setup_apps") {
    const name = greetingName(body, m.anotherMeGreeting.source);
    if (name === "there") return t(m.anotherMeGreetingUnnamed);
    if (name) return t(m.anotherMeGreeting, { name });
  }
  if (isBlankAgentOpeningCard(opening)) {
    const name = greetingName(body, m.blankGreeting.source);
    if (name === "there") return t(m.blankGreetingUnnamed);
    if (name) return t(m.blankGreeting, { name });
  }
}

/**
 * Localizes TeamHub's built-in opening card prompts and greetings in a Direct
 * Room's latest-message preview (sidebar rows and desktop notices), while
 * leaving ordinary messages untouched.
 */
export function displayRoomLatestMessage(
  room: Pick<TeamHubRoomListItem, "kind" | "direct_peer" | "latest_message">,
  t: Translate,
): string {
  const latest = room.latest_message;
  if (!latest) return "";
  const raw = latest.raw_message;
  if (
    room.kind !== "direct" ||
    latest.author.kind !== "agent" ||
    (room.direct_peer &&
      (room.direct_peer.kind !== "agent" ||
        latest.author.id !== room.direct_peer.id))
  ) {
    return raw;
  }
  if (raw === m.title.source && latest.room_seq <= 2) return t(m.title);
  if (raw === cardPromptsMessages.profileSetupApps.source) {
    return t(cardPromptsMessages.profileSetupApps);
  }
  if (raw === cardPromptsMessages.profileSetupSources.source) {
    return t(cardPromptsMessages.profileSetupSources);
  }
  if (latest.room_seq === 1) {
    const blankName = greetingName(raw, m.blankGreeting.source);
    if (blankName === "there") return t(m.blankGreetingUnnamed);
    if (blankName) return t(m.blankGreeting, { name: blankName });
    const anotherMeName = greetingName(raw, m.anotherMeGreeting.source);
    if (anotherMeName === "there") return t(m.anotherMeGreetingUnnamed);
    if (anotherMeName) return t(m.anotherMeGreeting, { name: anotherMeName });
  }
  return raw;
}
