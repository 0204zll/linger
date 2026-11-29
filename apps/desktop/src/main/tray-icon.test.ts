import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

import { describe, expect, it } from "vitest";

import {
  decodePng,
  renderComputerUseBadgeIcon,
  renderTrayIcon,
  type TrayArtwork,
} from "./tray-icon.js";

const pixels = (png: Buffer): Buffer => {
  // Single IDAT written by encodePng: length at 33, data at 41.
  const length = png.readUInt32BE(33);
  return inflateSync(png.subarray(41, 41 + length));
};

const resource = (name: string): Buffer =>
  readFileSync(new URL(`../../resources/tray/${name}`, import.meta.url));
const artwork = (size: number): TrayArtwork => ({
  mark: resource(`mark-${size}.png`),
  tile: resource(`tile-${size}.png`),
});

describe("renderTrayIcon", () => {
  it("encodes a PNG at the requested size", () => {
    const png = renderTrayIcon({
      tone: "online",
      size: 32,
      template: true,
      artwork: artwork(32),
    });
    expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(32);
    expect(pixels(png)).toHaveLength(32 * (32 * 4 + 1));
  });

  it("renders a clean mark for macOS busy while preserving error badge and non-macOS busy animation", () => {
    const render = (
      template: boolean,
      tone: "online" | "offline" | "error" | "busy",
      frame?: number,
    ) =>
      renderTrayIcon({
        tone,
        ...(frame !== undefined ? { frame } : {}),
        size: 16,
        template,
        artwork: artwork(16),
      }).toString("hex");

    // macOS template icons render busy as the clean mark (identical to online)
    // while keeping distinct offline and error states.
    const macOnline = render(true, "online");
    const macOffline = render(true, "offline");
    const macError = render(true, "error");
    expect(render(true, "busy", 0)).toBe(macOnline);
    expect(render(true, "busy", 1)).toBe(macOnline);
    expect(new Set([macOnline, macOffline, macError]).size).toBe(3);

    // Non-macOS tile icons keep distinct states and animate the busy dot.
    const tileImages = new Set([
      render(false, "online"),
      render(false, "offline"),
      render(false, "error"),
      render(false, "busy", 0),
      render(false, "busy", 1),
    ]);
    expect(tileImages.size).toBe(5);
  });

  it("keeps template images monochrome and draws the L and dot", () => {
    const rows = pixels(
      renderTrayIcon({
        tone: "online",
        size: 16,
        template: true,
        artwork: artwork(16),
      }),
    );
    let opaque = 0;
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) {
        const i = y * 65 + 1 + x * 4;
        expect(rows[i]! + rows[i + 1]! + rows[i + 2]!).toBe(0);
        if (rows[i + 3]! > 128) opaque += 1;
      }
    expect(opaque).toBeGreaterThan(40);
    // The app tile must not become a solid square in the macOS menu bar.
    expect(rows[2 * 65 + 1 + 7 * 4 + 3]).toBe(0);
    expect(rows[8 * 65 + 1 + 5 * 4 + 3]).toBeGreaterThan(128);
    expect(rows[7 * 65 + 1 + 9 * 4 + 3]).toBeGreaterThan(128);
  });

  it("shows the dark logo tile on other platforms", () => {
    const tile = decodePng(resource("tile-32.png"), 32);
    const rows = pixels(
      renderTrayIcon({
        tone: "online",
        size: 32,
        template: false,
        artwork: artwork(32),
      }),
    );
    // Top left is outside the rounded corner; the middle is the logo.
    expect(rows[1 + 3]).toBe(0);
    const i = 16 * 32 * 4 + 8 * 4;
    expect([
      ...rows.subarray(16 * 129 + 1 + 8 * 4, 16 * 129 + 1 + 8 * 4 + 4),
    ]).toEqual([...tile.subarray(i, i + 4)]);
  });

  it("renders a vivid Linger purple indicator dot on macOS when Computer Use is active", () => {
    const lightRows = pixels(
      renderTrayIcon({
        tone: "busy",
        size: 32,
        template: true,
        artwork: artwork(32),
        computerUseActive: true,
        darkMenuBar: false,
      }),
    );
    const darkRows = pixels(
      renderTrayIcon({
        tone: "busy",
        size: 32,
        template: true,
        artwork: artwork(32),
        computerUseActive: true,
        darkMenuBar: true,
      }),
    );
    // Center of bottom-right indicator dot (12.6 * 2 = 25).
    const dotAt = (rows: Buffer) => {
      const idx = 25 * (32 * 4 + 1) + 1 + 25 * 4;
      return [rows[idx], rows[idx + 1], rows[idx + 2], rows[idx + 3]];
    };
    // Exact light (#8A56D6) and dark (#B98EFF) Linger purple cores.
    expect(dotAt(lightRows)).toEqual([138, 86, 214, 255]);
    expect(dotAt(darkRows)).toEqual([185, 142, 255, 255]);

    // Mark stem stays ink black on light menu bar and white on dark menu bar.
    const markAt = (rows: Buffer) => {
      const idx = 16 * (32 * 4 + 1) + 1 + 10 * 4;
      return [rows[idx], rows[idx + 1], rows[idx + 2], rows[idx + 3]];
    };
    expect(markAt(lightRows)!.slice(0, 3)).toEqual([0, 0, 0]);
    expect(markAt(lightRows)![3]).toBeGreaterThan(200);
    expect(markAt(darkRows)!.slice(0, 3)).toEqual([255, 255, 255]);
    expect(markAt(darkRows)![3]).toBeGreaterThan(200);
  });

  it("renders the circular Linger purple Computer Use submenu badge icon", () => {
    for (const size of [16, 32]) {
      const png = renderComputerUseBadgeIcon(size);
      expect(png.subarray(1, 4).toString("latin1")).toBe("PNG");
      expect(png.readUInt32BE(16)).toBe(size);
      const rows = pixels(png);
      // Outer corner is transparent; interior contains Linger purple gradient pixels.
      expect(rows[1 + 3]).toBe(0);
      let purplePixels = 0;
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          const idx = y * (size * 4 + 1) + 1 + x * 4;
          const r = rows[idx]!;
          const g = rows[idx + 1]!;
          const b = rows[idx + 2]!;
          const a = rows[idx + 3]!;
          if (a > 200 && b > r && r > g && b > 190) purplePixels += 1;
        }
      expect(purplePixels).toBeGreaterThan(size * 2);
    }
  });
});

describe("decodePng", () => {
  it("reads the logo artwork and rejects another size", () => {
    expect(decodePng(resource("mark-16.png"), 16)).toHaveLength(16 * 16 * 4);
    expect(() => decodePng(resource("mark-16.png"), 32)).toThrow("32 px");
  });
});
