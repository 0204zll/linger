import type { ChangelogFeedFile } from "../../../scripts/ci/changelog.mjs";

export declare function loadBundledChangelog(
  desktopDir: string,
  version: string,
): ChangelogFeedFile | null;
