// Ideographs (including supplementary planes), kana, and full-width punctuation
// are written without spaces, matching Voice Runtime's joinPhrases boundary rule.
const unspaced =
  /[\p{Ideographic}\p{Script=Hiragana}\p{Script=Katakana}\u3000-\u303f\uff00-\uffef]/u;

/**
 * What goes between two spoken fragments of one passage: scripts written
 * without spaces run on directly, while Latin words keep a single space.
 */
export function spokenSeparator(before: string, after: string) {
  const last = [...before].at(-1);
  const first = [...after][0];
  if (!last || !first || /\s/u.test(last)) return "";
  return unspaced.test(last) || unspaced.test(first) ? "" : " ";
}
