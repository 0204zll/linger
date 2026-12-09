import { ArrowDown01Icon } from "@hugeicons/core-free-icons";
import {
  Children,
  isValidElement,
  lazy,
  type ReactElement,
  type ReactNode,
  Suspense,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";

import { Icon } from "@/components/ui/icon";

export interface SelectItemProps {
  children: ReactNode;
  disabled?: boolean;
  /** Optional section heading rendered above contiguous items sharing this group label. */
  group?: string;
  /** A visual divider before this option, outside its interactive area. */
  separated?: boolean;
  /** Compact label rendered in the trigger when selected; falls back to `children`. */
  triggerLabel?: ReactNode;
  value: string;
}

const SelectPopup = lazy(() =>
  import("./select-popup").then((module) => ({ default: module.SelectPopup })),
);

export function Select({
  align,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
  autoFocus,
  id,
  "aria-label": ariaLabel,
  children,
  className = "",
  disabled = false,
  onValueChange,
  placeholder,
  popupClassName,
  value,
  variant = "field",
}: {
  align?: "auto" | "left" | "right";
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
  autoFocus?: boolean;
  id?: string;
  "aria-label": string;
  children: ReactNode;
  className?: string;
  disabled?: boolean;
  onValueChange: (value: string) => void;
  placeholder?: string;
  popupClassName?: string;
  value: string;
  /** "pill" is the compact filter trigger; "subtle" is a quiet micro-chip; "field" matches form inputs. */
  variant?: "field" | "pill" | "subtle";
}) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxId = useId();
  const [open, setOpen] = useState(false);
  const options = useMemo(
    () =>
      Children.toArray(children).flatMap((child) =>
        isValidElement<SelectItemProps>(child) ? [child.props] : [],
      ),
    [children],
  );
  const selectedIndex = options.findIndex((option) => option.value === value);
  const isDisabled = disabled || options.length === 0;
  if (open && isDisabled) {
    setOpen(false);
  }
  const isOpen = open && !isDisabled;

  function close(focusTrigger = false) {
    setOpen(false);
    if (focusTrigger) requestAnimationFrame(() => triggerRef.current?.focus());
  }

  return (
    <>
      <button
        aria-controls={isOpen ? listboxId : undefined}
        aria-expanded={isOpen}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid || undefined}
        aria-label={ariaLabel}
        // eslint-disable-next-line jsx-a11y/no-autofocus -- the field is focused on purpose because the user just opened this dialog or inline editor
        autoFocus={autoFocus}
        className={`${
          variant === "pill"
            ? "select-pill min-w-0 text-left disabled:cursor-not-allowed disabled:opacity-50"
            : variant === "subtle"
              ? "inline-flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-lg bg-muted/65 px-2.5 text-left font-mono text-[11px] font-medium tracking-[-0.01em] text-foreground/80 transition-[color,background-color,box-shadow] duration-150 hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 motion-reduce:transition-none"
              : "ui-field-control flex min-w-0 items-center justify-between gap-2 px-3 text-left text-sm text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50"
        } ${className}`}
        disabled={isDisabled}
        id={id}
        onClick={() => {
          if (!isDisabled) setOpen((current) => !current);
        }}
        onKeyDown={(event) => {
          if (
            !isDisabled &&
            ["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)
          ) {
            event.preventDefault();
            setOpen(true);
          }
        }}
        ref={triggerRef}
        role="combobox"
        type="button"
        value={value}
      >
        <span
          className={`min-w-0 flex-1 truncate ${selectedIndex >= 0 ? "" : "text-app-placeholder"}`}
        >
          {options[selectedIndex]?.triggerLabel ??
            options[selectedIndex]?.children ??
            placeholder}
        </span>
        <Icon
          className={`shrink-0 text-muted-foreground transition-transform ${isOpen ? "rotate-180" : ""}`}
          icon={ArrowDown01Icon}
          size={variant === "subtle" ? 12 : 14}
        />
      </button>
      {isOpen ? (
        <Suspense fallback={null}>
          <SelectPopup
            align={align}
            className={popupClassName}
            id={listboxId}
            onChoose={(option) => {
              onValueChange(option.value);
              close(true);
            }}
            onClose={close}
            options={options}
            triggerRef={triggerRef}
            value={value}
          />
        </Suspense>
      ) : null}
    </>
  );
}

export function SelectItem(_props: SelectItemProps): ReactElement | null {
  void _props;
  return null;
}
