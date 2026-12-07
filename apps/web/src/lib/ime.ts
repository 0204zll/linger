/**
 * True while an input method owns the key: inside a composition, or on the
 * Enter that picks a candidate. Browsers report that Enter either as
 * isComposing or — Safari, after compositionend has already fired — as key
 * code 229 with isComposing false, so checking only isComposing lets it
 * through and sends half-composed text.
 *
 * Accepts a React synthetic keyboard event (which carries `nativeEvent`) or a
 * raw DOM KeyboardEvent, for handlers registered outside React.
 */
export function isImeComposition(
  event: { nativeEvent: KeyboardEvent } | KeyboardEvent,
): boolean {
  const nativeEvent = "nativeEvent" in event ? event.nativeEvent : event;
  return nativeEvent.isComposing || nativeEvent.keyCode === 229;
}
