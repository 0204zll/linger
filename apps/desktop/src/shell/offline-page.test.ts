// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Language } from "../i18n/language.js";
import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { localizePage } from "../i18n/page.js";

import { offlineMessages } from "./offline.messages.js";

const shellFile = (name: string) =>
  readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), name),
    "utf8",
  );
const rawPage = shellFile("offline.html");
const messagesRuntime = shellFile("messages.html");

let stopPage = () => {};

interface OpenedOfflinePage {
  readonly navigations: string[];
  readonly flushTimers: () => void;
}

const openOfflinePage = (
  search = "",
  language: Language = "zh-CN",
): OpenedOfflinePage => {
  stopPage();
  const intervals: ReturnType<typeof setInterval>[] = [];
  const timeouts: ReturnType<typeof setTimeout>[] = [];
  const windowListeners: Array<{
    type: string;
    listener: EventListenerOrEventListenerObject;
    options?: boolean | AddEventListenerOptions;
  }> = [];

  const originalAdd = window.addEventListener.bind(window);
  window.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject,
    options?: boolean | AddEventListenerOptions,
  ) => {
    windowListeners.push({ type, listener, options });
    originalAdd(type, listener, options);
  }) as typeof window.addEventListener;

  stopPage = () => {
    intervals.forEach(clearInterval);
    timeouts.forEach(clearTimeout);
    for (const entry of windowListeners) {
      window.removeEventListener(entry.type, entry.listener, entry.options);
    }
    windowListeners.length = 0;
  };

  const page = localizePage(
    rawPage,
    messagesRuntime,
    offlineMessages,
    language,
  );
  const [, bodyTag, bodyContent] = /<body([^>]*)>([\s\S]*)<\/body>/u.exec(
    page,
  )!;
  const [, script] = /<script>([\s\S]*)<\/script>/u.exec(bodyContent!)!;
  document.body.className = "";
  for (const attr of [...document.body.attributes]) {
    document.body.removeAttribute(attr.name);
  }
  const modeMatch = /data-mode="([^"]+)"/u.exec(bodyTag!);
  if (modeMatch?.[1]) document.body.dataset.mode = modeMatch[1];
  document.body.innerHTML = bodyContent!.replace(
    /<script>[\s\S]*<\/script>/u,
    "",
  );

  const navigations: string[] = [];
  let currentHref = `app://offline/${search}`;
  const fakeLocation = {
    search,
    get href() {
      return currentHref;
    },
    set href(next: string) {
      currentHref = next;
      navigations.push(next);
    },
  };

  const trackInterval = ((...args: Parameters<typeof setInterval>) => {
    const id = setInterval(...args);
    intervals.push(id);
    return id;
  }) as typeof setInterval;
  const trackTimeout = ((...args: Parameters<typeof setTimeout>) => {
    const id = setTimeout(...args);
    timeouts.push(id);
    return id;
  }) as typeof setTimeout;

  try {
    new Function("location", "setInterval", "setTimeout", script!)(
      fakeLocation,
      trackInterval,
      trackTimeout,
    );
  } finally {
    window.addEventListener = originalAdd;
  }

  return {
    navigations,
    flushTimers: () => {
      intervals.forEach(clearInterval);
      timeouts.forEach(clearTimeout);
    },
  };
};

describe("offline.html", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    stopPage();
    vi.restoreAllMocks();
  });

  it("renders failed mode with calming hero copy, 2 top-level actions, and folded error details", () => {
    const rawReason =
      "Native teamhub stopped during startup.\nLog: ~/Library/Application Support/Linger/native/logs/teamhub.log";
    const { navigations } = openOfflinePage(
      `?failed=${encodeURIComponent(rawReason)}&send=1`,
      "zh-CN",
    );

    expect(document.body.dataset.mode).toBe("failed");
    expect(document.getElementById("title")!.textContent).toBe(
      zhCN.offline.failedTitle,
    );
    expect(document.getElementById("reason")!.textContent).toBe(
      zhCN.offline.failedDescription,
    );
    expect(document.getElementById("reason")!.textContent).not.toContain(
      "teamhub.log",
    );

    // Strictly 2 top-level CTAs when diagnostics upload is enabled.
    const sendBtn = document.getElementById("send") as HTMLButtonElement;
    expect(sendBtn.hidden).toBe(false);
    expect(document.getElementById("retry-label")!.textContent).toBe(
      zhCN.offline.tryAgain,
    );

    // Raw error path stays in the collapsed progressive disclosure drawer.
    const disclosure = document.getElementById("disclosure")!;
    const disclosureBtn = document.getElementById("disclosure-btn")!;
    const drawer = document.getElementById("diag-drawer")!;
    expect(disclosure.dataset.open).toBe("false");
    expect(disclosureBtn.getAttribute("aria-expanded")).toBe("false");
    expect(drawer.hasAttribute("inert")).toBe(true);
    expect(document.getElementById("err-pre")!.textContent).toBe(rawReason);

    // Toggling the drawer expands error details and secondary troubleshooting actions.
    disclosureBtn.click();
    expect(disclosure.dataset.open).toBe("true");
    expect(disclosureBtn.getAttribute("aria-expanded")).toBe("true");
    expect(drawer.hasAttribute("inert")).toBe(false);

    document.getElementById("logs")!.click();
    document.getElementById("diagnostics")!.click();
    sendBtn.click();
    expect(navigations).toEqual([
      "app://offline/logs",
      "app://offline/diagnostics",
      "app://offline/send",
    ]);
  });

  it("hides Send Diagnostics when send query param is absent and hides empty error log block", () => {
    openOfflinePage("?failed=", "en");

    expect((document.getElementById("send") as HTMLButtonElement).hidden).toBe(
      true,
    );
    expect(document.getElementById("err-block")!.hidden).toBe(true);
    expect(document.getElementById("title")!.textContent).toBe(
      "Linger couldn't start on this computer",
    );
    expect(document.getElementById("reason")!.textContent).toContain(
      "account and local data are safely retained",
    );
  });

  it("guards Reset Setup behind a confirmation modal that traps focus and marks the background stage inert", () => {
    const { navigations } = openOfflinePage(
      "?failed=Service+failed&send=1",
      "zh-CN",
    );

    const stage = document.getElementById("stage")!;
    const backdrop = document.getElementById("reset-backdrop")!;
    const resetClose = document.getElementById("reset-close")!;
    const resetCancel = document.getElementById("reset-cancel")!;
    const resetConfirm = document.getElementById("reset-confirm")!;

    document.getElementById("disclosure-btn")!.click();
    document.getElementById("reset")!.click();

    expect(backdrop.classList.contains("open")).toBe(true);
    expect(stage.hasAttribute("inert")).toBe(true);
    expect(stage.getAttribute("aria-hidden")).toBe("true");
    expect(document.activeElement).toBe(resetCancel);
    expect(navigations).toEqual([]);
    expect(document.getElementById("reset-dlg-body")!.textContent).toBe(
      zhCN.offline.resetConfirmBody,
    );

    // Tab wraps from the last dialog control back to the first; Shift+Tab wraps back to the last.
    resetConfirm.focus();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
    expect(document.activeElement).toBe(resetClose);
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }),
    );
    expect(document.activeElement).toBe(resetConfirm);

    // Escape dismisses without resetting and clears background inertness.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(backdrop.classList.contains("open")).toBe(false);
    expect(stage.hasAttribute("inert")).toBe(false);
    expect(stage.hasAttribute("aria-hidden")).toBe(false);
    expect(document.activeElement).toBe(document.getElementById("reset"));
    expect(navigations).toEqual([]);

    // Reopen and cancel via button.
    document.getElementById("reset")!.click();
    expect(backdrop.classList.contains("open")).toBe(true);
    resetCancel.click();
    expect(backdrop.classList.contains("open")).toBe(false);
    expect(stage.hasAttribute("inert")).toBe(false);
    expect(navigations).toEqual([]);

    // Reopen and confirm.
    document.getElementById("reset")!.click();
    resetConfirm.click();
    expect(backdrop.classList.contains("open")).toBe(false);
    expect(stage.hasAttribute("inert")).toBe(false);
    expect(navigations).toEqual(["app://offline/reset"]);
  });

  it("switches to retrying UI without a synthetic timeout failure and auto-expands details if startup fails again", () => {
    vi.useFakeTimers();
    try {
      const { navigations } = openOfflinePage(
        "?failed=Native+teamhub+stopped&send=1",
        "zh-CN",
      );

      // Enter on body triggers Retry in failed mode.
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
      expect(navigations).toEqual(["app://offline/restart"]);
      expect(document.getElementById("stage")!.dataset.state).toBe("retrying");
      expect(
        (document.getElementById("retry") as HTMLButtonElement).disabled,
      ).toBe(true);
      expect(document.getElementById("retry-spinner")!.hidden).toBe(false);
      expect(document.getElementById("retry-label")!.textContent).toBe(
        zhCN.offline.retryingNow,
      );
      expect(
        (document.getElementById("send") as HTMLButtonElement).hidden,
      ).toBe(true);

      // Long-running resume (>10s) must stay in retrying state without synthesizing a failure shake.
      vi.advanceTimersByTime(30_000);
      expect(document.getElementById("stage")!.dataset.state).toBe("retrying");
      expect(document.getElementById("disclosure")!.dataset.open).toBe("false");
      expect(
        document.getElementById("centerpiece")!.classList.contains("is-shake"),
      ).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    // Subsequent failed load shortly after retry auto-expands the drawer once.
    openOfflinePage("?failed=Native+teamhub+stopped&send=1", "zh-CN");
    expect(document.getElementById("disclosure")!.dataset.open).toBe("true");
    expect(document.getElementById("diag-drawer")!.hasAttribute("inert")).toBe(
      false,
    );

    // A fresh failed load afterwards starts collapsed again.
    openOfflinePage("?failed=Native+teamhub+stopped&send=1", "zh-CN");
    expect(document.getElementById("disclosure")!.dataset.open).toBe("false");
  });

  it("copies error details with clipboard API and restores focus cleanly in execCommand fallback", async () => {
    const { navigations } = openOfflinePage(
      "?failed=Config+parse+error+at+line+24",
      "zh-CN",
    );
    document.getElementById("disclosure-btn")!.click();

    const copyButton = document.getElementById("copy-details")!;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    copyButton.focus();
    copyButton.click();
    await vi.waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("Config parse error at line 24");
      expect(document.getElementById("toast")!.textContent).toBe(
        zhCN.offline.detailsCopied,
      );
      expect(document.getElementById("toast")!.classList.contains("show")).toBe(
        true,
      );
    });

    // Fallback when navigator.clipboard rejects: textarea allows text selection and restores focus.
    writeText.mockRejectedValueOnce(new Error("denied"));
    let seenUserSelect = "";
    document.execCommand = vi.fn(() => {
      const area = document.querySelector("textarea");
      seenUserSelect = area?.style.userSelect ?? "";
      return true;
    });
    copyButton.focus();
    copyButton.click();
    await vi.waitFor(() => {
      expect(document.execCommand).toHaveBeenCalledWith("copy");
      expect(seenUserSelect).toBe("text");
      expect(document.activeElement).toBe(copyButton);
    });

    // Pressing Enter while focused on #copy-details must not fall through to the global Retry shortcut.
    copyButton.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
    expect(navigations).toEqual([]);
  });

  it("preserves updating progress updates, starting mode, and unreachable server editing without live-region countdown chatter", () => {
    openOfflinePage("?updating=1&percent=20&detail=Stopping", "en");
    expect(document.body.dataset.mode).toBe("updating");
    expect(document.getElementById("progress-fill")!.style.width).toBe("20%");
    const setProgress = (
      window as unknown as {
        __lingerSetUpdateProgress: (state: {
          title: string;
          detail: string;
          percent: number;
          tone: "normal" | "rollback";
        }) => void;
      }
    ).__lingerSetUpdateProgress;
    setProgress({
      title: "Updating services",
      detail: "Rolling back…",
      percent: 55,
      tone: "rollback",
    });
    expect(document.body.dataset.tone).toBe("rollback");
    expect(document.getElementById("progress-fill")!.style.width).toBe("55%");
    expect(document.getElementById("progress-status")!.textContent).toBe(
      "Rolling back…",
    );

    openOfflinePage("?starting=1", "en");
    expect(document.body.dataset.mode).toBe("starting");
    expect(document.getElementById("stage")!.dataset.state).toBe("retrying");

    const { navigations } = openOfflinePage(
      "?server=https%3A%2F%2Fteam.example.com&error=ERR_CONNECTION_REFUSED",
      "en",
    );
    expect(document.body.dataset.mode).toBe("offline");
    expect(
      document.getElementById("centerpiece")!.hasAttribute("aria-live"),
    ).toBe(false);
    expect(
      document.getElementById("countdown")!.getAttribute("aria-live"),
    ).toBe("off");
    expect(document.getElementById("reason")!.textContent).toContain(
      "team.example.com",
    );
    expect(document.getElementById("code")!.textContent).toBe(
      "ERR_CONNECTION_REFUSED",
    );
    document.getElementById("edit")!.click();
    expect(document.body.classList.contains("editing")).toBe(true);
    document.getElementById("cancel")!.click();
    expect(document.body.classList.contains("editing")).toBe(false);
    document.getElementById("retry")!.click();
    expect(navigations).toEqual([
      "app://offline/connect?server=https%3A%2F%2Fteam.example.com",
    ]);
  });
});
