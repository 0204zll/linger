import { InformationCircleIcon } from "@hugeicons/core-free-icons";
import { type ComponentProps, type ReactNode, useId } from "react";

import { Icon } from "@/components/ui/icon";
import { Hint } from "@/features/local-computer/computer-hint";
import { cn } from "@/lib/cn";

// Every Settings page is built from these pieces so the pages share one width,
// one heading, one section heading, one card and one status badge. A page that
// needs a variation changes it here for all of them rather than restyling its
// own copy.

/**
 * One Settings page: the shared width and bottom spacing, and, when `title` is
 * given, the page heading, optional `tabs` and a body whose sections sit
 * `gap-8` apart; heading, tabs and body are `mt-6` apart. A page whose heading
 * depends on state it loads itself omits `title` and renders
 * `SettingsPageHeader` and `SettingsPageBody` where it has that state.
 */
export function SettingsPage({
  actions,
  back,
  children,
  className,
  tabs,
  title,
  ...props
}: Omit<ComponentProps<"main">, "title"> & {
  actions?: ReactNode;
  back?: ReactNode;
  tabs?: ReactNode;
  title?: string;
}) {
  return (
    <main
      {...props}
      // Settings owns the scrolling, so a page never nests a second bar.
      className={cn(
        "mx-auto flex w-full max-w-(--app-settings-width) flex-col pb-10",
        className,
      )}
    >
      {title === undefined ? (
        children
      ) : (
        <>
          <SettingsPageHeader actions={actions} back={back} title={title} />
          <SettingsPageBody tabs={tabs}>{children}</SettingsPageBody>
        </>
      )}
    </main>
  );
}

/** What follows the page title: optional tabs, then the sections. */
export function SettingsPageBody({
  children,
  tabs,
}: {
  children: ReactNode;
  tabs?: ReactNode;
}) {
  return (
    <>
      {tabs ? <div className="mt-6">{tabs}</div> : null}
      <div className="mt-6 flex min-w-0 flex-col gap-8">{children}</div>
    </>
  );
}

/** The page title with optional actions on its right and a back link above. */
export function SettingsPageHeader({
  actions,
  back,
  title,
}: {
  actions?: ReactNode;
  back?: ReactNode;
  title: string;
}) {
  return (
    <header className="space-y-1.5">
      {back}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="min-w-0 text-2xl text-foreground">{title}</h1>
        {actions ? (
          <div className="flex flex-wrap items-center gap-2">{actions}</div>
        ) : null}
      </div>
    </header>
  );
}

/**
 * A titled group of cards. The title names the section for assistive tech
 * unless an `aria-label` gives it a fuller name.
 */
export function SettingsSection({
  actions,
  children,
  className,
  description,
  hint,
  meta,
  title,
  ...props
}: Omit<ComponentProps<"section">, "title"> & {
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  description?: ReactNode;
  hint?: string;
  meta?: ReactNode;
  title: string;
}) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={props["aria-label"] ? undefined : headingId}
      {...props}
      className={className}
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 px-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <h2
            className="text-xs font-medium text-muted-foreground"
            id={headingId}
          >
            {title}
          </h2>
          {meta}
          {hint ? (
            <Hint
              align="start"
              className="rounded-full"
              focusable
              placement="top"
              text={hint}
            >
              <span className="inline-flex text-muted-foreground/55 transition-colors hover:text-muted-foreground">
                <Icon icon={InformationCircleIcon} size={13} />
              </span>
            </Hint>
          ) : null}
        </div>
        {actions ? (
          <div className="flex shrink-0 items-center gap-2">{actions}</div>
        ) : null}
        {description ? (
          <p className="w-full text-xs text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  );
}

/** The one Settings card surface, for an element that is not a `div`. */
export const settingsSurfaceClassName = "rounded-2xl bg-card shadow-outline";

/** The card surface whose direct children are split by hairlines. */
export const settingsCardClassName = `divide-inset ${settingsSurfaceClassName}`;

/** The one Settings card; its direct children are split by hairlines unless `divided` is false. */
export function SettingsCard({
  children,
  className,
  divided = true,
  ...props
}: ComponentProps<"div"> & { divided?: boolean }) {
  return (
    <div
      {...props}
      className={cn(
        divided ? settingsCardClassName : settingsSurfaceClassName,
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * A card row: an optional leading icon, its label (and optional description)
 * left of its control, and an optional `footer` below for notes, meters and
 * errors. The row is at least 56px tall however its control is sized.
 */
export function SettingRow({
  children,
  className,
  description,
  footer,
  label,
  leading,
  ...props
}: ComponentProps<"div"> & {
  description?: ReactNode;
  footer?: ReactNode;
  label: ReactNode;
  leading?: ReactNode;
}) {
  return (
    <div {...props} className={cn("px-4 py-3", className)}>
      <div className="flex min-h-8 flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          {leading ? (
            <span className="flex size-8 shrink-0 items-center justify-center text-foreground/70">
              {leading}
            </span>
          ) : null}
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium text-foreground">{label}</p>
            {description ? (
              <p className="mt-0.5 text-xs text-muted-foreground">
                {description}
              </p>
            ) : null}
          </div>
        </div>
        {children ? (
          <div className="flex min-w-0 max-w-full shrink-0 items-center gap-2">
            {children}
          </div>
        ) : null}
      </div>
      {footer}
    </div>
  );
}

/** A card standing in for content that is not there yet. */
export function SettingsEmptyState({
  children,
  icon,
  title,
}: {
  children?: ReactNode;
  icon?: ReactNode;
  title: string;
}) {
  return (
    <section className="flex flex-col items-center gap-3 rounded-2xl bg-card px-6 py-12 text-center shadow-outline">
      {icon ? (
        <span className="flex size-10 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          {icon}
        </span>
      ) : null}
      <h2 className="text-sm font-medium text-foreground">{title}</h2>
      {children ? (
        <div className="max-w-md text-sm text-muted-foreground">{children}</div>
      ) : null}
    </section>
  );
}

/**
 * A short state on a Settings surface. There is no success tone: a thing that
 * works says nothing, and only what needs the owner's attention is coloured.
 */
export function SettingsStatusBadge({
  children,
  className,
  tone = "neutral",
  ...props
}: ComponentProps<"span"> & { tone?: "danger" | "neutral" | "warning" }) {
  return (
    <span
      {...props}
      className={cn(
        "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium",
        tone === "warning"
          ? "bg-[var(--app-status-warning-surface)] text-app-warning"
          : tone === "danger"
            ? "bg-[var(--app-status-danger-surface)] text-app-danger"
            : "bg-muted text-muted-foreground",
        className,
      )}
    >
      {children}
    </span>
  );
}
