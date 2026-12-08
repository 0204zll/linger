import qrcode from "qrcode-generator";
import { useMemo } from "react";

import { cn } from "@/lib/cn";

// A scanner needs four light modules around the code.
const quietZoneModules = 4;
const utf8Encoder = new TextEncoder();

qrcode.stringToBytes = (text) => Array.from(utf8Encoder.encode(text));

/** A QR code drawn as one SVG path, black on white in every theme. */
export function QrCodeGraphic({
  className,
  errorCorrection = "M",
  label,
  sizePx,
  value,
}: {
  className?: string;
  errorCorrection?: "L" | "M" | "Q" | "H";
  label: string;
  sizePx?: number;
  value: string;
}) {
  const qrData = useMemo(() => {
    try {
      const qr = qrcode(0, errorCorrection);
      qr.addData(value);
      qr.make();
      const count = qr.getModuleCount();
      let path = "";
      for (let row = 0; row < count; row += 1) {
        for (let column = 0; column < count; column += 1) {
          if (qr.isDark(row, column)) {
            path += `M${String(column + quietZoneModules)} ${String(row + quietZoneModules)}h1v1h-1z`;
          }
        }
      }
      return { path, size: count + quietZoneModules * 2 };
    } catch {
      return undefined;
    }
  }, [errorCorrection, value]);

  if (!qrData) return null;

  return (
    <svg
      aria-label={label}
      className={cn(
        sizePx === undefined ? "size-52 rounded-xl bg-white p-2" : "rounded-lg",
        className,
      )}
      height={sizePx}
      role="img"
      shapeRendering="crispEdges"
      viewBox={`0 0 ${String(qrData.size)} ${String(qrData.size)}`}
      width={sizePx}
    >
      <rect className="fill-white" height={qrData.size} width={qrData.size} />
      <path className="fill-black" d={qrData.path} />
    </svg>
  );
}
