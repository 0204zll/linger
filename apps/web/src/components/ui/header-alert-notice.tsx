import { AlertCircleIcon, Cancel01Icon } from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/cn";

export interface HeaderAlertNoticeAction {
  readonly label: string;
  readonly to: string;
}

export interface HeaderAlertNoticeProps {
  readonly action?: HeaderAlertNoticeAction;
  readonly className?: string;
  readonly dismissLabel: string;
  readonly onDismiss: () => void;
  readonly text: string;
}

/**
 * Collapsed header alert icon that reveals a floating card on hover, keyboard
 * focus, or click/tap. Mouse hover and click-pinned states stay separate so
 * clicking a hovered icon pins it open instead of immediately closing it, and
 * pointer-triggered focus does not race the first tap on touch devices.
 */
export function HeaderAlertNotice({
  action,
  className,
  dismissLabel,
  onDismiss,
  text,
}: HeaderAlertNoticeProps) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pinned, setPinned] = useState(false);
  const suppressFocusRef = useRef(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const open = hovered || focused || pinned;

  function close(): void {
    setHovered(false);
    setFocused(false);
    setPinned(false);
  }

  useEffect(() => {
    if (!open) return;
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      const trigger = wrapperRef.current?.querySelector<HTMLButtonElement>(
        "button[aria-expanded]",
      );
      const focusInside = wrapperRef.current?.contains(document.activeElement);
      close();
      if (focusInside && trigger && document.activeElement !== trigger) {
        suppressFocusRef.current = true;
        trigger.focus();
        suppressFocusRef.current = false;
      }
    }
    function handlePointerDown(event: PointerEvent): void {
      if (!wrapperRef.current?.contains(event.target as Node)) {
        close();
      }
    }
    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [open]);

  return (
    <div
      className={cn("relative shrink-0", className)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocused(false);
          // Only unpin when focus moves to another element outside the wrapper;
          // clicking non-focusable text inside the popover blurs with
          // relatedTarget === null, and outside taps are closed by pointerdown.
          if (event.relatedTarget !== null) {
            setPinned(false);
          }
        }
      }}
      onFocus={() => {
        if (suppressFocusRef.current) {
          suppressFocusRef.current = false;
          return;
        }
        setFocused(true);
      }}
      onPointerEnter={(event) => {
        if (event.pointerType === "touch") return;
        setHovered(true);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "touch") return;
        setHovered(false);
      }}
      ref={wrapperRef}
    >
      <Button
        aria-expanded={open}
        aria-label={text}
        className="!rounded-lg border-0 text-app-danger"
        onClick={() => {
          suppressFocusRef.current = false;
          if (pinned) {
            close();
            return;
          }
          setPinned(true);
        }}
        onPointerCancel={() => {
          suppressFocusRef.current = false;
        }}
        onPointerDown={() => {
          suppressFocusRef.current = true;
        }}
        onPointerLeave={() => {
          suppressFocusRef.current = false;
        }}
        onPointerUp={() => {
          suppressFocusRef.current = false;
        }}
        size="compactIcon"
        tone="ghost"
        type="button"
      >
        <Icon icon={AlertCircleIcon} size={16} />
      </Button>
      {open ? (
        <div className="absolute top-full right-0 z-30 pt-1.5">
          <div
            className="flex w-72 items-start gap-2 rounded-xl bg-app-surface px-3 py-2.5 text-xs text-app-ink shadow-lg"
            role="alert"
          >
            <span
              aria-hidden="true"
              className="mt-1.5 size-1.5 shrink-0 rounded-full bg-app-danger"
            />
            <div className="min-w-0 flex-1 leading-5">
              <p>{text}</p>
              {action ? (
                <Link
                  className="mt-1 inline-block font-medium text-app-link underline-offset-2 hover:underline"
                  onClick={close}
                  to={action.to}
                >
                  {action.label}
                </Link>
              ) : null}
            </div>
            <Button
              aria-label={dismissLabel}
              className="-mt-0.5 -mr-1 size-7 shrink-0 text-app-subtle hover:text-app-ink"
              data-voice-close=""
              onClick={() => {
                close();
                onDismiss();
              }}
              size="compactIcon"
              title={dismissLabel}
              tone="ghost"
              type="button"
            >
              <Icon icon={Cancel01Icon} size={14} />
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
