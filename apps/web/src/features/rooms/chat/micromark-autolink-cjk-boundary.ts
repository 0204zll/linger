/** @license Adapted from micromark-extension-gfm-autolink-literal 2.1.0.
 * (The MIT License)
 *
 * Copyright (c) 2020 Titus Wormer <tituswormer@gmail.com>
 *
 * Permission is hereby granted, free of charge, to any person obtaining
 * a copy of this software and associated documentation files (the
 * 'Software'), to deal in the Software without restriction, including
 * without limitation the rights to use, copy, modify, merge, publish,
 * distribute, sublicense, and/or sell copies of the Software, and to
 * permit persons to whom the Software is furnished to do so, subject to
 * the following conditions:
 *
 * The above copyright notice and this permission notice shall be
 * included in all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED 'AS IS', WITHOUT WARRANTY OF ANY KIND,
 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 * MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.
 * IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
 * CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT,
 * TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE
 * SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
 */

/**
 * CJK-aware bare autolink tokenizers for micromark.
 *
 * These tokenizers replace the GFM URL constructs in place, preserving email
 * precedence. Non-ASCII punctuation ends bare URLs; selected ASCII sentence
 * marks do so before unspaced non-ASCII text. Keep URL syntax such as
 * international domain labels, underscores in paths, and balanced parentheses.
 */

import {
  asciiAlpha,
  asciiAlphanumeric,
  asciiControl,
  asciiDigit,
  asciiHexDigit,
  markdownLineEndingOrSpace,
  unicodePunctuation,
  unicodeWhitespace,
} from "micromark-util-character";
import type {
  Code,
  Construct,
  ConstructRecord,
  Effects,
  Event,
  Extension,
  State,
  TokenizeContext,
} from "micromark-util-types";

declare module "micromark-util-types" {
  // Token types this extension produces, mirroring the augmentation in
  // `micromark-extension-gfm-autolink-literal`.
  interface TokenTypeMap {
    literalAutolink: "literalAutolink";
    literalAutolinkEmail: "literalAutolinkEmail";
    literalAutolinkHttp: "literalAutolinkHttp";
    literalAutolinkWww: "literalAutolinkWww";
  }
  // Marker the shared `previousUnbalanced` walk sets on tokens.
  interface Token {
    _gfmAutolinkLiteralWalkedInto?: boolean;
  }
}

// A closing parenthesis is sentence punctuation only if it is unmatched.
export function isSentencePunctuation(code: Code): boolean {
  return (
    code === 33 || code === 34 || code === 41 || code === 44 || code === 59
  );
}

export function isNonAsciiBoundary(code: Code): boolean {
  return code !== null && code > 0x7f && unicodePunctuation(code);
}

export function isTrailPunctuation(code: Code): boolean {
  return (
    isSentencePunctuation(code) ||
    code === 38 ||
    code === 39 ||
    code === 42 ||
    code === 46 ||
    code === 58 ||
    code === 60 ||
    code === 63 ||
    code === 93 ||
    code === 95 ||
    code === 126
  );
}

const wwwPrefix: Construct = {
  partial: true,
  tokenize: tokenizeWwwPrefix,
};
const domain: Construct = {
  partial: true,
  tokenize: tokenizeDomain,
};
const path: Construct = {
  partial: true,
  tokenize: tokenizePath,
};
const trail: Construct = {
  partial: true,
  tokenize: tokenizeTrail,
};

const trailBeforeBalancedParen: Construct = {
  partial: true,
  tokenize(effects, ok, nok) {
    return tokenizeTrail(effects, ok, nok, true);
  },
};

const wwwAutolink: Construct = {
  name: "wwwAutolink",
  previous: previousWww,
  tokenize: tokenizeWwwAutolink,
};
const protocolAutolink: Construct = {
  name: "protocolAutolink",
  previous: previousProtocol,
  tokenize: tokenizeProtocolAutolink,
};

const text: ConstructRecord = {
  "104": [protocolAutolink],
  "119": [wwwAutolink],
  "72": [protocolAutolink],
  "87": [wwwAutolink],
};

/** Replace the GFM URL constructs without changing their order. */
export function replaceGfmUrlAutolinks(extensions: Extension[]): void {
  let replaced = false;
  for (const [index, extension] of extensions.entries()) {
    if (!extension.text) continue;
    const patched = { ...extension.text };
    let changed = false;
    for (const code of Object.keys(text)) {
      const entry = patched[code];
      if (!entry) continue;
      const constructs = Array.isArray(entry) ? entry : [entry];
      patched[code] = constructs.map((construct) => {
        if (construct.name === protocolAutolink.name) {
          changed = true;
          return protocolAutolink;
        }
        if (construct.name === wwwAutolink.name) {
          changed = true;
          return wwwAutolink;
        }
        return construct;
      });
    }
    if (changed) {
      extensions[index] = { ...extension, text: patched };
      replaced = true;
    }
  }
  if (!replaced) extensions.push({ text });
}

/** `www` autolink literal, as upstream (arrow states capture `this`). */
function tokenizeWwwAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  // Note: inner states are arrow functions so they capture the tokenizer
  // context (`this`) lexically, and reference each other only at call time.
  const wwwStart = (code: Code): State | undefined => {
    if (
      (code !== 87 && code !== 119) ||
      !previousWww.call(this, this.previous) ||
      previousUnbalanced(this.events)
    ) {
      return nok(code);
    }
    effects.enter("literalAutolink");
    effects.enter("literalAutolinkWww");
    // Note: we *check*, so we can discard the `www.` we parsed.
    // If it worked, we consider it as a part of the domain.
    return effects.check(
      wwwPrefix,
      effects.attempt(domain, effects.attempt(path, wwwAfter), nok),
      nok,
    )(code);
  };

  const wwwAfter = (code: Code): State | undefined => {
    effects.exit("literalAutolinkWww");
    effects.exit("literalAutolink");
    return ok(code);
  };

  return wwwStart;
}

/** Protocol autolink literal, as upstream (arrow states capture `this`). */
function tokenizeProtocolAutolink(
  this: TokenizeContext,
  effects: Effects,
  ok: State,
  nok: State,
): State {
  let buffer = "";
  let seen = false;

  const protocolStart = (code: Code): State | undefined => {
    if (
      (code === 72 || code === 104) &&
      previousProtocol.call(this, this.previous) &&
      !previousUnbalanced(this.events)
    ) {
      effects.enter("literalAutolink");
      effects.enter("literalAutolinkHttp");
      buffer += String.fromCodePoint(code);
      effects.consume(code);
      return protocolPrefixInside;
    }
    return nok(code);
  };

  const protocolPrefixInside = (code: Code): State | undefined => {
    // `5` is the size of `https`.
    if (code !== null && asciiAlpha(code) && buffer.length < 5) {
      buffer += String.fromCodePoint(code);
      effects.consume(code);
      return protocolPrefixInside;
    }
    if (code === 58) {
      const protocol = buffer.toLowerCase();
      if (protocol === "http" || protocol === "https") {
        effects.consume(code);
        return protocolSlashesInside;
      }
    }
    return nok(code);
  };

  const protocolSlashesInside = (code: Code): State | undefined => {
    if (code === 47) {
      effects.consume(code);
      if (seen) return afterProtocol;
      seen = true;
      return protocolSlashesInside;
    }
    return nok(code);
  };

  const afterProtocol = (code: Code): State | undefined => {
    return code === null ||
      asciiControl(code) ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      unicodePunctuation(code)
      ? nok(code)
      : effects.attempt(
          domain,
          effects.attempt(path, protocolAfter),
          nok,
        )(code);
  };

  const protocolAfter = (code: Code): State | undefined => {
    effects.exit("literalAutolinkHttp");
    effects.exit("literalAutolink");
    return ok(code);
  };

  return protocolStart;
}

/** `www` prefix, as upstream. */
function tokenizeWwwPrefix(effects: Effects, ok: State, nok: State): State {
  let size = 0;
  return wwwPrefixInside;

  function wwwPrefixInside(code: Code): State | undefined {
    if ((code === 87 || code === 119) && size < 3) {
      size += 1;
      effects.consume(code);
      return wwwPrefixInside;
    }
    if (code === 46 && size === 3) {
      effects.consume(code);
      return wwwPrefixAfter;
    }
    return nok(code);
  }

  function wwwPrefixAfter(code: Code): State | undefined {
    // If there is *anything*, we can link.
    return code === null ? nok(code) : ok(code);
  }
}

/** Domain, as upstream (Unicode domain labels such as IDNs stay valid). */
function tokenizeDomain(effects: Effects, ok: State, nok: State): State {
  let underscoreInLastSegment: boolean | undefined;
  let underscoreInLastLastSegment: boolean | undefined;
  /** @type {boolean | undefined} */
  let seen: boolean | undefined;
  return domainInside;

  function domainInside(code: Code): State | undefined {
    // Check whether this marker, which is a trailing punctuation marker,
    // optionally followed by more trailing markers, and then followed by an
    // end, is a trail: the entire trail is then not part of the link.
    if (code === 46 || code === 95) {
      return effects.check(trail, domainAfter, domainAtPunctuation)(code);
    }
    // Unicode domains such as `www.テスト.com` keep working: non-ASCII
    // letters continue the domain. Unicode punctuation ends it, as upstream.
    if (
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code) ||
      (code !== 45 && unicodePunctuation(code))
    ) {
      return domainAfter(code);
    }
    seen = true;
    effects.consume(code);
    return domainInside;
  }

  function domainAtPunctuation(code: Code): State {
    if (code === 95) {
      // There is an underscore in the last segment of the domain.
      underscoreInLastSegment = true;
    } else {
      // Otherwise it is a `.`: save the last segment underscore in the
      // penultimate segment slot.
      underscoreInLastLastSegment = underscoreInLastSegment;
      underscoreInLastSegment = undefined;
    }
    effects.consume(code);
    return domainInside;
  }

  function domainAfter(code: Code): State | undefined {
    // Note: GitHub says a dot is needed, but that is not true:
    // <https://github.com/github/cmark-gfm/issues/279>
    if (underscoreInLastLastSegment || underscoreInLastSegment || !seen) {
      return nok(code);
    }
    return ok(code);
  }
}

/**
 * Path, as upstream, with one addition: non-ASCII Unicode punctuation and
 * symbols end the link because they never belong in a bare URL.
 */
function tokenizePath(effects: Effects, ok: State): State {
  let openParens = 0;
  return pathInside;

  function pathInside(code: Code): State | undefined {
    if (code === 40) {
      openParens += 1;
      effects.consume(code);
      return pathInside;
    }
    if (code === 41 && openParens > 0) {
      openParens -= 1;
      effects.consume(code);
      return pathInside;
    }
    if (isTrailPunctuation(code)) {
      return effects.check(
        openParens > 0 ? trailBeforeBalancedParen : trail,
        ok,
        pathAtPunctuation,
      )(code);
    }
    if (
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    // CJK and other non-ASCII punctuation or symbols end the link. They
    // never continue a bare URL the sender meant to share.
    if (isNonAsciiBoundary(code)) {
      return ok(code);
    }
    effects.consume(code);
    return pathInside;
  }

  function pathAtPunctuation(code: Code): State {
    effects.consume(code);
    return pathInside;
  }
}

/**
 * Trail, as upstream, with two additions. The trail is the run of trailing
 * punctuation after a bare URL: `ok` excludes it from the link, `nok` keeps
 * it in the URL. Upstream ends the trail only at `<`, end of input, or
 * whitespace; this version also ends it at:
 *
 * - non-ASCII Unicode punctuation or symbols (`\p{P}` or `\p{S}`), and
 * - sentence punctuation directly followed by non-ASCII text.
 */
function tokenizeTrail(
  effects: Effects,
  ok: State,
  nok: State,
  hasOpenParen = false,
): State {
  /** Whether sentence punctuation precedes the current code. */
  let sentence = false;
  let referenceSize = 0;
  return trailState;

  function trailState(code: Code): State | undefined {
    // A trail can start before a balanced closing parenthesis.
    if (code === 41 && hasOpenParen) return nok(code);
    if (code === 38) {
      sentence = false;
      referenceSize = 0;
      effects.consume(code);
      return trailCharacterReferenceStart;
    }
    // A closing bracket can start an inline or reference link.
    if (code === 93) {
      sentence = false;
      effects.consume(code);
      return trailBracketAfter;
    }
    if (
      // `<` is an end.
      code === 60 ||
      // So is whitespace or the end of input.
      code === null ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    // CJK and other non-ASCII punctuation or symbols end the URL.
    if (isNonAsciiBoundary(code)) {
      return ok(code);
    }
    if (isTrailPunctuation(code)) {
      sentence = isSentencePunctuation(code);
      effects.consume(code);
      return trailState;
    }
    // Sentence punctuation directly followed by non-ASCII text is prose:
    // the URL ends before the punctuation.
    if (sentence && code !== null && code > 0x7f) {
      return ok(code);
    }
    return nok(code);
  }

  function trailBracketAfter(code: Code): State | undefined {
    // Whitespace or something that could start a resource or reference is
    // the end. Switch back to the trail otherwise.
    if (
      code === null ||
      code === 40 ||
      code === 91 ||
      markdownLineEndingOrSpace(code) ||
      unicodeWhitespace(code)
    ) {
      return ok(code);
    }
    return trailState(code);
  }

  function trailCharacterReferenceStart(code: Code): State | undefined {
    if (code === 35) {
      effects.consume(code);
      return trailNumericReferenceStart;
    }
    return asciiAlpha(code) ? trailNamedReference(code) : nok(code);
  }

  function trailNumericReferenceStart(code: Code): State | undefined {
    if (code === 88 || code === 120) {
      effects.consume(code);
      return trailHexReference;
    }
    return trailDecimalReference(code);
  }

  function trailNamedReference(code: Code): State | undefined {
    return trailReference(code, asciiAlphanumeric, 31, trailNamedReference);
  }

  function trailDecimalReference(code: Code): State | undefined {
    return trailReference(code, asciiDigit, 7, trailDecimalReference);
  }

  function trailHexReference(code: Code): State | undefined {
    return trailReference(code, asciiHexDigit, 6, trailHexReference);
  }

  function trailReference(
    code: Code,
    accepts: (code: Code) => boolean,
    limit: number,
    inside: State,
  ): State | undefined {
    // Keep complete references in the trail, not split at their semicolon.
    if (code === 59 && referenceSize > 0) {
      sentence = true;
      effects.consume(code);
      return trailState;
    }
    if (referenceSize < limit && accepts(code)) {
      referenceSize += 1;
      effects.consume(code);
      return inside;
    }
    return nok(code);
  }
}

/** See: <https://github.com/github/cmark-gfm/blob/ef1cfcb/extensions/autolink.c#L156>. */
function previousWww(this: TokenizeContext, code: Code): boolean {
  return (
    code === null ||
    code === 40 ||
    code === 42 ||
    code === 95 ||
    code === 91 ||
    code === 93 ||
    code === 126 ||
    isNonAsciiBoundary(code) ||
    markdownLineEndingOrSpace(code)
  );
}

/** See: <https://github.com/github/cmark-gfm/blob/ef1cfcb/extensions/autolink.c#L214>. */
function previousProtocol(this: TokenizeContext, code: Code): boolean {
  return !asciiAlpha(code);
}

/** As upstream: whether an unbalanced link label is open before this point. */
function previousUnbalanced(events: Event[]): boolean {
  let index = events.length;
  let result = false;
  while (index--) {
    const event = events[index];
    if (!event) continue;
    const token = event[1];
    if (
      (token.type === "labelLink" || token.type === "labelImage") &&
      !token._balanced
    ) {
      result = true;
      break;
    }
    // If this token was seen and marked as having no unbalanced bracket
    // before it, we can exit.
    if (token._gfmAutolinkLiteralWalkedInto) {
      result = false;
      break;
    }
  }
  if (events.length > 0 && !result) {
    // Mark the last token as walked into without finding anything.
    const last = events[events.length - 1];
    if (last) {
      last[1]._gfmAutolinkLiteralWalkedInto = true;
    }
  }
  return result;
}
