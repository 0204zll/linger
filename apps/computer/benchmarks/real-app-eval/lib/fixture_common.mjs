/**
 * fixture_common.mjs — Shared OS-agnostic cryptographic, PNG encoding, trace
 * filtering, UI evidence, and Windows Task Scheduler XML helpers across macOS,
 * Windows 11, and Linux real-application evaluation suites.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(typeAscii, dataBuf) {
  const typeBuf = Buffer.from(typeAscii, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(dataBuf.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, dataBuf])), 0);
  return Buffer.concat([lenBuf, typeBuf, dataBuf, crcBuf]);
}

export function makeNonce(len = 6) {
  return crypto
    .randomBytes(Math.ceil(len / 2))
    .toString("hex")
    .slice(0, len)
    .toUpperCase();
}

export function sha256File(filePath) {
  return crypto
    .createHash("sha256")
    .update(fs.readFileSync(filePath))
    .digest("hex");
}

export function hasUiToolEvidence(verifyCtx = {}) {
  if (verifyCtx.chain === "product") {
    return (
      Number(verifyCtx.uiExecCalls || 0) > 0 ||
      (Array.isArray(verifyCtx.daemonSignals) &&
        verifyCtx.daemonSignals.length > 0)
    );
  }
  if (verifyCtx.arm === "codex") {
    return (
      Number(verifyCtx.rolloutStats?.codexCuaCalls || 0) > 0 ||
      Number(verifyCtx.uiExecCalls || 0) > 0
    );
  }
  return Number(verifyCtx.uiExecCalls || 0) > 0;
}

export function writeRgbPng(filePath, width, height, pixelFn) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowLen;
    raw[base] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      const px = base + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const png = Buffer.concat([
    PNG_SIG,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, png);
}

export function writeSolidRgbPng(
  filePath,
  width,
  height,
  rgb = [70, 130, 180],
) {
  writeRgbPng(filePath, width, height, () => rgb);
}

export function readPngDimensions(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, width: 0, height: 0 };
  }
  const raw = fs.readFileSync(filePath);
  if (raw.length < 24 || !raw.subarray(0, 8).equals(PNG_SIG)) {
    return { exists: true, width: 0, height: 0 };
  }
  return {
    exists: true,
    width: raw.readUInt32BE(16),
    height: raw.readUInt32BE(20),
  };
}

const CODEX_TOOL_INPUT_TYPES = new Set([
  "function_call",
  "custom_tool_call",
  "computer_call",
  "tool_search_call",
]);

const CODEX_TOOL_PAYLOAD_TYPES = new Set([
  ...CODEX_TOOL_INPUT_TYPES,
  "function_call_output",
  "custom_tool_call_output",
  "computer_call_output",
  "tool_search_output",
]);

export function extractCodexToolTraceFromJsonl(rawJsonl, inputsOnly = false) {
  const allowed = inputsOnly
    ? CODEX_TOOL_INPUT_TYPES
    : CODEX_TOOL_PAYLOAD_TYPES;
  const chunks = [];
  for (const line of String(rawJsonl || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.type === "response_item" && allowed.has(obj?.payload?.type)) {
        chunks.push(JSON.stringify(obj.payload));
      } else if (
        !inputsOnly &&
        obj?.type === "event_msg" &&
        obj?.payload?.type === "item_completed" &&
        obj?.payload?.item?.type === "McpToolCall"
      ) {
        const item = obj.payload.item;
        const content = Array.isArray(item.result?.content)
          ? item.result.content.filter((c) => c && c.type !== "image")
          : [];
        chunks.push(
          JSON.stringify({
            tool: item.tool,
            arguments: item.arguments,
            content,
          }),
        );
      }
    } catch {
      // ignore malformed JSONL lines
    }
  }
  return chunks.join("\n");
}

export function collectToolCallInputsTrace(verifyCtx = {}) {
  if (verifyCtx.rolloutText) {
    return extractCodexToolTraceFromJsonl(verifyCtx.rolloutText, true).replace(
      /\\+"/g,
      '"',
    );
  }
  if (verifyCtx.rolloutPath && fs.existsSync(verifyCtx.rolloutPath)) {
    return extractCodexToolTraceFromJsonl(
      fs.readFileSync(verifyCtx.rolloutPath, "utf8"),
      true,
    ).replace(/\\+"/g, '"');
  }
  const toolList = Array.isArray(verifyCtx.tools)
    ? verifyCtx.tools
    : Array.isArray(verifyCtx.toolCalls)
      ? verifyCtx.toolCalls
      : [];
  const toolsWithArgs = toolList.filter(
    (t) => t && t.args !== undefined && t.args !== null && t.args !== "",
  );
  if (toolsWithArgs.length > 0) {
    return toolsWithArgs
      .map((t) =>
        JSON.stringify({
          name: t.toolName || t.name,
          args: t.args,
        }),
      )
      .join("\n")
      .replace(/\\+"/g, '"');
  }
  return "";
}

export function collectTraceText(verifyCtx = {}) {
  const parts = [];
  if (verifyCtx.daemonLogPath && fs.existsSync(verifyCtx.daemonLogPath)) {
    parts.push(fs.readFileSync(verifyCtx.daemonLogPath, "utf8"));
  }
  let hasRollout = false;
  if (verifyCtx.rolloutText) {
    parts.push(extractCodexToolTraceFromJsonl(verifyCtx.rolloutText));
    hasRollout = true;
  } else if (verifyCtx.rolloutPath && fs.existsSync(verifyCtx.rolloutPath)) {
    parts.push(
      extractCodexToolTraceFromJsonl(
        fs.readFileSync(verifyCtx.rolloutPath, "utf8"),
      ),
    );
    hasRollout = true;
  }
  if (!hasRollout) {
    const toolList = Array.isArray(verifyCtx.tools)
      ? verifyCtx.tools
      : Array.isArray(verifyCtx.toolCalls)
        ? verifyCtx.toolCalls
        : [];
    for (const t of toolList) {
      parts.push(
        JSON.stringify({
          name: t.toolName || t.name,
          args: t.args,
          res: t.resultText || t.resultPreview || "",
        }),
      );
    }
  }
  if (Array.isArray(verifyCtx.daemonSignals)) {
    parts.push(...verifyCtx.daemonSignals);
  }
  return parts.join("\n").replace(/\\+"/g, '"');
}

export function buildWinTaskXmlPowerShellLines({
  scriptPathVar = "$inner",
  xmlPathVar = "$xmlFile",
  executionTimeLimit = "PT2H",
} = {}) {
  return [
    `$escapedScript = [System.Security.SecurityElement]::Escape(${scriptPathVar})`,
    `$taskXml = '<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task"><Triggers><TimeTrigger><StartBoundary>2099-01-01T00:00:00</StartBoundary><Enabled>true</Enabled></TimeTrigger></Triggers><Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>${executionTimeLimit}</ExecutionTimeLimit></Settings><Actions Context="Author"><Exec><Command>powershell.exe</Command><Arguments>-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File &quot;' + $escapedScript + '&quot;</Arguments></Exec></Actions></Task>'`,
    `[System.IO.File]::WriteAllText(${xmlPathVar}, $taskXml, [System.Text.Encoding]::Unicode)`,
  ];
}
