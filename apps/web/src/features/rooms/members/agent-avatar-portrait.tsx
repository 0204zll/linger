import { useEffect, useState } from "react";

import { agentAvatarAppearance, type AgentAvatarKey } from "./agent-avatar";

const CHEER_HOLD_MS = 1400;

/**
 * An Agent is a rounded square: a curated character, or an uploaded image, on
 * the background color chosen with it. Figure motion runs only while the
 * caller marks the portrait active, held, or cheering so idle avatars stay
 * still.
 */
export function AgentAvatarPortrait({
  animate = false,
  avatarKey,
  cheer = 0,
  className = "",
  hold = false,
  image,
  presentation = "avatar",
}: {
  /** Play the character's subtle motion while active or hovered. */
  animate?: boolean;
  avatarKey: AgentAvatarKey;
  /** Reserved for blink cues when frame-based motion assets are present. */
  blink?: number;
  /** Each new value plays the character's motion briefly. */
  cheer?: number;
  className?: string;
  /** Keep the character's motion active until released. */
  hold?: boolean;
  /** Uploaded image data URL, shown when the key selects an image. */
  image?: string;
  presentation?: "avatar" | "hero";
}) {
  const appearance = agentAvatarAppearance(avatarKey);
  const uploaded = appearance.kind === "image" && image;
  const src = uploaded ? image : `/agent-avatars/${appearance.figure}.webp`;
  // Fade each portrait in as it paints so swapping the placeholder figure for
  // the uploaded image reads as one soft step, not a pop. Comparing the loaded
  // source to the current one re-arms the fade whenever the source changes.
  const [loadedSrc, setLoadedSrc] = useState<string>();
  const shown = !src || loadedSrc === src;
  const [settledCheer, setSettledCheer] = useState(0);
  useEffect(() => {
    if (!cheer) return;
    const settle = window.setTimeout(
      () => setSettledCheer(cheer),
      CHEER_HOLD_MS,
    );
    return () => window.clearTimeout(settle);
  }, [cheer]);
  const cheering = cheer > 0 && cheer !== settledCheer;
  const moving = !uploaded && (animate || hold || cheering);
  return (
    <span
      className={`agent-avatar-tile ${className}`}
      data-kind={uploaded ? "image" : "figure"}
      data-motion={moving ? appearance.motion : undefined}
      data-presentation={presentation}
      style={{ backgroundColor: appearance.color }}
    >
      <img
        alt=""
        decoding="async"
        loading="lazy"
        draggable={false}
        onLoad={() => setLoadedSrc(src)}
        src={src}
        style={{
          opacity: shown ? 1 : 0,
          transition: "opacity 200ms ease",
        }}
      />
    </span>
  );
}
