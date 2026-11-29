import type { ChromeEvent } from "./chrome-types.js";

interface ListenerRegistration {
  readonly event: ChromeEvent<never[]>;
  readonly listener: (...args: never[]) => void;
}

/**
 * Attaches and detaches Chrome event listeners as a group so the extension
 * listens to debugger and tab traffic only while sessions are active.
 */
export class ChromeListeners {
  readonly #listeners: ListenerRegistration[] = [];
  #enabled = false;

  add<TArgs extends unknown[]>(
    event: ChromeEvent<TArgs>,
    listener: (...args: TArgs) => void,
  ): void {
    const entry: ListenerRegistration = {
      event: event as unknown as ChromeEvent<never[]>,
      listener: listener as unknown as (...args: never[]) => void,
    };
    this.#listeners.push(entry);
    if (this.#enabled) {
      entry.event.addListener(entry.listener);
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.#enabled === enabled) return;
    this.#enabled = enabled;
    for (const { event, listener } of this.#listeners) {
      if (enabled) event.addListener(listener);
      else event.removeListener(listener);
    }
  }
}
