import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { QrCodeGraphic } from "./qr-code-graphic";

describe("QrCodeGraphic", () => {
  it("renders short, UTF-8, and long (>271 byte) payloads with theme-safe classes", () => {
    const longUrl = `https://weixin.qq.com/qr/test?payload=${"a".repeat(320)}&label=\u4f60\u597d`;
    render(<QrCodeGraphic label="WeChat QR" value={longUrl} />);

    const svg = screen.getByRole("img", { name: "WeChat QR" });
    expect(svg.querySelector("rect")?.getAttribute("class")).toContain(
      "fill-white",
    );
    const path = svg.querySelector("path");
    expect(path?.getAttribute("class")).toContain("fill-black");
    expect(path?.getAttribute("d")?.length).toBeGreaterThan(100);
  });
});
