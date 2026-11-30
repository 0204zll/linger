/**
 * An Agent's avatar key, stored with the Agent in TeamHub:
 * - `figure:<name>:RRGGBB` shows the named animal character on that background;
 * - `image:RRGGBB` shows the uploaded image on that background.
 * Any other key resolves to a character derived from the Agent, on that
 * character's own background.
 */
export type AgentAvatarKey = string;

/**
 * The animal characters in gallery order, each with the background it was
 * drawn on. Those pairings are the defaults; a palette can recolor any of them.
 * The name is the asset file stem and is what TeamHub stores in the key. Kept
 * as one string because this module is on the initial JavaScript graph.
 */
const AGENT_FIGURES = `
  fox:4167B0 cat:CBA052 rabbit:825F70 penguin:3B6A90 otter:C69D6B elephant:A9A1CE
  owl:537085 frog:BACD92 hedgehog:DFB860 deer:1D61AF raccoon:D7A74B bear:855769
  duck:246C9A tiger:D09B5F koala:AD9FD0 seal:4E7491 sheep:B7CA7E whale:855E70
  turtle:497699 giraffe:C79966 panda:ACA2D4 squirrel:597790 toucan:DEAF54 horse:3267BC
  crocodile:D5A241 flamingo:8C5E73 lion:D7A66A crab:A99BD6 octopus:45729B bat:ADBF7D
  camel:DEAE48 bee:4781AF zebra:DEA861 moose:A6B97C beaver:C3A8D5 snail:E3AE43
  rhino:32609F kangaroo:CB9A3D dolphin:795367 chameleon:32657C goat:C39155 gorilla:988FC2
  sloth:507290 swan:9EB06D boar:EAB648
`
  .trim()
  .split(/\s+/)
  .map((entry) => entry.split(":") as [string, string]);

export type AgentFigure = string;

export const AGENT_FIGURE_NAMES: readonly AgentFigure[] = AGENT_FIGURES.map(
  ([name]) => name,
);

const figureBackgrounds = new Map(AGENT_FIGURES);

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
} {
  const [scheme, first = "", second = ""] = key.split(":");
  if (scheme === "image" && /^[0-9a-fA-F]{6}$/.test(first)) {
    return {
      color: `#${first.toUpperCase()}`,
      figure: AGENT_FIGURE_NAMES[0]!,
      kind: "image",
    };
  }
  if (
    scheme === "figure" &&
    isAgentFigure(first) &&
    /^[0-9a-fA-F]{6}$/.test(second)
  ) {
    return { color: `#${second.toUpperCase()}`, figure: first, kind: "figure" };
  }
  // An unknown key still gets a stable character of its own.
  return agentAvatarAppearance(avatarKeyFromSeed(key));
}

export function avatarKeyFromSeed(seed: string): AgentAvatarKey {
  let hash = 0;
  for (const char of seed) {
    hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  }
  return AGENT_AVATAR_KEYS[hash % AGENT_AVATAR_KEYS.length]!;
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
