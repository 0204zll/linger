import { Moon02Icon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { computersMessages } from "@/features/local-computer/computers.messages";
import { useDesktopPreventSleep } from "@/features/local-computer/use-desktop-prevent-sleep";
import { useT } from "@/i18n/use-translation";

/**
 * Desktop-only Prevent sleep row mounted lazily inside the bottom-left account
 * popover so browsers never pay for the sleep bridge, messages, or icon in the
 * initial JS chunk.
 */
export function AccountMenuSleepRow() {
  const sleep = useDesktopPreventSleep();
  const t = useT();
  const m = computersMessages;

  if (!sleep.available) return null;

  return (
    <>
      <div className="py-0.5">
        <label className="flex min-h-[34px] w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-[13.5px] text-foreground transition-colors duration-150 hover:bg-accent/60 motion-reduce:transition-none">
          <span className="flex min-w-0 items-center gap-2">
            <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
              <Icon icon={Moon02Icon} size={14} />
            </span>
            <span className="truncate">{t(m.preventSleep)}</span>
          </span>
          <input
            aria-label={t(m.preventSleep)}
            checked={sleep.preventSleep}
            className="agent-connector-switch"
            disabled={sleep.saving}
            onChange={(event) => sleep.toggle(event.target.checked)}
            role="switch"
            type="checkbox"
          />
        </label>
        {sleep.failed ? (
          <p
            className="px-2 pt-0.5 pb-1 text-[11px] text-app-danger"
            role="alert"
          >
            {t(m.preventSleepFailed)}
          </p>
        ) : null}
      </div>
      <div className="mx-1.5 my-1 h-px bg-border/80" />
    </>
  );
}
