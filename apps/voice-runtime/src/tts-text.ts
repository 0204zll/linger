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

// Each chunk is synthesized while the previous one plays, so a chunk may be at
// most this many times longer than the one before it; a short first fragment
// followed by a long sentence would otherwise leave silence while that
// sentence is computed.
const CHUNK_GROWTH_FACTOR = 3;

const TRAILING_CLOSERS_RE = /["')\]}\s\u201d\u2019\u300d\u300f\u3011\uff09]+$/u;
const TERMINAL_PUNCT_RE = /[.!?\u3002\uff01\uff1f\u2026]$/u;
const CLAUSE_PUNCT_RE = /[,;:\u3001\uff0c\uff1b\uff1a\u2014\u2013]$/u;
const INTER_SENTENCE_PAUSE_MS = 360;
const INTER_CLAUSE_PAUSE_MS = 160;
const INTER_FALLBACK_PAUSE_MS = 120;

export interface ChunkSpeechTextOptions {
  readonly sampleRate?: number;
  readonly speed?: number;
  readonly maxWeight?: number;
  readonly firstChunkMaxWeight?: number;
  readonly streaming?: boolean;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function charSpeechWeight(char: string): number {
  const code = char.codePointAt(0) ?? 0;
  return code > 0x7f ? NON_ASCII_SPEECH_WEIGHT : 1;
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

function joinSegments(left: string, right: string): string {
  if (!left) return right;
  const lastCode = left.codePointAt(left.length - 1) ?? 0;
  return lastCode > 0x7f ? `${left}${right}` : `${left} ${right}`;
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

function splitIntoClauses(segment: string): string[] {
  return segment
    .split(/(?<=[,;:\u3001\uff0c\uff1b\uff1a\u2014])\s*/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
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
    const combined = joinSegments(current, segment);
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
          /(?<=[\u3002\uff01\uff1f\u2026])(?=[^\s"')\u201d\u300d\u300f])/u,
        ),
      )
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    sentences.push(...parts);
  }
  if (sentences.length === 0) return [];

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
      const candidate = joinSegments(firstChunk, sentences[next]!);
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
      const candidate = joinSegments(firstChunk, clause);
      if (firstChunk && weightedSpeechLength(candidate) > firstBudget) {
        break;
      }
      if (!firstChunk && weightedSpeechLength(clause) > firstBudget) {
        const pieces = splitOversizedSegment(clause, firstBudget);
        firstChunk = pieces[0]!;
        if (pieces.length > 1) {
          restSentences.push(pieces.slice(1).reduce(joinSegments, ""));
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
      restSentences.push(clauses.slice(idx).reduce(joinSegments, ""));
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
    const combined = joinSegments(current, unit);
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
