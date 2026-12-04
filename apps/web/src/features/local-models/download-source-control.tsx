import {
  ArrowDown01Icon,
  Globe02Icon,
  RefreshIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  type KeyboardEvent,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";

import { Icon } from "@/components/ui/icon";
import { useAnchoredSelectPopup } from "@/components/ui/select-popup";
import { Hint } from "@/features/local-computer/computer-hint";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import {
  type DownloadSourcePreference,
  type DownloadSourceView,
  downloadSourceQueryKey,
  downloadSourceQueryOptions,
  redetectDownloadSource,
  setDownloadSourcePreference,
} from "./download-source-queries";
import { localModelsMessages as m } from "./local-models.messages";

const POPOVER_MAX_WIDTH_PX = 280;
const POPOVER_MIN_WIDTH_PX = 200;
const VIEWPORT_GUTTER_PX = 8;

interface DownloadSourceOption {
  readonly hint: string;
  readonly id: DownloadSourcePreference;
  readonly label: string;
}

/**
 * Compact split dropdown placed opposite the Models page tabs on Local model.
 * Shows the active download-source preference (and resolved mirror in Auto
 * mode) with a right-aligned portal popover and an inline Re-detect trigger.
 */
export function DownloadSourceControl({
  computerId,
  tenantId,
}: {
  computerId: string;
  tenantId: string;
}) {
  const t = useT();
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  const splitRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listboxId = useId();
  const [open, setOpen] = useState(false);

  const query = useQuery(
    downloadSourceQueryOptions(client, tenantId, computerId),
  );
  const mutation = useMutation({
    mutationFn: (preference: DownloadSourcePreference) =>
      setDownloadSourcePreference(client, tenantId, computerId, preference),
    onMutate: () => {
      redetect.reset();
    },
    onSuccess: (next) => {
      queryClient.setQueryData(
        downloadSourceQueryKey(tenantId, computerId),
        next,
      );
    },
  });
  const redetect = useMutation({
    mutationFn: () => redetectDownloadSource(client, tenantId, computerId),
    onError: () => {
      setOpen(false);
    },
    onMutate: () => {
      mutation.reset();
    },
    onSuccess: (next) => {
      queryClient.setQueryData(
        downloadSourceQueryKey(tenantId, computerId),
        next,
      );
    },
  });

  const state = query.data;
  if (!state || query.isError) return null;

  const locked = state.env_forced || !state.viewer_is_owner || !state.online;
  const pending = mutation.isPending || redetect.isPending;
  const canRedetect = !locked && !pending && state.preference === "auto";
  const popoverOpen = open && !locked;
  const errorText = downloadSourceErrorText(mutation.error ?? redetect.error);
  const resolvedMirror = resolvedRegionMirror(state.effective_region, t);
  const currentLabel = preferenceLabel(state.preference, t);

  const options: readonly DownloadSourceOption[] = [
    {
      hint: autoOptionHint(state, resolvedMirror, t),
      id: "auto",
      label: t(m.downloadSourceAuto),
    },
    {
      hint: t(m.downloadSourceCnHint),
      id: "cn",
      label: t(m.downloadSourceCn),
    },
    {
      hint: t(m.downloadSourceGlobalHint),
      id: "global",
      label: t(m.downloadSourceGlobal),
    },
  ];

  const redetectHint = locked
    ? undefined
    : state.preference !== "auto"
      ? t(m.downloadSourceRedetectAutoOnly)
      : t(m.downloadSourceRedetectTooltip);

  function close(focusTrigger = false) {
    setOpen(false);
    if (focusTrigger) requestAnimationFrame(() => triggerRef.current?.focus());
  }

  function handleSelect(preference: DownloadSourcePreference) {
    close(true);
    if (locked || pending || preference === state?.preference) return;
    mutation.mutate(preference);
  }

  function handleRedetect(closePopover: boolean) {
    if (!canRedetect) return;
    if (closePopover) setOpen(false);
    redetect.mutate();
  }

  return (
    <div className="flex max-w-full flex-col items-start gap-1 sm:items-end">
      <div
        className={cn(
          "inline-flex h-8.5 max-w-full items-center rounded-lg border border-border bg-card shadow-[0_1px_2px_rgb(0_0_0/0.03)] transition-[border-color,box-shadow] duration-150 motion-reduce:transition-none",
          !locked && !pending && "hover:border-border-hover",
          popoverOpen &&
            "border-[var(--app-border-interactive)] ring-[3px] ring-foreground/5",
          locked && "opacity-70",
        )}
        data-download-source-split=""
        ref={splitRef}
      >
        <button
          aria-controls={popoverOpen ? listboxId : undefined}
          aria-expanded={popoverOpen}
          aria-haspopup="listbox"
          aria-label={t(m.downloadSourceLabel)}
          className="inline-flex h-full min-w-0 items-center gap-1.5 rounded-l-[7px] px-2.5 text-xs font-medium text-foreground transition-colors duration-150 hover:bg-muted/55 focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none motion-reduce:transition-none"
          disabled={locked || pending}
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
          value={state.preference}
        >
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={Globe02Icon}
            size={14}
          />
          <span className="shrink-0 font-normal text-muted-foreground">
            {t(m.downloadSourcePrefix)}
          </span>
          <span className="truncate">{currentLabel}</span>
          {state.preference === "auto" && resolvedMirror ? (
            <span className="truncate font-normal text-muted-foreground">
              {t(m.downloadSourceResolvedInline, { mirror: resolvedMirror })}
            </span>
          ) : null}
          <Icon
            className={cn(
              "ml-0.5 shrink-0 text-muted-foreground transition-transform duration-150 motion-reduce:transition-none",
              popoverOpen && "rotate-180",
            )}
            icon={ArrowDown01Icon}
            size={14}
          />
        </button>

        <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border" />

        <Hint
          align="end"
          className="h-full"
          placement="top"
          text={redetectHint}
        >
          <button
            aria-busy={redetect.isPending || undefined}
            aria-label={t(m.downloadSourceRedetect)}
            className="inline-flex h-full w-8 shrink-0 items-center justify-center rounded-r-[7px] text-muted-foreground transition-colors duration-150 hover:bg-muted/55 hover:text-foreground focus-visible:z-10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 motion-reduce:transition-none"
            disabled={!canRedetect}
            onClick={() => handleRedetect(true)}
            type="button"
          >
            <Icon
              className={cn(
                "shrink-0",
                redetect.isPending && "animate-spin motion-reduce:animate-none",
              )}
              icon={RefreshIcon}
              size={14}
            />
          </button>
        </Hint>
      </div>

      {popoverOpen ? (
        <DownloadSourcePopover
          anchorRef={splitRef}
          canRedetect={canRedetect}
          listboxId={listboxId}
          onClose={close}
          onRedetect={() => handleRedetect(false)}
          onSelect={handleSelect}
          options={options}
          pending={pending}
          redetectPending={redetect.isPending}
          value={state.preference}
        />
      ) : null}

      {state.env_forced ? (
        <span className="text-xs text-muted-foreground">
          {t(m.downloadSourceEnvForced)}
        </span>
      ) : null}
      {errorText ? (
        <span className="text-xs text-destructive" role="alert">
          {t(errorText)}
        </span>
      ) : null}
    </div>
  );
}

function DownloadSourcePopover({
  anchorRef,
  canRedetect,
  listboxId,
  onClose,
  onRedetect,
  onSelect,
  options,
  pending,
  redetectPending,
  value,
}: {
  readonly anchorRef: RefObject<HTMLDivElement | null>;
  readonly canRedetect: boolean;
  readonly listboxId: string;
  readonly onClose: (focusTrigger?: boolean) => void;
  readonly onRedetect: () => void;
  readonly onSelect: (preference: DownloadSourcePreference) => void;
  readonly options: readonly DownloadSourceOption[];
  readonly pending: boolean;
  readonly redetectPending: boolean;
  readonly value: DownloadSourcePreference;
}) {
  const t = useT();
  const optionRefs = useRef(
    new Map<DownloadSourcePreference, HTMLButtonElement>(),
  );
  const { popupRef, portalRoot, position, style, supportsPopover } =
    useAnchoredSelectPopup({
      align: "auto",
      fixedWidth: true,
      onClose,
      resolveWidth: ({ viewportWidth }) =>
        Math.min(
          POPOVER_MAX_WIDTH_PX,
          Math.max(
            POPOVER_MIN_WIDTH_PX,
            viewportWidth - VIEWPORT_GUTTER_PX * 2,
          ),
        ),
      triggerRef: anchorRef,
    });

  useEffect(() => {
    const frameId = requestAnimationFrame(() => {
      optionRefs.current.get(value)?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frameId);
  }, [value]);

  function focusOptionByIndex(index: number) {
    const target = options[index];
    if (!target) return;
    optionRefs.current.get(target.id)?.focus();
  }

  function handleListboxKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Tab") {
      onClose();
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      focusOptionByIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      focusOptionByIndex(options.length - 1);
      return;
    }
    const direction =
      event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!direction) return;
    event.preventDefault();
    const currentIndex = options.findIndex(
      (option) => optionRefs.current.get(option.id) === document.activeElement,
    );
    const nextIndex =
      currentIndex < 0
        ? 0
        : (currentIndex + direction + options.length) % options.length;
    focusOptionByIndex(nextIndex);
  }

  return createPortal(
    <div
      className="z-[100] m-0 overflow-hidden rounded-xl border border-border bg-popover p-1.5 text-foreground shadow-lg"
      data-download-source-popover=""
      data-select-portal=""
      data-side={position.side}
      popover={supportsPopover ? "manual" : undefined}
      ref={popupRef}
      style={style}
    >
      <div className="mb-1 flex items-center justify-between gap-2 border-b border-border/65 px-2 pt-1 pb-1.5">
        <span className="text-[11px] font-semibold tracking-[0.03em] text-muted-foreground uppercase">
          {t(m.downloadSourceLabel)}
        </span>
        <button
          aria-busy={redetectPending || undefined}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors duration-150 hover:bg-muted/70 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 motion-reduce:transition-none"
          disabled={!canRedetect}
          onClick={onRedetect}
          type="button"
        >
          <Icon
            className={cn(
              "shrink-0",
              redetectPending && "animate-spin motion-reduce:animate-none",
            )}
            icon={RefreshIcon}
            size={12}
          />
          <span>
            {t(
              redetectPending
                ? m.downloadSourceRedetecting
                : m.downloadSourceRedetect,
            )}
          </span>
        </button>
      </div>

      <div
        aria-label={t(m.downloadSourceLabel)}
        className="flex flex-col gap-0.5"
        id={listboxId}
        onKeyDown={handleListboxKeyDown}
        role="listbox"
        tabIndex={-1}
      >
        {options.map((option) => {
          const selected = option.id === value;
          const hintId = `${listboxId}-${option.id}-hint`;
          return (
            <button
              aria-describedby={hintId}
              aria-label={option.label}
              aria-selected={selected}
              className={cn(
                "flex w-full items-start justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50 motion-reduce:transition-none",
                selected
                  ? "bg-muted/75 text-foreground"
                  : "text-foreground hover:bg-muted/50",
              )}
              disabled={pending}
              key={option.id}
              onClick={() => onSelect(option.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelect(option.id);
                }
              }}
              ref={(node) => {
                if (node) optionRefs.current.set(option.id, node);
                else optionRefs.current.delete(option.id);
              }}
              role="option"
              tabIndex={-1}
              type="button"
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="text-[13px] leading-snug font-medium text-foreground">
                  {option.label}
                </span>
                <span
                  className="text-[11.5px] leading-snug text-muted-foreground"
                  id={hintId}
                >
                  {option.hint}
                </span>
              </span>
              <Icon
                className={cn(
                  "mt-0.5 shrink-0 text-foreground transition-opacity duration-150 motion-reduce:transition-none",
                  selected ? "opacity-100" : "opacity-0",
                )}
                icon={Tick02Icon}
                size={14}
              />
            </button>
          );
        })}
      </div>
    </div>,
    portalRoot,
  );
}

function preferenceLabel(preference: DownloadSourcePreference, t: Translate) {
  switch (preference) {
    case "cn":
      return t(m.downloadSourceCn);
    case "global":
      return t(m.downloadSourceGlobal);
    default:
      return t(m.downloadSourceAuto);
  }
}

function resolvedRegionMirror(
  region: DownloadSourceView["effective_region"],
  t: Translate,
) {
  switch (region) {
    case "cn":
      return t(m.downloadSourceCn);
    case "global":
      return t(m.downloadSourceGlobal);
    default:
      return undefined;
  }
}

function autoOptionHint(
  state: DownloadSourceView,
  resolvedMirror: string | undefined,
  t: Translate,
) {
  if (state.preference !== "auto" || !resolvedMirror) {
    return t(m.downloadSourceAutoHint);
  }
  if (state.method === "probe") {
    return t(m.downloadSourceAutoUsingDetected, { mirror: resolvedMirror });
  }
  return t(m.downloadSourceAutoUsing, { mirror: resolvedMirror });
}

function downloadSourceErrorText(error: unknown) {
  if (!error) return null;
  if (error instanceof TeamHubError) {
    if (error.code === "DOWNLOAD_SOURCE_ENV_FORCED") {
      return m.downloadSourceEnvForced;
    }
    if (error.code === "LOCAL_COMPUTER_OFFLINE") {
      return m.downloadSourceErrorOffline;
    }
    if (error.code === "DOWNLOAD_SOURCE_FAILED") {
      return m.downloadSourceErrorFailed;
    }
  }
  return m.downloadSourceErrorNetwork;
}
