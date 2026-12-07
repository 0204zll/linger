/**
 * A name edited in place (an Agent's, a Room's, the Account's). Resting state
 * sits quietly with a whisper-subtle pencil affordance on hover; editing lifts
 * into a warm porcelain hairline box with zero heavy blue focus ring.
 */
export const inlineNameButtonClassName =
  "inline-name-trigger inline-flex max-w-full items-center gap-1.5 rounded-lg px-2.5 py-1 transition-colors duration-150 hover:bg-foreground/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-app-focus disabled:opacity-50 motion-reduce:transition-none";

/** The field takes the width of its text inside a lifted porcelain frame. */
export const inlineNameInputClassName =
  "inline-name-input block min-w-[6ch] max-w-full rounded-lg px-2.5 py-1 [field-sizing:content] outline-none transition-shadow duration-150 disabled:opacity-50 motion-reduce:transition-none";
