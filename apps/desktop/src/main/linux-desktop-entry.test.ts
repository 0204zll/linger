import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LINUX_DESKTOP_APP_ID,
  LINUX_DESKTOP_ENTRY_NAME,
  ensureLinuxDesktopEntry,
  escapeDesktopString,
  formatDesktopExecArg,
  formatLinuxDesktopEntry,
  isIsolatedLinuxEnvironment,
  linuxDesktopEntryPath,
} from "./linux-desktop-entry.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "linger-desktop-entry-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makePackagedLayout(
  root: string,
  options: { readonly withIcon?: boolean } = {},
) {
  const resourcesPath = path.join(root, "resources");
  mkdirSync(resourcesPath, { recursive: true });
  const execPath = path.join(root, "linger");
  writeFileSync(execPath, "#!/bin/sh\n", { mode: 0o755 });
  const iconPath = path.join(resourcesPath, "icon.png");
  if (options.withIcon !== false) {
    writeFileSync(iconPath, "png");
  }
  return { execPath, resourcesPath, iconPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(dir, 0o755);
    } catch {
      // Ignore if removed or not chmoddable.
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

const posixIt = process.platform === "win32" ? it.skip : it;

describe("linux-desktop-entry", () => {
  it("resolves XDG_DATA_HOME when absolute and falls back to ~/.local/share otherwise", () => {
    expect(linuxDesktopEntryPath("/home/alice", {})).toBe(
      "/home/alice/.local/share/applications/linger.desktop",
    );
    expect(
      linuxDesktopEntryPath("/home/alice", {
        XDG_DATA_HOME: "/home/alice/custom-data",
      }),
    ).toBe("/home/alice/custom-data/applications/linger.desktop");
    // Per XDG Base Directory Spec, relative XDG_DATA_HOME must be ignored.
    expect(
      linuxDesktopEntryPath("/home/alice", {
        XDG_DATA_HOME: "relative/share",
      }),
    ).toBe("/home/alice/.local/share/applications/linger.desktop");
    expect(
      linuxDesktopEntryPath("/home/alice", {
        XDG_DATA_HOME: "/bad\npath",
      }),
    ).toBe("/home/alice/.local/share/applications/linger.desktop");
    expect(linuxDesktopEntryPath("relative-home", {})).toBeUndefined();
  });

  it("escapes Desktop Entry strings and Exec arguments per freedesktop v1.5", () => {
    expect(escapeDesktopString("/opt/Linger/linger")).toBe(
      "/opt/Linger/linger",
    );
    expect(escapeDesktopString("/home/a\\b\tc/icon.png")).toBe(
      "/home/a\\\\b\\tc/icon.png",
    );

    expect(formatDesktopExecArg("/opt/Linger-0.1.16-linux-x64/linger")).toBe(
      "/opt/Linger-0.1.16-linux-x64/linger",
    );
    expect(formatDesktopExecArg("/home/alice/My Apps/Linger/linger")).toBe(
      '"/home/alice/My Apps/Linger/linger"',
    );
    expect(formatDesktopExecArg("/home/o'brien/Linger/linger")).toBe(
      '"/home/o\'brien/Linger/linger"',
    );
    expect(formatDesktopExecArg("/home/alice/100% work/linger")).toBe(
      '"/home/alice/100%% work/linger"',
    );
    // Two-layer escaping: Exec inner quotes (`\$`, `\"`, `\\`, `` \` ``) then
    // Desktop Entry general string escaping (`\` -> `\\`).
    expect(formatDesktopExecArg('/home/alice/a$b"c\\d`e/linger')).toBe(
      '"/home/alice/a\\\\$b\\\\"c\\\\\\\\d\\\\`e/linger"',
    );
  });

  posixIt(
    "writes linger.desktop with icon, TryExec, StartupWMClass, and is idempotent",
    () => {
      const root = makeTempDir();
      const home = path.join(root, "home");
      const appDir = path.join(root, "My Apps", "Linger-0.1.16-linux-x64");
      const { execPath, resourcesPath, iconPath } = makePackagedLayout(appDir);

      const first = ensureLinuxDesktopEntry({
        home,
        execPath,
        resourcesPath,
        env: {},
      });
      expect(first).toBe(true);
      expect(LINUX_DESKTOP_ENTRY_NAME).toBe(`${LINUX_DESKTOP_APP_ID}.desktop`);

      const entryPath = path.join(
        home,
        ".local",
        "share",
        "applications",
        "linger.desktop",
      );
      const content = readFileSync(entryPath, "utf8");
      expect(content).toBe(
        [
          "[Desktop Entry]",
          "Version=1.0",
          "Type=Application",
          "Name=Linger",
          "Comment=Where people and agents work together in Rooms",
          `TryExec=${execPath}`,
          `Exec="${execPath}"`,
          `Icon=${iconPath}`,
          "Terminal=false",
          "Categories=Network;Chat;",
          "StartupNotify=true",
          "StartupWMClass=linger",
          "",
        ].join("\n"),
      );

      if (process.platform !== "win32") {
        expect(lstatSync(entryPath).mode & 0o777).toBe(0o644);
      }

      // Second launch with unchanged paths does not rewrite.
      expect(
        ensureLinuxDesktopEntry({
          home,
          execPath,
          resourcesPath,
          env: {},
        }),
      ).toBe(false);

      // No stray temporary files left behind.
      expect(readdirSync(path.dirname(entryPath))).toEqual(["linger.desktop"]);
    },
  );

  posixIt(
    "refreshes linger.desktop when launched from a newer unpacked directory and honors XDG_DATA_HOME",
    () => {
      const root = makeTempDir();
      const home = path.join(root, "home");
      const xdgDataHome = path.join(root, "xdg-data");
      const oldApp = makePackagedLayout(path.join(root, "Linger-0.1.15"));
      const newApp = makePackagedLayout(path.join(root, "Linger-0.1.16"));

      expect(
        ensureLinuxDesktopEntry({
          home,
          execPath: oldApp.execPath,
          resourcesPath: oldApp.resourcesPath,
          env: { XDG_DATA_HOME: xdgDataHome },
        }),
      ).toBe(true);

      expect(
        ensureLinuxDesktopEntry({
          home,
          execPath: newApp.execPath,
          resourcesPath: newApp.resourcesPath,
          env: { XDG_DATA_HOME: xdgDataHome },
        }),
      ).toBe(true);

      const entryPath = path.join(
        xdgDataHome,
        "applications",
        "linger.desktop",
      );
      const updated = readFileSync(entryPath, "utf8");
      expect(updated).toContain(`Exec=${newApp.execPath}\n`);
      expect(updated).toContain(`TryExec=${newApp.execPath}\n`);
      expect(updated).toContain(`Icon=${newApp.iconPath}\n`);
      expect(
        existsSync(
          path.join(home, ".local", "share", "applications", "linger.desktop"),
        ),
      ).toBe(false);
    },
  );

  posixIt("omits Icon when resources/icon.png is absent", () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const app = makePackagedLayout(path.join(root, "Linger"), {
      withIcon: false,
    });

    expect(
      ensureLinuxDesktopEntry({
        home,
        execPath: app.execPath,
        resourcesPath: app.resourcesPath,
        env: {},
      }),
    ).toBe(true);

    const content = readFileSync(
      path.join(home, ".local", "share", "applications", "linger.desktop"),
      "utf8",
    );
    expect(content).not.toContain("Icon=");
    expect(content).toContain("StartupWMClass=linger\n");
    expect(
      formatLinuxDesktopEntry({ execPath: "/opt/linger/linger" }),
    ).not.toContain("Icon=");
  });

  posixIt.each([
    ["LINGER_DESKTOP_USER_DATA", "/tmp/qa-userdata"],
    ["LINGER_HOME", "/tmp/qa-home"],
    ["LINGER_BRIDGE_STATE_DIR", "/tmp/qa-bridge"],
    ["LINGER_CHECKOUT", "/tmp/qa-checkout"],
    ["LINGER_COMPUTER_DAEMON", "/tmp/qa-daemon"],
    ["LINGER_ALLOW_LOOPBACK_TEST_FEED", "1"],
  ] as const)("skips writing when isolation env %s is set", (key, value) => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const app = makePackagedLayout(path.join(root, "Linger"));
    const env = { [key]: value };

    expect(isIsolatedLinuxEnvironment(env)).toBe(true);
    expect(
      ensureLinuxDesktopEntry({
        home,
        execPath: app.execPath,
        resourcesPath: app.resourcesPath,
        env,
      }),
    ).toBe(false);
    expect(
      existsSync(
        path.join(home, ".local", "share", "applications", "linger.desktop"),
      ),
    ).toBe(false);
  });

  it("does not treat blank values or LINGER_ALLOW_LOOPBACK_TEST_FEED=0 as isolated", () => {
    expect(
      isIsolatedLinuxEnvironment({
        LINGER_DESKTOP_USER_DATA: "   ",
        LINGER_HOME: "",
        LINGER_ALLOW_LOOPBACK_TEST_FEED: "0",
      }),
    ).toBe(false);
  });

  posixIt(
    "skips invalid/missing executables, symlinks, and reports non-fatal write errors",
    () => {
      const root = makeTempDir();
      const home = path.join(root, "home");
      const app = makePackagedLayout(path.join(root, "Linger"));

      expect(
        ensureLinuxDesktopEntry({
          home,
          execPath: path.join(root, "missing-linger"),
          resourcesPath: app.resourcesPath,
          env: {},
        }),
      ).toBe(false);

      expect(
        ensureLinuxDesktopEntry({
          home,
          execPath: "/opt/bad\nexec/linger",
          resourcesPath: app.resourcesPath,
          exists: () => true,
          env: {},
        }),
      ).toBe(false);

      // Existing symlink is preserved untouched.
      const appsDir = path.join(home, ".local", "share", "applications");
      mkdirSync(appsDir, { recursive: true });
      const target = path.join(root, "managed.desktop");
      writeFileSync(target, "[Desktop Entry]\nName=Custom\n");
      const entryPath = path.join(appsDir, "linger.desktop");
      symlinkSync(target, entryPath);

      expect(
        ensureLinuxDesktopEntry({
          home,
          execPath: app.execPath,
          resourcesPath: app.resourcesPath,
          env: {},
        }),
      ).toBe(false);
      expect(readlinkSync(entryPath)).toBe(target);
      expect(readFileSync(target, "utf8")).toBe(
        "[Desktop Entry]\nName=Custom\n",
      );

      // Non-directory in XDG_DATA_HOME triggers onWriteError without throwing.
      const blockingFile = path.join(root, "not-a-dir");
      writeFileSync(blockingFile, "block");
      const onWriteError = vi.fn();
      expect(
        ensureLinuxDesktopEntry({
          home,
          execPath: app.execPath,
          resourcesPath: app.resourcesPath,
          env: { XDG_DATA_HOME: blockingFile },
          onWriteError,
        }),
      ).toBe(false);
      expect(onWriteError).toHaveBeenCalledOnce();
    },
  );
});
