// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

// Only the local rules are needed; jsdom cannot load Tailwind's CSS import.
const appStyles = readFileSync(
  resolve(import.meta.dirname, "globals.css"),
  "utf8",
).replace(/^@import .*;$/gm, "");
let stylesheet: HTMLStyleElement;

// The shared test setup removes head nodes after each test.
beforeEach(() => {
  stylesheet = document.createElement("style");
  stylesheet.textContent = appStyles;
  document.head.append(stylesheet);
});

const insetShell = ':root[data-desktop-shell][data-desktop-chrome="inset"]';
const collapsedShell = ".app-shell:not(:has(.app-secondary-navigation))";
const desktopMedia = "(min-width: 48rem)";
const mediumDesktopMedia = "(min-width: 48rem) and (max-width: 63.999rem)";

describe("desktop macOS traffic-light clearance", () => {
  it("pads the maximized panel toolbar clear of the macOS traffic lights", () => {
    const maximizedNav = matchingRules(
      ':root[data-desktop-shell] .app-shell:has(.panel-sidebar[data-maximized="true"]) .app-navigation',
      desktopMedia,
    );
    expect(
      maximizedNav.some((rule) => rule.style.width === "var(--app-rail-width)"),
    ).toBe(true);

    const hiddenSecondary = matchingRules(
      ':root[data-desktop-shell] .app-shell:has(.panel-sidebar[data-maximized="true"]) .app-navigation > :not(.app-primary-navigation)',
      desktopMedia,
    );
    expect(hiddenSecondary.some((rule) => rule.style.display === "none")).toBe(
      true,
    );

    const matches = matchingRules(
      `${insetShell} .panel-sidebar[data-maximized="true"] .panel-sidebar-body > :first-child`,
      desktopMedia,
    );
    expect(matches.some((rule) => rule.style.paddingLeft === "24px")).toBe(
      true,
    );
  });

  it("pads detail headers below 64rem only when the chat list is collapsed", () => {
    const panelToolbar = matchingRules(
      `${insetShell} ${collapsedShell} .app-room-layout[data-detail-open="true"] .panel-sidebar-body > :first-child`,
      mediumDesktopMedia,
    );
    expect(panelToolbar.some((rule) => rule.style.paddingLeft === "24px")).toBe(
      true,
    );

    const profileHeader = matchingRules(
      `${insetShell} ${collapsedShell} .app-room-layout[data-detail-open="true"] .room-profile-panel > header`,
      mediumDesktopMedia,
    );
    expect(
      profileHeader.some((rule) => rule.style.paddingLeft === "24px"),
    ).toBe(true);
  });

  it("leaves non-inset desktop and normal three-column panel toolbars untouched", () => {
    const toolbarPaddingSelectors = collectRules(stylesheet.sheet!.cssRules)
      .filter(
        ({ rule }) =>
          rule.style.paddingLeft !== "" ||
          rule.style.paddingInline !== "" ||
          rule.style.padding !== "",
      )
      .flatMap(({ media, rule }) =>
        rule.selectorText
          .split(",")
          .map((part) => ({ media, selector: normalizeSpaces(part) })),
      )
      .filter(({ selector }) =>
        selector.includes(".panel-sidebar-body > :first-child"),
      );

    expect(toolbarPaddingSelectors.length).toBeGreaterThan(0);
    for (const { media, selector } of toolbarPaddingSelectors) {
      expect(selector).toContain(insetShell);
      const isMaximized =
        selector.includes('.panel-sidebar[data-maximized="true"]') &&
        media.some((entry) => normalizeSpaces(entry) === desktopMedia);
      const isCollapsedMediumDetail =
        selector.includes(collapsedShell) &&
        selector.includes('.app-room-layout[data-detail-open="true"]') &&
        media.some((entry) => normalizeSpaces(entry) === mediumDesktopMedia);
      expect(isMaximized || isCollapsedMediumDetail).toBe(true);
    }
  });

  it("protects a collapsed-list chat header without breaking symmetric centering", () => {
    const desktopHeader = matchingRules(
      ":root[data-desktop-shell] .app-room-surface > .room-header",
      desktopMedia,
    );
    expect(
      desktopHeader.some((rule) => rule.style.paddingInline === "8px"),
    ).toBe(true);
    expect(desktopHeader.every((rule) => rule.style.paddingLeft === "")).toBe(
      true,
    );

    const collapsedInsetHeader = matchingRules(
      `${insetShell} ${collapsedShell} .app-room-surface > .room-header`,
      desktopMedia,
    );
    expect(
      collapsedInsetHeader.some(
        (rule) =>
          normalizeCssValue(rule.style.gridTemplateColumns) ===
          "minmax(12px, 1fr) minmax(0, auto) minmax(max-content, 1fr)",
      ),
    ).toBe(true);
    expect(
      collapsedInsetHeader.every(
        (rule) =>
          rule.style.paddingLeft === "" && rule.style.paddingInline === "",
      ),
    ).toBe(true);
  });

  it("preserves the macOS inset window drag strip and interactive no-drag exclusions", () => {
    const dragStrip = matchingRules(
      ':root[data-desktop-chrome="inset"] body::before',
    );
    expect(dragStrip.some((rule) => rule.style.pointerEvents === "none")).toBe(
      true,
    );
    // jsdom's CSSOM drops non-standard -webkit-app-region declarations, so
    // guard those directly from the parsed stylesheet source.
    expect(appStyles).toMatch(
      /:root\[data-desktop-chrome="inset"\]\s+body::before\s*\{[^}]*-webkit-app-region:\s*drag;/s,
    );
    expect(appStyles).toMatch(
      /:root\[data-desktop-chrome="inset"\]\s+:is\([^{]*button[^{]*\[role="tab"\][^{]*\)\s*\{[^}]*-webkit-app-region:\s*no-drag;/s,
    );
  });
});

interface IndexedRule {
  media: string[];
  rule: CSSStyleRule;
}

function matchingRules(
  selector: string,
  mediaCondition?: string,
): CSSStyleRule[] {
  const normalizedTarget = normalizeSpaces(selector);
  return collectRules(stylesheet.sheet!.cssRules)
    .filter(({ media, rule }) => {
      if (
        mediaCondition !== undefined &&
        !media.some((entry) => normalizeSpaces(entry) === mediaCondition)
      ) {
        return false;
      }
      return rule.selectorText
        .split(",")
        .some((part) => normalizeSpaces(part) === normalizedTarget);
    })
    .map(({ rule }) => rule);
}

function collectRules(rules: CSSRuleList, media: string[] = []): IndexedRule[] {
  return Array.from(rules).flatMap((rule) => {
    if (rule instanceof CSSStyleRule) return [{ media, rule }];
    if (rule instanceof CSSMediaRule) {
      return collectRules(rule.cssRules, [...media, rule.conditionText]);
    }
    if ("cssRules" in rule) {
      return collectRules((rule as CSSGroupingRule).cssRules, media);
    }
    return [];
  });
}

function normalizeSpaces(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function normalizeCssValue(value: string): string {
  return normalizeSpaces(value).replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
}
