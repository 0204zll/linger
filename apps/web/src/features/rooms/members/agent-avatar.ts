/**
 * An Agent's avatar key, stored with the Agent in TeamHub:
 * - `figure:<name>:RRGGBB` shows the named character on that background;
 * - `image:RRGGBB` shows the uploaded image on that background.
 * Any other key resolves to a character derived from the Agent, on that
 * character's own background.
 */
export type AgentAvatarKey = string;

export type AgentAvatarMotion = "bob" | "pulse" | "sway";

/**
 * The curated characters come in three families of 27: music notes, beats, and
 * band instruments. A character's name is its family and number (`note_01`),
 * the asset file stem, and what TeamHub stores in the key. The gallery
 * interleaves the families; each character's default background is the one it
 * was drawn on, and a palette can recolor any of them. Kept as one string
 * because this module is on the initial JavaScript graph.
 */
const FIGURE_FAMILIES: readonly (readonly [string, AgentAvatarMotion])[] = [
  ["note", "bob"],
  ["beat", "pulse"],
  ["band", "sway"],
];
const FIGURE_BACKGROUNDS = `
  DA785A DA785A DA785A C5AFDC C5AFDC C5AFDC 2B476F 2B476F 5673B0 698470
  698470 698470 FAEAD7 FAEAD7 FAEAD7 97A593 6C86AF 6C86AF 5673B0 5673B0
  5673B0 393A45 393A45 393A45 F8BA4F F8BA4F F8BA4F 6C86AF 6C86AF FAEAD7
  DA775A DA785A DA785A C5AFDC C5AFDC C5AFDC FAD183 F8BA4F F8BA4F 393A44
  5673B0 2B476F C4AEDB C5AFDC C5AFDC 6B8572 97A593 97A593 6E89B1 6C86AF
  6C86AF DC785B DA785A DA785A C4AEDB C5AFDC C5AFDC 2C4870 2B476F 5673B0
  6A8571 698470 698470 FBEBD7 FAEAD7 FAEAD7 96A492 97A593 DA785A 5573B1
  5673B0 6C86AF C6AFDD 2B476F 698470 373943 DA785A DA785A F7BA50 698470
  5673B0
`;

const AGENT_FIGURES = FIGURE_BACKGROUNDS.trim()
  .split(/\s+/)
  .map((color, index): readonly [string, string, AgentAvatarMotion] => {
    const [family, motion] = FIGURE_FAMILIES[index % FIGURE_FAMILIES.length]!;
    const number = String(Math.floor(index / FIGURE_FAMILIES.length) + 1);
    return [`${family}_${number.padStart(2, "0")}`, color, motion] as const;
  });

export type AgentFigure = string;

export const AGENT_FIGURE_NAMES: readonly AgentFigure[] = AGENT_FIGURES.map(
  ([name]) => name,
);

const figureBackgrounds = new Map(
  AGENT_FIGURES.map(([name, color]) => [name, color] as const),
);
const figureMotions = new Map(
  AGENT_FIGURES.map(([name, , motion]) => [name, motion] as const),
);

export function figureKey(figure: AgentFigure, color?: string): AgentAvatarKey {
  return `figure:${figure}:${normalizeHex(color ?? figureBackgrounds.get(figure)!)}`;
}

export function imageKey(color: string): AgentAvatarKey {
  return `image:${normalizeHex(color)}`;
}

/** Every character on its drawn background, for pickers and seeded defaults. */
export const AGENT_AVATAR_KEYS: readonly AgentAvatarKey[] =
  AGENT_FIGURE_NAMES.map((figure) => figureKey(figure));

function isAgentFigure(value: string): value is AgentFigure {
  return figureBackgrounds.has(value);
}

function isAgentAvatarKey(value: string): value is AgentAvatarKey {
  const figure = /^figure:([a-z0-9_]+):[0-9a-fA-F]{6}$/.exec(value);
  if (figure) return isAgentFigure(figure[1]!);
  return /^image:[0-9a-fA-F]{6}$/.test(value);
}

/** How a key renders: a character or an uploaded image, on a background. */
export function agentAvatarAppearance(key: AgentAvatarKey): {
  color: string;
  figure: AgentFigure;
  kind: "figure" | "image";
  motion: AgentAvatarMotion;
} {
  const [scheme, first = "", second = ""] = key.split(":");
  if (scheme === "image" && /^[0-9a-fA-F]{6}$/.test(first)) {
    const figure = AGENT_FIGURE_NAMES[0]!;
    return {
      color: `#${first.toUpperCase()}`,
      figure,
      kind: "image",
      motion: figureMotions.get(figure)!,
    };
  }
  if (
    scheme === "figure" &&
    isAgentFigure(first) &&
    /^[0-9a-fA-F]{6}$/.test(second)
  ) {
    return {
      color: `#${second.toUpperCase()}`,
      figure: first,
      kind: "figure",
      motion: figureMotions.get(first)!,
    };
  }
  // An unknown key still gets a stable character of its own.
  return agentAvatarAppearance(avatarKeyFromSeed(key));
}

// The starter Agents keep these characters (TeamHub's
// agentregistry/starter/*.json), so a derived avatar never repeats them in a
// fresh workspace.
const STARTER_FIGURES: ReadonlySet<AgentFigure> = new Set([
  "beat_27",
  "note_14",
]);

export function avatarKeyFromSeed(seed: string): AgentAvatarKey {
  let hash = 0;
  for (const char of seed) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  // Step past a starter's character instead of changing the modulus, so every
  // other derived avatar stays the one it already was.
  let index = hash % AGENT_FIGURE_NAMES.length;
  while (STARTER_FIGURES.has(AGENT_FIGURE_NAMES[index]!)) {
    index = (index + 1) % AGENT_FIGURE_NAMES.length;
  }
  return AGENT_AVATAR_KEYS[index]!;
}

/** A new Agent draws one of the characters at random, on its own background. */
export function randomAgentAvatarKey(): AgentAvatarKey {
  return AGENT_AVATAR_KEYS[
    Math.floor(Math.random() * AGENT_AVATAR_KEYS.length)
  ]!;
}

const AVATAR_STORAGE_KEY = "linger.agent-avatar-keys";

function readStoredAgentAvatarKey(actorId: string): AgentAvatarKey | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const value = readAvatarMap()[actorId];
    return typeof value === "string" && isAgentAvatarKey(value)
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

export function storeAgentAvatarKey(
  actorId: string,
  avatarKey: AgentAvatarKey,
) {
  if (typeof window === "undefined") return;
  try {
    const parsed = readAvatarMap();
    parsed[actorId] = avatarKey;
    window.localStorage.setItem(AVATAR_STORAGE_KEY, JSON.stringify(parsed));
  } catch {
    // Avatar persistence is a visual preference, not an authority.
  }
}

function readAvatarMap(): Record<string, string> {
  const raw = window.localStorage.getItem(AVATAR_STORAGE_KEY);
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  return parsed && typeof parsed === "object"
    ? (parsed as Record<string, string>)
    : {};
}

/**
 * The key an Agent renders with: the caller's, then TeamHub's record, then
 * this browser's last choice, then one derived from the Agent's identity.
 * Unknown keys are skipped so the Agent's own identity picks its character.
 */
export function resolveAgentAvatarKey({
  actorId,
  avatarKey,
  name,
  storedKey,
}: {
  actorId?: string;
  avatarKey?: string;
  name: string;
  storedKey?: string;
}): AgentAvatarKey {
  if (avatarKey && isAgentAvatarKey(avatarKey)) return avatarKey;
  if (storedKey && isAgentAvatarKey(storedKey)) return storedKey;
  if (actorId) {
    const stored = readStoredAgentAvatarKey(actorId);
    if (stored) return stored;
    return avatarKeyFromSeed(actorId);
  }
  return avatarKeyFromSeed(name.trim() || "agent");
}

function normalizeHex(color: string) {
  const hex = color.replace(/^#/, "").toUpperCase();
  return /^[0-9A-F]{6}$/.test(hex) ? hex : AGENT_FIGURES[0]![1];
}
