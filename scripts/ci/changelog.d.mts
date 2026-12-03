export declare const DEFAULT_CHANGELOG_SOURCE: string;
export declare const CHANGELOG_SCHEMA: 1;
export declare const CHANGELOG_ICONS: readonly [
  "sparkles",
  "zap",
  "message",
  "cpu",
  "shield",
  "wrench",
  "layout",
  "plug",
];

export type ChangelogIcon = (typeof CHANGELOG_ICONS)[number];

export interface ChangelogHighlight {
  readonly icon: ChangelogIcon;
  readonly title: string;
  readonly summary: string;
  readonly image?: string;
}

export interface ChangelogLocaleBlock {
  readonly headline: string;
  readonly highlights: readonly ChangelogHighlight[];
  readonly fixes?: readonly string[];
}

export interface ChangelogReleaseEntry {
  readonly version: string;
  readonly publishedAt: string;
  readonly zh: ChangelogLocaleBlock;
  readonly en: ChangelogLocaleBlock;
}

export interface ChangelogSourceFile {
  readonly schema: 1;
  readonly releases: readonly ChangelogReleaseEntry[];
}

export interface ChangelogFeedFile extends ChangelogSourceFile {
  readonly generatedAt: string;
}

export declare function compareSemver(a: string, b: string): number;
export declare function baseSemverOf(version: string): string;
export declare function validateChangelogData(
  data: unknown,
  options?: {
    readonly requireVersion?: string;
    readonly allowBaseVersion?: boolean;
  },
): { readonly valid: boolean; readonly errors: readonly string[] };
export declare function findReleaseEntry(
  data: ChangelogSourceFile,
  version: string,
  options?: { readonly allowBaseVersion?: boolean },
): ChangelogReleaseEntry | null;
export declare function buildChangelogFeed(
  data: ChangelogSourceFile,
  options?: {
    readonly version?: string | null;
    readonly maxEntries?: number;
    readonly generatedAt?: string;
  },
): ChangelogFeedFile;
export declare function renderReleaseNotes(
  data: ChangelogSourceFile,
  options?: {
    readonly version: string;
    readonly prerelease?: boolean;
    readonly beta?: boolean;
    readonly allowBaseVersion?: boolean;
    readonly fallbackSha?: string | null;
  },
): string;
