import type { ReactNode } from "react";

import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { computersMessages } from "./computers.messages";
import { useDesktopPreventSleep } from "./use-desktop-prevent-sleep";

/**
 * Mirrors the desktop tray's Prevent Sleep toggle inside Settings › General
 * and Settings › Computers for this computer, staying synced with tray and
 * popover changes.
 */
export function DesktopPreventSleep({
  hint,
  renderGroup,
  rowClassName,
}: {
  hint?: string | null;
  renderGroup?: (content: ReactNode) => ReactNode;
  rowClassName?: string;
}) {
  const t = useT();
  const { available, failed, preventSleep, saving, toggle } =
    useDesktopPreventSleep();

  if (!available) return null;

  const title = t(computersMessages.preventSleep);
  const resolvedHint =
    hint === null ? null : (hint ?? t(computersMessages.preventSleepHint));

  const content = (
    <div>
      <label
        className={cn(
          "flex min-h-14 w-full cursor-pointer items-center gap-4 px-4 py-3 transition-colors duration-150 hover:bg-muted/45 motion-reduce:transition-none",
          rowClassName,
        )}
      >
        <span className="min-w-0 flex-1 text-left">
          <span className="block text-sm font-medium text-foreground">
            {title}
          </span>
          {resolvedHint ? (
            <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">
              {resolvedHint}
            </span>
          ) : null}
        </span>
        <input
          aria-label={title}
          checked={preventSleep}
          className="agent-connector-switch"
          disabled={saving}
          onChange={(event) => toggle(event.target.checked)}
          role="switch"
          type="checkbox"
        />
      </label>
      {failed ? (
        <p className="px-4 pb-3 text-xs text-app-danger" role="alert">
          {t(computersMessages.preventSleepFailed)}
        </p>
      ) : null}
    </div>
  );

  return renderGroup ? renderGroup(content) : content;
}
