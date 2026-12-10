/**
 * An Agent's avatar key, stored with the Agent in TeamHub:
 * - `figure:<name>:RRGGBB` shows the named animal character on that background;
 * - `image:RRGGBB` shows the uploaded image on that background.
 * Any other key resolves to a character derived from the Agent, on that
 * character's own background.
 */
export type AgentAvatarKey = string;

export type AgentAvatarMotion =
  | "bob"
  | "breathe"
  | "float"
  | "glide"
  | "hop"
  | "prowl"
  | "pulse"
  | "step"
  | "sway";

/**
 * The curated characters in gallery order, each with the background it was
 * drawn on and its motion family. Those pairings are the defaults; a palette
 * can recolor any of them. The name is the asset file stem and is what TeamHub
 * stores in the key. Kept as one string because this module is on the initial
 * JavaScript graph.
 */
const AGENT_FIGURES = `
  panther:3B6969:prowl pelican:3D618B:bob chameleon:AC5E4F:sway dandelion:5A7D7B:sway hermit_crab:BA8C3E:step polar_bear:BA4734:breathe
  giraffe:4E6488:bob fox:356B70:prowl stingray:35558A:glide kiwi:415E4A:bob lavender:576C88:sway moose:3C5C44:prowl
  axolotl:4B6188:float crane:744C3B:sway narwhal:317277:glide cotton_boll:69898C:sway octopus:7C4B56:float pitcher_plant:8B4543:sway
  zebra:D2A356:bob whale:216A7A:glide broccoli:A6483D:sway meerkat:4D747B:bob starfish:3A629A:pulse frog:4A644E:hop
`
  .trim()
  .split(/\s+/)
  .map((entry) => entry.split(":") as [string, string, AgentAvatarMotion]);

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
  const figure = /^figure:([a-z_]+):[0-9a-fA-F]{6}$/.exec(value);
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
const STARTER_FIGURES: ReadonlySet<AgentFigure> = new Set(["crane", "fox"]);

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
