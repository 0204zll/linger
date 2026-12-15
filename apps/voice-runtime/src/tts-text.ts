// Local TTS WAV ceiling is 2.6 MB per request (~27s at 48 kHz mono PCM16,
// ~55s at 24 kHz). Budget weighted speech units so every chunk stays well
// under ~12-20s even for dense non-ASCII scripts at 48 kHz and 0.5x speed.
const BASE_LOCAL_CHUNK_WEIGHT_AT_24KHZ = 300;
const CONSERVATIVE_DEFAULT_SAMPLE_RATE = 48_000;
const MIN_CHUNK_WEIGHT = 24;
const NON_ASCII_SPEECH_WEIGHT = 3.5;

// The first chunk stays short in every mode: engines that synthesize whole
// sentences offline (Kokoro through sherpa-onnx) emit no audio until the entire
// first chunk is computed, so its length sets time-to-first-audio, while
// frame-streaming engines start equally fast on any length. The minimum avoids
// choppy 1-2 word fragments.
const FIRST_CHUNK_MIN_WEIGHT = 18;
const FIRST_CHUNK_MAX_WEIGHT = 72;

// Streaming PCM mode has no 2.6 MB WAV ceiling; later chunks only need to stay
// comfortably under model frame limits (~30 s for 12.5 Hz codec models).
const STREAM_MAX_CHUNK_WEIGHT = 220;
// Frame-streaming autoregressive TTS (MOSS) starts audio in ~160 ms regardless
// of chunk length and synthesizes up to 30 s per stream, so consecutive
// sentences pack up to ~103 CJK / ~360 ASCII chars to avoid cold-start timbre
// switches across mid-paragraph chunk boundaries.
const FRAME_STREAM_MAX_CHUNK_WEIGHT = 360;

// Each chunk is synthesized while the previous one plays, so a chunk may be at
// most this many times longer than the one before it; a short first fragment
// followed by a long sentence would otherwise leave silence while that
// sentence is computed.
const CHUNK_GROWTH_FACTOR = 3;

const TRAILING_CLOSERS_RE = /["')\]}\s\u201d\u2019\u300d\u300f\u3011\uff09]+$/u;
const TERMINAL_PUNCT_RE = /[.!?\u3002\uff01\uff1f\u2026]$/u;
const CLAUSE_PUNCT_RE = /[,;:\u3001\uff0c\uff1b\uff1a\u2014\u2013]$/u;
const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff]/u;
const MIXED_QUESTION_EXCLAIM_RE =
  /(?:[?\uff1f]+[!?\uff01\uff1f]*[!\uff01]+|[!\uff01]+[!?\uff01\uff1f]*[?\uff1f]+)/gu;
const FULLWIDTH_EXCLAIM_RE = /\uff01+/gu;
const ASCII_EXCLAIM_RE = /!+/gu;
const EXPRESSIVE_TILDE_RE = /[~\uff5e]+/gu;
// Em-dashes, horizontal bars, repeated en/ASCII dashes, and spaced en-dashes
// cause autoregressive TTS (MOSS) to sample multi-second dead pauses and lose
// prosody/timbre continuity; unspaced single en-dashes (e.g. `3-5`) stay intact.
const PAUSE_DASH_RE =
  /\s*(?:[\u2014\u2015]+|[\u2013]{2,}|--+)\s*|[ \t]+\u2013[ \t]+/gu;
const TILDE_STOP_AFTER_RE =
  /[.!?,;:\u3002\uff0c\uff01\uff1f\u3001\uff1b\uff1a\u2026"')\]}\u201d\u2019\u300d\u300f\u3011\uff09]/u;
const INTER_SENTENCE_PAUSE_MS = 360;
const INTER_CLAUSE_PAUSE_MS = 160;
const INTER_FALLBACK_PAUSE_MS = 120;

export interface ChunkSpeechTextOptions {
  readonly sampleRate?: number;
  readonly speed?: number;
  readonly maxWeight?: number;
  readonly firstChunkMaxWeight?: number;
  readonly streaming?: boolean;
  /**
   * True for frame-streaming autoregressive TTS (MOSS) whose time-to-first-audio
   * is independent of chunk length. Packs adjacent short sentences together from
   * chunk 0 to avoid cold-start prosody shifts between sentences.
   */
  readonly frameStreaming?: boolean;
}

/**
 * Returns true for frame-streaming autoregressive local TTS models (currently
 * MOSS-TTS-Nano) that stream audio frames immediately regardless of text length.
 */
export function isFrameStreamingAutoregressiveTts(
  modelId: string | undefined,
): boolean {
  return (
    typeof modelId === "string" &&
    modelId.trim().toLowerCase().startsWith("moss-")
  );
}

export const DEFAULT_MOSS_SPEED = 1.05;

// The shared normal-speed setting is 1.0. Keep explicit non-default
// preferences and apply the faster default only to MOSS.
export function localSpeechSpeed(
  modelId: string | undefined,
  speed: number | undefined,
): number | undefined {
  return isFrameStreamingAutoregressiveTts(modelId) &&
    (speed === undefined || speed === 1)
    ? DEFAULT_MOSS_SPEED
    : speed;
}

/**
 * Softens high-arousal punctuation (`!`, fullwidth `!`, drawl `~`) and
 * long-pause dashes (`—`, `--`, spaced `–`) before autoregressive TTS
 * synthesis (MOSS) so excited marks or em-dashes do not trigger exaggerated
 * pitch swings, multi-second dead silence, or timbre drift, while preserving
 * numeric ranges (`3~5`, `3–5`), ellipses (`...`), and question inflection
 * (`?!` -> `?`).
 */
export function softenAutoregressiveTtsPunctuation(text: string): string {
  if (!text) return "";
  // Drop orphan leading exclamation marks that can land at the start of a
  // streaming clause when a chunker splits across `?!` / fullwidth `?!`.
  let out = text.trimStart().replace(/^[!\uff01]+/u, "");
  out = out.replace(MIXED_QUESTION_EXCLAIM_RE, (match, offset: number) => {
    const prev = offset > 0 ? out[offset - 1]! : "";
    return match.includes("\uff1f") ||
      match.includes("\uff01") ||
      CJK_CHAR_RE.test(prev)
      ? "\uff1f"
      : "?";
  });
  out = out.replace(FULLWIDTH_EXCLAIM_RE, "\u3002");
  out = out.replace(ASCII_EXCLAIM_RE, (_match, offset: number, src: string) => {
    const prev = offset > 0 ? src[offset - 1]! : "";
    return CJK_CHAR_RE.test(prev) ? "\u3002" : ".";
  });
  out = out.replace(PAUSE_DASH_RE, (match, offset: number, src: string) => {
    const prevNonSpace = src.slice(0, offset).trimEnd().slice(-1);
    const nextNonSpace = src
      .slice(offset + match.length)
      .trimStart()
      .slice(0, 1);
    if (!prevNonSpace || !nextNonSpace) {
      return "";
    }
    const isCjk =
      CJK_CHAR_RE.test(prevNonSpace) || CJK_CHAR_RE.test(nextNonSpace);
    if (
      TILDE_STOP_AFTER_RE.test(prevNonSpace) ||
      TILDE_STOP_AFTER_RE.test(nextNonSpace)
    ) {
      return isCjk ? "" : " ";
    }
    return isCjk ? "\u3002" : ". ";
  });
  out = out.replace(
    EXPRESSIVE_TILDE_RE,
    (match, offset: number, src: string) => {
      const prevNonSpace = src.slice(0, offset).trimEnd().slice(-1);
      const after = src.slice(offset + match.length);
      const nextNonSpace = after.trimStart().slice(0, 1);
      if (/[0-9]/u.test(prevNonSpace) && /[0-9]/u.test(nextNonSpace)) {
        return match;
      }
      if (!nextNonSpace || TILDE_STOP_AFTER_RE.test(nextNonSpace)) {
        return "";
      }
      if (match.includes("\uff5e") || CJK_CHAR_RE.test(prevNonSpace)) {
        return "\uff0c";
      }
      return after.startsWith(" ") ? "," : ", ";
    },
  );
  out = out
    .replace(/\u3002{2,}/gu, "\u3002")
    .replace(/\uff1f{2,}/gu, "\uff1f")
    .replace(/\?{2,}/gu, "?")
    .replace(/(?<!\.)\.\.(?!\.)/gu, ".")
    .replace(/\s+([,.;?\u3002\uff0c\uff1f\uff1b\uff1a\u3001])/gu, "$1");
  return out.trim();
}

/**
 * Returns true for whole-chunk sentence-batch local TTS models (currently
 * Kokoro) whose sidecar worker synthesizes each sentence offline behind a
 * single lock rather than streaming audio frames incrementally.
 */
export function isWholeChunkSentenceTts(modelId: string | undefined): boolean {
  return (
    typeof modelId === "string" &&
    modelId.trim().toLowerCase().startsWith("kokoro")
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Returns true when `code` belongs to a script that does not separate words
 * with spaces (CJK ideographs/kana/punctuation, Hangul, fullwidth/halfwidth
 * forms, Thai, Lao, Tibetan, Myanmar, Khmer). Accented European letters and
 * spaced scripts return false so words keep spaces and are not split mid-word.
 */
export function isUnspacedScriptCodePoint(code: number): boolean {
  return (
    // Thai (0E00-0E7F), Lao (0E80-0EFF), Tibetan (0F00-0FFF), Myanmar (1000-109F)
    (code >= 0x0e00 && code <= 0x109f) ||
    // Hangul Jamo
    (code >= 0x1100 && code <= 0x11ff) ||
    // Khmer
    (code >= 0x1780 && code <= 0x17ff) ||
    // CJK Symbols & Punctuation, Hiragana, Katakana, Bopomofo, Hangul Compat Jamo,
    // CJK Strokes, Katakana Phonetic Extensions, Enclosed CJK, CJK Compat, Ext A
    (code >= 0x3000 && code <= 0x4dbf) ||
    // CJK Unified Ideographs
    (code >= 0x4e00 && code <= 0x9fff) ||
    // Hangul Syllables
    (code >= 0xac00 && code <= 0xd7af) ||
    // CJK Compatibility Ideographs
    (code >= 0xf900 && code <= 0xfaff) ||
    // Fullwidth forms & Halfwidth Katakana
    (code >= 0xff01 && code <= 0xff9f) ||
    // CJK Unified Ideographs Extensions B-F & Compatibility Supplement
    (code >= 0x20000 && code <= 0x2fa1f)
  );
}

/** Returns the last Unicode code point of a string, handling surrogate pairs. */
export function lastCodePoint(text: string): number {
  if (text.length === 0) return 0;
  const last = text.charCodeAt(text.length - 1);
  if (last >= 0xdc00 && last <= 0xdfff && text.length >= 2) {
    const prev = text.charCodeAt(text.length - 2);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      return ((prev - 0xd800) << 10) + (last - 0xdc00) + 0x10000;
    }
  }
  return last;
}

/** Speech duration weight for a single Unicode code point. */
export function codePointSpeechWeight(code: number): number {
  return isUnspacedScriptCodePoint(code) || code > 0xffff
    ? NON_ASCII_SPEECH_WEIGHT
    : 1;
}

function charSpeechWeight(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  return codePointSpeechWeight(code);
}

export function weightedSpeechLength(text: string): number {
  let total = 0;
  for (const ch of text) {
    total += charSpeechWeight(ch);
  }
  return total;
}

function resolveChunkWeightBudget(options?: ChunkSpeechTextOptions): number {
  if (options?.maxWeight !== undefined && Number.isFinite(options.maxWeight)) {
    return Math.max(MIN_CHUNK_WEIGHT, Math.floor(options.maxWeight));
  }
  const speedScale =
    options?.speed !== undefined && Number.isFinite(options.speed)
      ? clamp(options.speed, 0.5, 1.0)
      : 1.0;
  if (options?.frameStreaming) {
    return Math.max(
      MIN_CHUNK_WEIGHT,
      Math.floor(FRAME_STREAM_MAX_CHUNK_WEIGHT * speedScale),
    );
  }
  if (options?.streaming) {
    return Math.max(
      MIN_CHUNK_WEIGHT,
      Math.floor(STREAM_MAX_CHUNK_WEIGHT * speedScale),
    );
  }
  const sampleRate =
    options?.sampleRate !== undefined &&
    Number.isFinite(options.sampleRate) &&
    options.sampleRate > 0
      ? options.sampleRate
      : CONSERVATIVE_DEFAULT_SAMPLE_RATE;
  const sampleRateScale = 24_000 / Math.max(24_000, sampleRate);
  return Math.max(
    MIN_CHUNK_WEIGHT,
    Math.floor(BASE_LOCAL_CHUNK_WEIGHT_AT_24KHZ * sampleRateScale * speedScale),
  );
}

/**
 * Computes a natural silence gap (quantized to 20 ms frames) to insert between
 * independently synthesized TTS segments so adjacent sentences never collide.
 */
export function interSegmentPauseMs(
  previousSegment: string,
  speed?: number,
): number {
  const core = previousSegment.trim().replace(TRAILING_CLOSERS_RE, "");
  let baseMs = INTER_FALLBACK_PAUSE_MS;
  if (TERMINAL_PUNCT_RE.test(core)) {
    baseMs = INTER_SENTENCE_PAUSE_MS;
  } else if (CLAUSE_PUNCT_RE.test(core)) {
    baseMs = INTER_CLAUSE_PAUSE_MS;
  }
  const effectiveSpeed =
    speed !== undefined && Number.isFinite(speed)
      ? clamp(speed, 0.75, 1.5)
      : 1.0;
  const scaled = baseMs / effectiveSpeed;
  return Math.max(40, Math.round(scaled / 20) * 20);
}

/**
 * Strips Markdown formatting, code blocks, URLs, and structural noise so
 * Local TTS speaks clean prose instead of reading raw syntax aloud.
 */
export function sanitizeTextForSpeech(raw: string): string {
  let text = raw.replace(/\r\n?/gu, "\n");
  // Drop fenced code blocks (backticks or tildes).
  text = text.replace(/```[\s\S]*?```/gu, " ");
  text = text.replace(/~~~[\s\S]*?~~~/gu, " ");
  // Drop Markdown images; keep link labels.
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/gu, " ");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1");
  // Drop bare HTTP(S) URLs.
  text = text.replace(/\bhttps?:\/\/[^\s<>()]+/giu, " ");
  // Unwrap inline code ticks.
  text = text.replace(/`([^`\n]+)`/gu, "$1");
  // Drop internal reasoning and native tool-call markup blocks wholesale so
  // tool parameter values or thoughts are never read aloud if leaked upstream.
  text = text.replace(/<think>[\s\S]*?<\/think>/giu, " ");
  text = text.replace(/<think>[\s\S]*$/giu, " ");
  text = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/giu, " ");
  text = text.replace(/<tool_call>[\s\S]*$/giu, " ");
  text = text.replace(
    /<function\s*=\s*[^\s>]+\s*>[\s\S]*?<\/function>/giu,
    " ",
  );
  // Strip HTML tags.
  text = text.replace(/<\/?[A-Za-z][^>\n]*>/gu, " ");
  // Drop Markdown table separator rows and horizontal rules.
  text = text.replace(/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*$/gmu, " ");
  text = text.replace(/^\s*(?:[-*_]\s*){3,}$/gmu, " ");
  // Strip heading, blockquote, and list markers at line start.
  text = text.replace(/^\s{0,3}#{1,6}\s+/gmu, "");
  text = text.replace(/^\s{0,3}(?:>\s*)+/gmu, "");
  text = text.replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gmu, "");
  // Replace table pipes with brief pauses.
  text = text.replace(/\|/gu, ", ");
  // Remove emphasis/strikethrough delimiters.
  text = text.replace(/\*\*([^*\n]+)\*\*/gu, "$1");
  text = text.replace(/__([^_\n]+)__/gu, "$1");
  text = text.replace(/~~([^~\n]+)~~/gu, "$1");
  text = text.replace(/(^|[^\w])\*([^*\n]+)\*(?=[^\w]|$)/gu, "$1$2");
  text = text.replace(/(^|[^\w])_([^_\n]+)_(?=[^\w]|$)/gu, "$1$2");
  // Collapse paragraph breaks into sentence pauses and normalize whitespace.
  text = text.replace(/\n{2,}/gu, "\n");
  text = text
    .split("\n")
    .map((line) => line.replace(/[ \t]+/gu, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  return text.trim();
}

/** Joins two speech segments, omitting a space only after unspaced scripts. */
export function joinSpeechSegments(left: string, right: string): string {
  if (!left) return right;
  if (!right) return left;
  const lastCode = lastCodePoint(left);
  return isUnspacedScriptCodePoint(lastCode)
    ? `${left}${right}`
    : `${left} ${right}`;
}

function splitByWeight(text: string, maxWeight: number): string[] {
  const result: string[] = [];
  let buffer = "";
  let weight = 0;
  for (const ch of text) {
    const chWeight = charSpeechWeight(ch);
    if (buffer && weight + chWeight > maxWeight) {
      const trimmed = buffer.trim();
      if (trimmed) result.push(trimmed);
      buffer = ch;
      weight = chWeight;
    } else {
      buffer += ch;
      weight += chWeight;
    }
  }
  const tail = buffer.trim();
  if (tail) result.push(tail);
  return result;
}

// A delta ending in "10:" or "12," needs one more character to distinguish
// a numeric separator from a clause break. The next push rescans the buffer.
export function isNumericSeparator(text: string, index: number): boolean {
  // Match at this offset so digits spanning two UTF-16 code units stay intact.
  const separator = /(?<=\p{Nd})[,:](?=\p{Nd}|$)/uy;
  separator.lastIndex = index;
  return separator.test(text);
}

function splitIntoClauses(segment: string): string[] {
  const clauses: string[] = [];
  let start = 0;
  for (const { index } of segment.matchAll(
    /[,;:\u3001\uff0c\uff1b\uff1a\u2014]/gu,
  )) {
    if (isNumericSeparator(segment, index)) continue;
    clauses.push(segment.slice(start, index + 1).trim());
    start = index + 1;
  }
  const tail = segment.slice(start).trim();
  if (tail) clauses.push(tail);
  return clauses;
}

function splitOversizedSegment(segment: string, maxWeight: number): string[] {
  const clauses = splitIntoClauses(segment);
  const pieces: string[] = [];
  for (const clause of clauses) {
    if (weightedSpeechLength(clause) <= maxWeight) {
      pieces.push(clause);
      continue;
    }
    const words = clause.split(/\s+/u).filter((part) => part.length > 0);
    if (words.length > 1) {
      let current = "";
      for (const word of words) {
        if (weightedSpeechLength(word) > maxWeight) {
          if (current) {
            pieces.push(current);
            current = "";
          }
          pieces.push(...splitByWeight(word, maxWeight));
          continue;
        }
        const candidate = current ? `${current} ${word}` : word;
        if (weightedSpeechLength(candidate) > maxWeight) {
          if (current) pieces.push(current);
          current = word;
        } else {
          current = candidate;
        }
      }
      if (current) pieces.push(current);
    } else {
      pieces.push(...splitByWeight(clause, maxWeight));
    }
  }
  return packSegments(pieces, maxWeight);
}

function packSegments(
  segments: readonly string[],
  maxWeight: number,
): string[] {
  const chunks: string[] = [];
  let current = "";
  for (const segment of segments) {
    if (!current) {
      current = segment;
      continue;
    }
    const combined = joinSpeechSegments(current, segment);
    if (weightedSpeechLength(combined) <= maxWeight) {
      current = combined;
    } else {
      chunks.push(current);
      current = segment;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * Splits sanitized prose into TTS chunks. The first chunk splits early at a
 * natural clause boundary for low time-to-first-audio; remaining chunks batch
 * full sentences, each at most a few times longer than the one before it, up
 * to the WAV ceiling, or the frame budget when streaming.
 */
export function chunkSpeechText(
  text: string,
  options?: ChunkSpeechTextOptions,
): string[] {
  const normalized = text.trim();
  if (!normalized) return [];

  const maxWeight = resolveChunkWeightBudget(options);
  const firstBudget = Math.min(
    maxWeight,
    Math.max(
      MIN_CHUNK_WEIGHT,
      Math.floor(options?.firstChunkMaxWeight ?? FIRST_CHUNK_MAX_WEIGHT),
    ),
  );

  // Split by line breaks and terminal sentence punctuation first.
  const sentences: string[] = [];
  for (const paragraph of normalized.split(/\n+/u)) {
    const trimmed = paragraph.trim();
    if (!trimmed) continue;
    const parts = trimmed
      .split(/(?<=[.!?\u3002\uff01\uff1f\u2026])\s+/u)
      .flatMap((part) =>
        part.split(
          /(?<=[\u3002\uff01\uff1f\u2026])(?=[^\s"')\u201d\u300d\u300f.!?\u3002\uff01\uff1f\u2026])/u,
        ),
      )
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    sentences.push(...parts);
  }
  if (sentences.length === 0) return [];

  if (options?.frameStreaming && options.firstChunkMaxWeight === undefined) {
    const units = sentences.flatMap((sentence) =>
      weightedSpeechLength(sentence) <= maxWeight
        ? [sentence]
        : splitOversizedSegment(sentence, maxWeight),
    );
    return packSegments(units, maxWeight);
  }

  // Build the short first chunk from clauses of the first sentence when the
  // first sentence is longer than the first-audio budget.
  const firstSentence = sentences[0]!;
  let firstChunk = "";
  const restSentences: string[] = [];

  if (weightedSpeechLength(firstSentence) <= firstBudget) {
    firstChunk = firstSentence;
    let next = 1;
    while (
      next < sentences.length &&
      weightedSpeechLength(firstChunk) < FIRST_CHUNK_MIN_WEIGHT
    ) {
      const candidate = joinSpeechSegments(firstChunk, sentences[next]!);
      if (weightedSpeechLength(candidate) > firstBudget) break;
      firstChunk = candidate;
      next += 1;
    }
    restSentences.push(...sentences.slice(next));
  } else {
    const clauses = splitIntoClauses(firstSentence);
    let idx = 0;
    while (idx < clauses.length) {
      const clause = clauses[idx]!;
      const candidate = joinSpeechSegments(firstChunk, clause);
      if (firstChunk && weightedSpeechLength(candidate) > firstBudget) {
        break;
      }
      if (!firstChunk && weightedSpeechLength(clause) > firstBudget) {
        const pieces = splitOversizedSegment(clause, firstBudget);
        firstChunk = pieces[0]!;
        if (pieces.length > 1) {
          restSentences.push(pieces.slice(1).reduce(joinSpeechSegments, ""));
        }
        idx += 1;
        break;
      }
      firstChunk = candidate;
      idx += 1;
      if (weightedSpeechLength(firstChunk) >= FIRST_CHUNK_MIN_WEIGHT) {
        break;
      }
    }
    if (idx < clauses.length) {
      restSentences.push(clauses.slice(idx).reduce(joinSpeechSegments, ""));
    }
    restSentences.push(...sentences.slice(1));
  }

  const chunks = firstChunk ? [firstChunk] : [];
  const nextBudget = (previous: string): number =>
    Math.min(
      maxWeight,
      Math.max(
        firstBudget,
        Math.floor(weightedSpeechLength(previous) * CHUNK_GROWTH_FACTOR),
      ),
    );
  let budget = firstChunk ? nextBudget(firstChunk) : maxWeight;
  let current = "";
  const units = [...restSentences];
  while (units.length > 0) {
    const unit = units.shift()!;
    if (!current) {
      const weight = weightedSpeechLength(unit);
      if (weight <= budget) {
        current = unit;
        continue;
      }
      // Growth only splits at clause boundaries; a single clause longer than
      // the budget stays whole up to the hard ceiling.
      const clauses = splitIntoClauses(unit);
      if (clauses.length > 1) {
        units.unshift(...clauses);
      } else if (weight <= maxWeight) {
        current = unit;
      } else {
        const pieces = splitOversizedSegment(unit, maxWeight);
        current = pieces[0]!;
        units.unshift(...pieces.slice(1));
      }
      continue;
    }
    const combined = joinSpeechSegments(current, unit);
    if (weightedSpeechLength(combined) <= budget) {
      current = combined;
      continue;
    }
    chunks.push(current);
    budget = nextBudget(current);
    current = "";
    units.unshift(unit);
  }
  if (current) chunks.push(current);
  return chunks;
}
