#!/usr/bin/env node
/**
 * Validates that a bundled localmodels release tarball (.tgz) contains required
 * manifests and references only public HTTPS URLs (rejecting private, loopback,
 * link-local, multicast, or internal hosts, embedded credentials, and plain
 * HTTP). Mirrors the upstream simplex-localmodels packaged-URL policy while
 * running with zero third-party dependencies.
 */

import { createReadStream } from "node:fs";
import { isIP } from "node:net";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import { isDirectRun } from "./desktop-smoke-helpers.mjs";

const REQUIRED_MANIFESTS = new Set(["catalog.json", "engines.json"]);
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const URL_PATTERN = /https?:\/\/[^\s"'<>()]+/gi;

const ALWAYS_INTERNAL_HOSTS = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
]);
const INTERNAL_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".lan",
  ".internal",
  ".intranet",
  ".corp",
  ".home.arpa",
  ".localdomain",
  ".localnet",
  ".private",
];

function parseIpv4ToUint32(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return undefined;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isIpv4Loopback(ip) {
  const addr = parseIpv4ToUint32(ip);
  return addr !== undefined && addr >>> 24 === 127;
}

function isIpv4Public(ip) {
  const addr = parseIpv4ToUint32(ip);
  if (addr === undefined) return false;
  const a = addr >>> 24;
  const b = (addr >>> 16) & 0xff;
  const c = (addr >>> 8) & 0xff;
  // 0.0.0.0/8 (this network), 10.0.0.0/8, 127.0.0.0/8 (loopback)
  if (a === 0 || a === 10 || a === 127) return false;
  // 100.64.0.0/10 (CGNAT / shared address space)
  if (a === 100 && b >= 64 && b <= 127) return false;
  // 169.254.0.0/16 (link-local)
  if (a === 169 && b === 254) return false;
  // 172.16.0.0/12 (RFC1918)
  if (a === 172 && b >= 16 && b <= 31) return false;
  // 192.0.0.0/24 (IETF protocol assignments), 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  // 192.168.0.0/16 (RFC1918)
  if (a === 192 && b === 168) return false;
  // 198.18.0.0/15 (benchmarking), 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100)))
    return false;
  // 203.0.113.0/24 (TEST-NET-3)
  if (a === 203 && b === 0 && c === 113) return false;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved / broadcast)
  if (a >= 224) return false;
  return true;
}

function parseIpv6ToBigInt(rawIp) {
  const zoneIndex = rawIp.indexOf("%");
  const ip = zoneIndex >= 0 ? rawIp.slice(0, zoneIndex) : rawIp;
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return undefined;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.includes(".")) {
        if (i !== tokens.length - 1) return undefined;
        const v4 = parseIpv4ToUint32(token);
        if (v4 === undefined) return undefined;
        groups.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-fA-F]{1,4}$/.test(token)) return undefined;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  const left = parseSide(doubleColonParts[0]);
  const right =
    doubleColonParts.length === 2 ? parseSide(doubleColonParts[1]) : [];
  if (!left || !right) return undefined;

  let groups;
  if (doubleColonParts.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return undefined;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    if (left.length !== 8) return undefined;
    groups = left;
  }

  let value = 0n;
  for (const g of groups) {
    value = (value << 16n) | BigInt(g);
  }
  return value;
}

function uint32ToIpv4(value) {
  return [
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  ].join(".");
}

function classifyIp(rawHost) {
  const stripped = rawHost.replace(/^\[|\]$/g, "");
  const withoutZone = stripped.includes("%")
    ? stripped.slice(0, stripped.indexOf("%"))
    : stripped;
  const family = isIP(withoutZone);
  if (family === 4) {
    return {
      isIp: true,
      loopback: isIpv4Loopback(withoutZone),
      public: isIpv4Public(withoutZone),
    };
  }
  if (family === 6) {
    const addr = parseIpv6ToBigInt(stripped);
    if (addr === undefined) {
      return { isIp: true, loopback: false, public: false };
    }
    // Unwrap IPv4-mapped (::ffff:0:0/96) and well-known NAT64 (64:ff9b::/96)
    const prefix96 = addr >> 32n;
    if (prefix96 === 0xffffn || prefix96 === 0x0064ff9b0000000000000000n) {
      const v4 = uint32ToIpv4(Number(addr & 0xffffffffn));
      return {
        isIp: true,
        loopback: isIpv4Loopback(v4),
        public: isIpv4Public(v4),
      };
    }
    // :: (unspecified) and ::1 (loopback)
    if (addr === 0n) return { isIp: true, loopback: false, public: false };
    if (addr === 1n) return { isIp: true, loopback: true, public: false };
    // ff00::/8 (multicast), fc00::/7 (ULA), fe80::/10 (link-local), fec0::/10 (site-local)
    const top16 = Number(addr >> 112n);
    if ((top16 & 0xff00) === 0xff00)
      return { isIp: true, loopback: false, public: false };
    if ((top16 & 0xfe00) === 0xfc00)
      return { isIp: true, loopback: false, public: false };
    if ((top16 & 0xffc0) === 0xfe80 || (top16 & 0xffc0) === 0xfec0)
      return { isIp: true, loopback: false, public: false };
    // 2001:db8::/32 (documentation)
    if (addr >> 96n === 0x20010db8n)
      return { isIp: true, loopback: false, public: false };
    // 2000::/3 is the global unicast allocation
    const isGlobalUnicast = (top16 & 0xe000) === 0x2000;
    return { isIp: true, loopback: false, public: isGlobalUnicast };
  }
  return { isIp: false, loopback: false, public: false };
}

export function nonPublicUrlReason(rawUrl, options = {}) {
  const allowLoopback = Boolean(options.allowLoopback);
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return "malformed URL";
  }
  const scheme = parsed.protocol.slice(0, -1).toLowerCase();
  const host = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!host) return "missing host";
  if (parsed.username || parsed.password) return "credentials in URL";

  const ipInfo = classifyIp(host);
  if (ipInfo.isIp) {
    if (allowLoopback && ipInfo.loopback) return undefined;
    if (!ipInfo.public) return `non-public download host ${host}`;
  } else {
    const isLoopbackName = host === "localhost" || host.endsWith(".localhost");
    if (allowLoopback && isLoopbackName) return undefined;
    if (
      ALWAYS_INTERNAL_HOSTS.has(host) ||
      !host.includes(".") ||
      INTERNAL_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))
    ) {
      return `non-public download host ${host}`;
    }
  }
  if (scheme !== "https") {
    return `non-HTTPS download scheme ${scheme}`;
  }
  return undefined;
}

function collectJsonStrings(value, out) {
  const stack = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      out.push(current);
    } else if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) stack.push(current[i]);
    } else if (current && typeof current === "object") {
      for (const child of Object.values(current)) stack.push(child);
    }
  }
}

function trimTrailingUrlPunctuation(rawUrl) {
  let url = rawUrl;
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (
      last === "." ||
      last === "," ||
      last === ";" ||
      last === ":" ||
      last === "}"
    ) {
      url = url.slice(0, -1);
      continue;
    }
    if (last === "]") {
      let openCount = 0;
      let closeCount = 0;
      for (const ch of url) {
        if (ch === "[") openCount += 1;
        else if (ch === "]") closeCount += 1;
      }
      if (closeCount > openCount) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

export function checkPackagedJsonBytes(relativePath, bytes) {
  const allowLoopback = relativePath.startsWith("fixtures/");
  let text = bytes.toString("utf8");
  if (text.startsWith("\ufeff")) text = text.slice(1);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [`${relativePath} is not valid JSON`];
  }
  const strings = [];
  collectJsonStrings(parsed, strings);
  const problems = [];
  const seen = new Set();
  for (const str of strings) {
    URL_PATTERN.lastIndex = 0;
    let match;
    while ((match = URL_PATTERN.exec(str)) !== null) {
      const url = trimTrailingUrlPunctuation(match[0]);
      if (seen.has(url)) continue;
      const reason = nonPublicUrlReason(url, { allowLoopback });
      if (reason) {
        seen.add(url);
        problems.push(`${relativePath} uses ${reason} (${url})`);
      }
    }
  }
  return problems;
}

function readTarString(header, start, length) {
  const slice = header.subarray(start, start + length);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero >= 0 ? zero : slice.length).toString("utf8");
}

function parseTarSize(header) {
  const first = header[124];
  if ((first & 0x80) !== 0) {
    // GNU base-256 big-endian integer
    let size = 0n;
    for (let i = 125; i < 136; i++) {
      size = (size << 8n) | BigInt(header[i]);
    }
    const asNumber = Number(size);
    if (!Number.isSafeInteger(asNumber) || asNumber < 0) {
      throw new Error("tar entry size exceeds safe integer range");
    }
    return asNumber;
  }
  const raw = readTarString(header, 124, 12).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`invalid tar entry size ${JSON.stringify(raw)}`);
  }
  return Number.parseInt(raw, 8);
}

function parsePaxRecords(buf) {
  const records = {};
  let offset = 0;
  while (offset < buf.length) {
    const space = buf.indexOf(0x20, offset);
    if (space < 0) break;
    const len = Number.parseInt(
      buf.subarray(offset, space).toString("ascii"),
      10,
    );
    if (!Number.isFinite(len) || len <= 0 || offset + len > buf.length) break;
    const record = buf.subarray(space + 1, offset + len).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) {
      const key = record.slice(0, eq);
      const val = record.slice(eq + 1).replace(/\n$/, "");
      records[key] = val;
    }
    offset += len;
  }
  return records;
}

function localmodelsManifestRelative(rawName) {
  const normalized = rawName.replace(/^\.\//, "").replace(/^\/+/, "");
  for (const prefix of [
    "package/modules/localmodels/",
    "modules/localmodels/",
  ]) {
    if (normalized.startsWith(prefix)) {
      const rel = normalized.slice(prefix.length);
      if (rel.includes("..") || rel.includes("\\")) {
        throw new Error(`unsafe localmodels archive path ${rawName}`);
      }
      if (rel.endsWith(".json")) {
        return rel;
      }
      return undefined;
    }
  }
  return undefined;
}

function isZeroBlock(block) {
  for (let i = 0; i < 512; i++) {
    if (block[i] !== 0) return false;
  }
  return true;
}

export async function checkKitArchive(archivePath) {
  const seenManifests = new Set();
  const problems = [];

  let buffer = Buffer.alloc(0);
  let state = "header";
  let pendingBytes = 0;
  let padBytes = 0;
  let currentCapture = undefined; // { kind: "manifest" | "pax" | "longname", rel?: string, chunks: Buffer[] }
  let nextPaxPath = undefined;
  let nextPaxSize = undefined;
  let nextLongName = undefined;
  let eofZeroBlocks = 0;

  const consume = () => {
    while (true) {
      if (state === "header") {
        if (buffer.length < 512) return;
        const header = buffer.subarray(0, 512);
        buffer = buffer.subarray(512);
        if (isZeroBlock(header)) {
          eofZeroBlocks += 1;
          if (eofZeroBlocks >= 2) {
            state = "done";
            return;
          }
          continue;
        }
        eofZeroBlocks = 0;

        const typeByte = header[156];
        const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
        const rawName = readTarString(header, 0, 100);
        const prefix = readTarString(header, 345, 155);
        const baseName = prefix ? `${prefix}/${rawName}` : rawName;
        const headerSize = parseTarSize(header);
        const size = nextPaxSize !== undefined ? nextPaxSize : headerSize;
        const entryName =
          nextPaxPath !== undefined
            ? nextPaxPath
            : nextLongName !== undefined
              ? nextLongName
              : baseName;

        if (typeFlag === "x") {
          nextPaxPath = undefined;
          nextPaxSize = undefined;
          pendingBytes = headerSize;
          padBytes = (512 - (headerSize % 512)) % 512;
          currentCapture = { kind: "pax", chunks: [] };
          state = pendingBytes > 0 ? "data" : "pad";
          continue;
        }
        if (typeFlag === "L") {
          nextLongName = undefined;
          pendingBytes = headerSize;
          padBytes = (512 - (headerSize % 512)) % 512;
          currentCapture = { kind: "longname", chunks: [] };
          state = pendingBytes > 0 ? "data" : "pad";
          continue;
        }
        if (typeFlag === "g") {
          // Skip global PAX header
          pendingBytes = headerSize;
          padBytes = (512 - (headerSize % 512)) % 512;
          currentCapture = undefined;
          state = pendingBytes > 0 ? "data" : "pad";
          continue;
        }

        // Consume pending overrides for this real entry
        nextPaxPath = undefined;
        nextPaxSize = undefined;
        nextLongName = undefined;

        const rel = localmodelsManifestRelative(entryName);
        if (rel !== undefined) {
          if (typeFlag !== "0") {
            throw new Error(`${rel} is not a regular manifest file`);
          }
          if (size > MAX_MANIFEST_BYTES) {
            throw new Error(`${rel} exceeds maximum manifest size`);
          }
          seenManifests.add(rel);
          currentCapture = { kind: "manifest", rel, chunks: [] };
        } else {
          currentCapture = undefined;
        }

        pendingBytes = size;
        padBytes = (512 - (size % 512)) % 512;
        if (pendingBytes === 0) {
          if (currentCapture?.kind === "manifest") {
            problems.push(
              ...checkPackagedJsonBytes(currentCapture.rel, Buffer.alloc(0)),
            );
          }
          currentCapture = undefined;
          state = padBytes > 0 ? "pad" : "header";
        } else {
          state = "data";
        }
      } else if (state === "data") {
        if (buffer.length === 0) return;
        const take = Math.min(pendingBytes, buffer.length);
        if (currentCapture) {
          currentCapture.chunks.push(Buffer.from(buffer.subarray(0, take)));
        }
        buffer = buffer.subarray(take);
        pendingBytes -= take;
        if (pendingBytes === 0) {
          if (currentCapture) {
            const payload = Buffer.concat(currentCapture.chunks);
            if (currentCapture.kind === "pax") {
              const pax = parsePaxRecords(payload);
              if (pax.path !== undefined) nextPaxPath = pax.path;
              if (pax.size !== undefined) {
                const parsedSize = Number.parseInt(pax.size, 10);
                if (Number.isSafeInteger(parsedSize) && parsedSize >= 0) {
                  nextPaxSize = parsedSize;
                }
              }
            } else if (currentCapture.kind === "longname") {
              nextLongName = payload.toString("utf8").replace(/\0+$/, "");
            } else if (currentCapture.kind === "manifest") {
              problems.push(
                ...checkPackagedJsonBytes(currentCapture.rel, payload),
              );
            }
            currentCapture = undefined;
          }
          state = padBytes > 0 ? "pad" : "header";
        }
      } else if (state === "pad") {
        if (buffer.length < padBytes) return;
        buffer = buffer.subarray(padBytes);
        padBytes = 0;
        state = "header";
      } else {
        // state === "done"
        buffer = Buffer.alloc(0);
        return;
      }
    }
  };

  await pipeline(
    createReadStream(archivePath),
    createGunzip(),
    async (source) => {
      for await (const chunk of source) {
        if (state === "done") continue;
        buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
        consume();
      }
    },
  );

  if (state === "data" || state === "pad") {
    throw new Error("truncated tar archive");
  }

  const missing = [...REQUIRED_MANIFESTS]
    .filter((name) => !seenManifests.has(name))
    .sort();
  if (missing.length > 0) {
    throw new Error(`missing localmodels manifest ${missing.join(", ")}`);
  }
  if (problems.length > 0) {
    throw new Error(problems.slice(0, 5).join("; "));
  }
}

async function main() {
  const archivePath = process.argv[2];
  if (!archivePath) {
    process.stderr.write(
      "Usage: check-localmodels-kit-downloads.mjs <archive.tgz>\n",
    );
    return 1;
  }
  try {
    await checkKitArchive(archivePath);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `desktop-release: invalid localmodels kit: ${message}\n`,
    );
    return 1;
  }
}

if (isDirectRun(import.meta.url)) {
  process.exitCode = await main();
}
