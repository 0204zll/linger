import { afterEach, expect, it, vi } from "vitest";
import {
  dataPreviewLimits,
  type DataPreviewRequest,
  type DataPreviewResponse,
} from "./data-preview-protocol";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function preview(source: string, sourceSizeBytes?: number) {
  let receive: ((event: { data: DataPreviewRequest }) => void) | undefined;
  let deliver!: (response: DataPreviewResponse) => void;
  const response = new Promise<DataPreviewResponse>((resolve) => {
    deliver = resolve;
  });
  vi.stubGlobal("self", {
    addEventListener: (_name: string, handler: typeof receive) => {
      receive = handler;
    },
    postMessage: (value: DataPreviewResponse) => deliver(value),
  });
  await import("./data-preview-worker");
  const blob = new Blob([source]);
  receive?.({
    data: {
      blob,
      delimiter: ",",
      requestId: "regression",
      sourceSizeBytes: sourceSizeBytes ?? blob.size,
    },
  });
  return response;
}

it("reports malformed complete CSV as failed instead of a successful partial preview", async () => {
  const response = await preview('name,value\n"unterminated');
  expect(response.kind).toBe("failed");
});

it("reports an oversized cell as failed instead of a successful partial preview", async () => {
  const response = await preview(
    "x".repeat(dataPreviewLimits.maxCellCharacters + 1),
  );
  expect(response.kind).toBe("failed");
});

it("keeps all complete rows when the row limit stops before the byte boundary", async () => {
  const source = Array.from(
    { length: dataPreviewLimits.maxRows + 5 },
    (_, n) => `row-${n},value`,
  ).join("\n");
  const response = await preview(source, new Blob([source]).size + 100);
  expect(response.kind).toBe("parsed");
  if (response.kind !== "parsed") throw new Error(response.message);
  expect(response.rows).toHaveLength(dataPreviewLimits.maxRows);
  expect(response.rows.at(-1)).toEqual([
    `row-${dataPreviewLimits.maxRows - 1}`,
    "value",
  ]);
});

it.each(["é", "\u4e2d", "😀"])(
  "preserves %s when its UTF-8 bytes straddle a parser chunk",
  async (character) => {
    const prefix =
      `${"x".repeat(dataPreviewLimits.chunkBytes / 8 - 2)}\n`.repeat(8);
    const finalRow = `1234567${character},value`;
    expect(new TextEncoder().encode(prefix + "1234567").byteLength).toBe(
      dataPreviewLimits.chunkBytes - 1,
    );

    const response = await preview(`${prefix}${finalRow}\n`);

    expect(response.kind).toBe("parsed");
    if (response.kind !== "parsed") throw new Error(response.message);
    expect(response.rows).toHaveLength(9);
    expect(response.rows.at(-1)).toEqual([`1234567${character}`, "value"]);
    expect(response.truncated).toBe(false);
  },
);
