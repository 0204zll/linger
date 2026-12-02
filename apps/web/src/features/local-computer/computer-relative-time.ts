import { commonMessages } from "@/i18n/common.messages";
import { formatLocale, type Translation } from "@/i18n/language";

const relativeFormats = new Map<string, Intl.RelativeTimeFormat>();

function relativeFormat(locale: string) {
  let format = relativeFormats.get(locale);
  if (!format) {
    format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeFormats.set(locale, format);
  }
  return format;
}

/**
 * "2 hours ago" for a past instant, used for when a Computer was last seen.
 * It follows the language of `translation`, and is English without one.
 */
export function relativeTime(value: string, translation?: Translation) {
  const format = relativeFormat(formatLocale(translation?.language ?? "en"));
  const diffMs = new Date(value).getTime() - Date.now();
  const absMs = Math.abs(diffMs);
  const units: [Intl.RelativeTimeFormatUnit, number][] = [
    ["day", 86_400_000],
    ["hour", 3_600_000],
    ["minute", 60_000],
  ];
  for (const [unit, size] of units) {
    if (absMs >= size) return format.format(Math.trunc(diffMs / size), unit);
  }
  return translation
    ? translation.t(commonMessages.justNow)
    : commonMessages.justNow.source;
}
