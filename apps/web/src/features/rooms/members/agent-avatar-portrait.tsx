import { useState } from "react";

import { agentAvatarAppearance, type AgentAvatarKey } from "./agent-avatar";

/**
 * An Agent is a rounded square: an animal character, or an uploaded image, on
 * the background color chosen with it.
 */
export function AgentAvatarPortrait({
  avatarKey,
  className = "",
  image,
  presentation = "avatar",
}: {
  /** Reserved for figure motion when animated assets are present. */
  animate?: boolean;
  avatarKey: AgentAvatarKey;
  /** Reserved for figure motion when animated assets are present. */
  blink?: number;
  /** Reserved for figure motion when animated assets are present. */
  cheer?: number;
  className?: string;
  /** Reserved for figure motion when animated assets are present. */
  hold?: boolean;
  /** Uploaded image data URL, shown when the key selects an image. */
  image?: string;
  presentation?: "avatar" | "hero";
}) {
  const appearance = agentAvatarAppearance(avatarKey);
  const uploaded = appearance.kind === "image" && image;
  const src = uploaded ? image : `/agent-avatars/${appearance.figure}.svg`;
  // Fade each portrait in as it paints so swapping the placeholder figure for
  // the uploaded image reads as one soft step, not a pop. Comparing the loaded
  // source to the current one re-arms the fade whenever the source changes.
  const [loadedSrc, setLoadedSrc] = useState<string>();
  const shown = !src || loadedSrc === src;
  return (
    <span
      className={`agent-avatar-tile ${className}`}
      data-kind={uploaded ? "image" : "figure"}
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
