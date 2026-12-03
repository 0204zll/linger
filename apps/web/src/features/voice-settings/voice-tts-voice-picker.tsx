import {
  ArrowDown01Icon,
  Cancel01Icon,
  Search01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import {
  DropdownOption,
  DropdownOptions,
} from "@/components/ui/dropdown-options";
import { Icon } from "@/components/ui/icon";
import { useAnchoredSelectPopup } from "@/components/ui/select-popup";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import { voiceSettingsMessages as m } from "./voice-settings.messages";
import {
  formatVoiceLanguageName,
  groupVoicesByLanguage,
  normalizeVoiceLanguageKey,
} from "./voice-tts-copy";

export const VOICE_PICKER_SEARCH_THRESHOLD = 12;

export interface VoicePickerOption {
  readonly label: string;
  readonly lang?: string;
  readonly value: string;
}

export interface VoicePickerProps {
  readonly "aria-label": string;
  readonly className?: string;
  readonly defaultOption?: VoicePickerOption;
  readonly disabled?: boolean;
  readonly groupByLanguage?: boolean;
  readonly onValueChange: (value: string) => void;
  readonly options: readonly VoicePickerOption[];
  readonly placeholder?: string;
  readonly uiLocale: string;
  readonly value: string;
}

/**
 * Combobox for local and system read-aloud voices: groups options by language
 * with the current UI language pinned at the top, and reveals quick search when
 * more than 12 voices are available.
 */
export function VoicePicker({
  "aria-label": ariaLabel,
  className = "",
  defaultOption,
  disabled = false,
  groupByLanguage = false,
  onValueChange,
  options,
  placeholder,
  uiLocale,
  value,
}: VoicePickerProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxId = useId();
  const [open, setOpen] = useState(false);

  const allOptions = useMemo(
    () => (defaultOption ? [defaultOption, ...options] : [...options]),
    [defaultOption, options],
  );
  const selected = allOptions.find((option) => option.value === value);

  function close(focusTrigger = false) {
    setOpen(false);
    if (focusTrigger) requestAnimationFrame(() => triggerRef.current?.focus());
  }

  return (
    <>
      <button
        aria-controls={open ? listboxId : undefined}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-label={ariaLabel}
        className={cn(
          "ui-field-control flex min-w-0 items-center justify-between gap-2 px-3 text-left text-sm text-foreground outline-none disabled:cursor-not-allowed disabled:opacity-50",
          className,
        )}
        disabled={disabled}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (["ArrowDown", "ArrowUp", "Enter", " "].includes(event.key)) {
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
          className={cn(
            "min-w-0 flex-1 truncate",
            !selected && "text-app-placeholder",
          )}
        >
          {selected?.label ?? placeholder}
        </span>
        <Icon
          className={cn(
            "shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none",
            open && "rotate-180",
          )}
          icon={ArrowDown01Icon}
          size={14}
        />
      </button>
      {open ? (
        <VoicePickerPopup
          ariaLabel={ariaLabel}
          defaultOption={defaultOption}
          groupByLanguage={groupByLanguage}
          listboxId={listboxId}
          onChoose={(nextValue) => {
            onValueChange(nextValue);
            close(true);
          }}
          onClose={close}
          options={options}
          triggerRef={triggerRef}
          uiLocale={uiLocale}
          value={value}
        />
      ) : null}
    </>
  );
}

function VoicePickerPopup({
  ariaLabel,
  defaultOption,
  groupByLanguage,
  listboxId,
  onChoose,
  onClose,
  options,
  triggerRef,
  uiLocale,
  value,
}: {
  readonly ariaLabel: string;
  readonly defaultOption?: VoicePickerOption;
  readonly groupByLanguage: boolean;
  readonly listboxId: string;
  readonly onChoose: (value: string) => void;
  readonly onClose: (focusTrigger?: boolean) => void;
  readonly options: readonly VoicePickerOption[];
  readonly triggerRef: RefObject<HTMLButtonElement | null>;
  readonly uiLocale: string;
  readonly value: string;
}) {
  const t = useT();
  const searchInputRef = useRef<HTMLInputElement>(null);
  const optionNodesRef = useRef(new Map<string, HTMLButtonElement>());
  const [query, setQuery] = useState("");
  const [highlightedValue, setHighlightedValue] = useState<string | null>(
    value,
  );

  const searchable = options.length > VOICE_PICKER_SEARCH_THRESHOLD;
  const normalizedQuery = query.trim().toLocaleLowerCase();

  const filteredDefault = useMemo(() => {
    if (!defaultOption) return undefined;
    if (!normalizedQuery) return defaultOption;
    return defaultOption.label.toLocaleLowerCase().includes(normalizedQuery)
      ? defaultOption
      : undefined;
  }, [defaultOption, normalizedQuery]);

  const filteredOptions = useMemo(() => {
    if (!normalizedQuery) return options;
    return options.filter((option) => {
      if (option.label.toLocaleLowerCase().includes(normalizedQuery)) {
        return true;
      }
      if (option.lang?.toLocaleLowerCase().includes(normalizedQuery)) {
        return true;
      }
      const primary = normalizeVoiceLanguageKey(option.lang);
      const displayLang = primary
        ? formatVoiceLanguageName(primary, uiLocale)
        : undefined;
      if (displayLang?.toLocaleLowerCase().includes(normalizedQuery)) {
        return true;
      }
      const fullDisplayLang = option.lang
        ? formatVoiceLanguageName(option.lang, uiLocale)
        : undefined;
      return (
        fullDisplayLang?.toLocaleLowerCase().includes(normalizedQuery) ?? false
      );
    });
  }, [normalizedQuery, options, uiLocale]);

  const groups = useMemo(() => {
    if (!groupByLanguage || filteredOptions.length === 0) return [];
    return groupVoicesByLanguage(
      filteredOptions,
      uiLocale,
      t(m.ttsVoiceGroupOther),
    );
  }, [filteredOptions, groupByLanguage, t, uiLocale]);

  const showGroups = groupByLanguage && groups.length > 0;

  const flatOrdered = useMemo(() => {
    const ordered: VoicePickerOption[] = [];
    if (filteredDefault) ordered.push(filteredDefault);
    if (showGroups) {
      for (const group of groups) {
        ordered.push(...group.options);
      }
    } else {
      ordered.push(...filteredOptions);
    }
    return ordered;
  }, [filteredDefault, filteredOptions, groups, showGroups]);

  const activeValue = useMemo(() => {
    if (
      highlightedValue &&
      flatOrdered.some((item) => item.value === highlightedValue)
    ) {
      return highlightedValue;
    }
    if (flatOrdered.some((item) => item.value === value)) return value;
    return flatOrdered[0]?.value ?? null;
  }, [flatOrdered, highlightedValue, value]);

  const optionIdByValue = useMemo(() => {
    const map = new Map<string, string>();
    flatOrdered.forEach((option, index) => {
      map.set(option.value, `${listboxId}-option-${index}`);
    });
    return map;
  }, [flatOrdered, listboxId]);

  const activeOptionId = activeValue
    ? optionIdByValue.get(activeValue)
    : undefined;

  const { popupRef, portalRoot, position, style, supportsPopover } =
    useAnchoredSelectPopup({
      align: "auto",
      layoutKey: flatOrdered.length,
      onClose,
      resolveWidth: ({ triggerWidth, viewportWidth }) =>
        Math.min(
          Math.max(triggerWidth, 260),
          Math.max(200, viewportWidth - 16),
        ),
      triggerRef,
    });

  // Set initial focus only when opening or toggling searchable mode so parent
  // re-renders never yank keyboard focus while arrowing through options.
  const initialFocusStateRef = useRef({ flatOrdered, value });
  useEffect(() => {
    initialFocusStateRef.current = { flatOrdered, value };
  });

  useEffect(() => {
    const frameId = requestAnimationFrame(() => {
      if (searchable) {
        searchInputRef.current?.focus({ preventScroll: true });
      } else {
        const { flatOrdered: ordered, value: currentValue } =
          initialFocusStateRef.current;
        const target = ordered.some((item) => item.value === currentValue)
          ? currentValue
          : ordered[0]?.value;
        if (target) {
          optionNodesRef.current.get(target)?.focus({ preventScroll: true });
        }
      }
    });
    return () => cancelAnimationFrame(frameId);
  }, [searchable]);

  function moveActive(direction: 1 | -1) {
    if (flatOrdered.length === 0) return;
    const currentIndex = flatOrdered.findIndex(
      (item) => item.value === activeValue,
    );
    const nextIndex =
      currentIndex < 0
        ? direction > 0
          ? 0
          : flatOrdered.length - 1
        : (currentIndex + direction + flatOrdered.length) % flatOrdered.length;
    const nextItem = flatOrdered[nextIndex];
    if (!nextItem) return;
    setHighlightedValue(nextItem.value);
    const node = optionNodesRef.current.get(nextItem.value);
    if (!searchable) node?.focus();
    node?.scrollIntoView?.({ block: "nearest" });
  }

  function handleListboxKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Tab" && !searchable) {
      onClose();
      return;
    }
    if (!searchable && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      moveActive(event.key === "ArrowDown" ? 1 : -1);
    }
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
    } else if (event.key === "Enter" && activeValue) {
      event.preventDefault();
      onChoose(activeValue);
    }
  }

  function renderOption(option: VoicePickerOption) {
    const isSelected = option.value === value;
    const isActive = searchable && option.value === activeValue;
    return (
      <DropdownOption
        aria-label={option.label}
        aria-selected={isSelected}
        className={cn("gap-2", isActive && "bg-accent text-accent-foreground")}
        id={optionIdByValue.get(option.value)}
        key={option.value}
        onClick={() => onChoose(option.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            onChoose(option.value);
          }
        }}
        onMouseEnter={() => {
          if (searchable) setHighlightedValue(option.value);
        }}
        ref={(node) => {
          if (node) optionNodesRef.current.set(option.value, node);
          else optionNodesRef.current.delete(option.value);
        }}
        role="option"
        tabIndex={-1}
        trailing={
          isSelected ? (
            <Icon
              className="shrink-0 text-foreground"
              icon={Tick02Icon}
              size={14}
            />
          ) : null
        }
      >
        {option.label}
      </DropdownOption>
    );
  }

  const header = searchable ? (
    <div className="mb-1 px-1 pt-1 pb-1.5">
      <div className="relative flex items-center">
        <Icon
          className="pointer-events-none absolute left-2.5 text-muted-foreground"
          icon={Search01Icon}
          size={14}
        />
        <input
          aria-activedescendant={activeOptionId}
          aria-autocomplete="list"
          aria-controls={listboxId}
          aria-label={t(m.ttsVoiceSearchLabel)}
          autoComplete="off"
          className="h-8 w-full rounded-md border border-border bg-background pr-7 pl-8 text-xs text-foreground outline-none transition-colors placeholder:text-app-placeholder hover:border-border-hover focus:border-[var(--app-border-interactive)] focus:ring-2 focus:ring-ring/35"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder={t(m.ttsVoiceSearchPlaceholder)}
          ref={searchInputRef}
          role="searchbox"
          spellCheck={false}
          type="text"
          value={query}
        />
        {query ? (
          <button
            aria-label={t(m.ttsVoiceSearchClear)}
            className="absolute right-1.5 flex size-5 items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => {
              setQuery("");
              searchInputRef.current?.focus();
            }}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={12} />
          </button>
        ) : null}
      </div>
    </div>
  ) : null;

  return createPortal(
    <DropdownOptions
      className="z-[100] m-0 text-app-ink"
      data-select-portal=""
      data-side={position.side}
      data-voice-picker-popover=""
      header={header}
      listClassName="max-h-72"
      listProps={{
        "aria-label": ariaLabel,
        id: listboxId,
        onKeyDown: handleListboxKeyDown,
        role: "listbox",
        tabIndex: -1,
      }}
      popover={supportsPopover ? "manual" : undefined}
      ref={popupRef}
      style={style}
    >
      {flatOrdered.length === 0 ? (
        <p className="px-3 py-5 text-center text-xs text-muted-foreground">
          {t(m.ttsVoiceSearchEmpty, { query: query.trim() })}
        </p>
      ) : (
        <>
          {filteredDefault ? renderOption(filteredDefault) : null}
          {showGroups
            ? groups.map((group) => {
                const headingId = `${listboxId}-group-${group.key}`;
                return (
                  <div
                    aria-labelledby={headingId}
                    className="mt-1 first:mt-0"
                    key={group.key}
                    role="group"
                  >
                    <p
                      className="px-2 pt-1.5 pb-1 text-[11px] font-medium text-muted-foreground"
                      id={headingId}
                      role="presentation"
                    >
                      {group.label}
                    </p>
                    {group.options.map(renderOption)}
                  </div>
                );
              })
            : filteredOptions.map(renderOption)}
        </>
      )}
    </DropdownOptions>,
    portalRoot,
  );
}
