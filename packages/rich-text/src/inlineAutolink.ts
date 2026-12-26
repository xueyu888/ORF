import {
  type DelimiterChar,
  cjkOrFullwidthUrlStopPattern,
  isAsciiWordChar,
  isDelimiterChar,
  isEligibleDelimiterRun,
  isWhitespaceChar,
} from "./inlineDelimiters";
import { hrefForOrfAutolink, invalidHrefPattern } from "./inlineHref";
import {
  type OrfTokenScanWatermark,
  isEscapedOrfMarkdownToken,
  tryMatchOrfAttachmentTokenAtWithWatermark,
  tryMatchOrfMentionTokenAtWithWatermark,
} from "./tokens";

export const validAutolinkUrlPattern = /^(?:https?:\/\/[^\s<]+|www\.[^\s<]+|\/feedback\/[^\s<]+)$/i;

const trailingAutolinkPunctuation = ".,;:!?，。；：！？";

const cjkIdeographCharPattern = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

export function splitAutolinkTrailingText(value: string) {
  let openParen = 0;
  let closeParen = 0;
  let openBracket = 0;
  let closeBracket = 0;
  let openBrace = 0;
  let closeBrace = 0;

  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === "(") openParen += 1;
    else if (ch === ")") closeParen += 1;
    else if (ch === "[") openBracket += 1;
    else if (ch === "]") closeBracket += 1;
    else if (ch === "{") openBrace += 1;
    else if (ch === "}") closeBrace += 1;
  }

  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1] ?? "";
    if (trailingAutolinkPunctuation.includes(ch) || ch === ">") {
      end -= 1;
      continue;
    }
    if (ch === ")" && closeParen > openParen) {
      closeParen -= 1;
      end -= 1;
      continue;
    }
    if (ch === "]" && closeBracket > openBracket) {
      closeBracket -= 1;
      end -= 1;
      continue;
    }
    if (ch === "}" && closeBrace > openBrace) {
      closeBrace -= 1;
      end -= 1;
      continue;
    }
    break;
  }

  return {
    trailingText: value.slice(end),
    url: value.slice(0, end),
  };
}

function isAsciiUrlTokenChar(character: string | undefined) {
  if (!character) return false;
  const code = character.charCodeAt(0);
  if (code <= 32 || code >= 127) return false;
  return (
    character !== "<"
    && character !== ">"
    && character !== "\\"
    && character !== "\""
    && character !== "'"
    && character !== ")"
    && character !== "]"
    && character !== "}"
  );
}

function isValidHostnameChar(character: string | undefined) {
  if (!character) return false;
  const code = character.charCodeAt(0);
  if (code >= 128) return !cjkOrFullwidthUrlStopPattern.test(character);
  return isAsciiWordChar(character) || character === "." || character === "-" || character === ":";
}

// Single authoritative unescaped business-token check shared by `scanAutolinkAt` and boundary checks
// so escaped sequences like `"https://a/\\@[".repeat(n) + "](orf-user:u)"` fail in O(1) without speculative scans.
function matchesUnescapedBusinessTokenAt(
  input: string,
  index: number,
  tokenWatermark: OrfTokenScanWatermark,
) {
  const ch = input[index];
  if ((ch !== "@" && ch !== "!") || input[index + 1] !== "[") return false;
  if (isEscapedOrfMarkdownToken(input, index)) return false;
  return ch === "@"
    ? tryMatchOrfMentionTokenAtWithWatermark(input, index, tokenWatermark) !== null
    : tryMatchOrfAttachmentTokenAtWithWatermark(input, index, tokenWatermark) !== null;
}

function isBoundaryCharAfterAutolink(
  input: string,
  cursor: number,
  tokenWatermark: OrfTokenScanWatermark,
) {
  const after = input[cursor];
  if (after === undefined || isWhitespaceChar(after)) return true;
  if (matchesUnescapedBusinessTokenAt(input, cursor, tokenWatermark)) return true;
  const code = after.charCodeAt(0);
  if (code >= 128) return true;
  if (
    after === ")"
    || after === "]"
    || after === "}"
    || after === "("
    || after === "["
    || after === "{"
    || after === ">"
    || after === "<"
    || after === "\""
    || after === "'"
  ) {
    return true;
  }
  if (trailingAutolinkPunctuation.includes(after)) {
    const nextAfterPunct = input[cursor + 1];
    return !isAsciiWordChar(nextAfterPunct) && nextAfterPunct !== "/";
  }
  return false;
}

function isDelimiterAtAutolinkBoundary(
  input: string,
  runEnd: number,
  tokenWatermark: OrfTokenScanWatermark,
) {
  let cursor = runEnd;
  while (cursor < input.length) {
    const ch = input[cursor];
    if (!isDelimiterChar(ch)) break;
    let nextEnd = cursor + 1;
    while (nextEnd < input.length && input[nextEnd] === ch) nextEnd += 1;
    if (!isEligibleDelimiterRun(ch, nextEnd - cursor)) break;
    cursor = nextEnd;
  }
  return isBoundaryCharAfterAutolink(input, cursor, tokenWatermark);
}

export function startsAutolinkSchemeAt(input: string, index: number) {
  const ch = input[index];
  if (ch === "h" || ch === "H") {
    const lower8 = input.slice(index, index + 8).toLowerCase();
    return lower8 === "https://" || lower8.startsWith("http://");
  }
  if (ch === "w" || ch === "W") {
    return input.slice(index, index + 4).toLowerCase() === "www.";
  }
  if (ch === "/") {
    return input.startsWith("/feedback/", index);
  }
  return false;
}

function isHexDigitChar(ch: string | undefined) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 70) || (code >= 97 && code <= 102);
}

function isNonStopUrlContinuation(ch: string | undefined) {
  return (
    ch !== undefined
    && !isWhitespaceChar(ch)
    && ch !== "<"
    && ch !== ">"
    && !cjkOrFullwidthUrlStopPattern.test(ch)
    && !isDelimiterChar(ch)
  );
}

// Distinguishes glued prose after a closing delimiter (`**https://a/x**和**说明**`, `_https://a/x_和_说明_`,
// `_https://a/x_和_https://b/y_`, `**https://a/x**请查看[文档](/help)`, `**请看 https://a/x**后回复OK`)
// from URL filenames/paths/queries/balanced parens (`_https://a/report_终版(1).pdf_`, `_https://a/report_终版?版本=一_`,
// `_https://a/report_终版#第1节_`, `**https://a/报告**初稿**终版.pdf**`, `https://b/a*(1).pdf`).
// Returns `safeUntil` when URL syntax is found so `scanAutolinkAt` skips the scanned range in strict O(n).
function checkMidUrlDelimiterBoundary(
  input: string,
  groupEnd: number,
  firstRunChar: DelimiterChar,
  firstRunLength: number,
  tokenWatermark: OrfTokenScanWatermark,
): { isBoundary: boolean; safeUntil: number } {
  const after = input[groupEnd];
  if (after === undefined || isWhitespaceChar(after) || after === "<" || after === ">") {
    return { isBoundary: false, safeUntil: groupEnd };
  }
  if (cjkOrFullwidthUrlStopPattern.test(after) || matchesUnescapedBusinessTokenAt(input, groupEnd, tokenWatermark)) {
    return { isBoundary: false, safeUntil: groupEnd };
  }
  if (cjkIdeographCharPattern.test(after) || after === "(") {
    let cursor = groupEnd;
    let parenDepth = 0;
    let hasUrlSyntax = false;
    while (cursor < input.length) {
      // Stop immediately before a new autolink scheme (`_https://a/x_和_https://b/y_`, `**https://a/x**请看https://b/y`).
      if (startsAutolinkSchemeAt(input, cursor)) break;
      const ch = input[cursor]!;
      if (
        isWhitespaceChar(ch)
        || ch === "<"
        || ch === ">"
        || ch === "["
        || ch === "]"
        || ch === "{"
        || ch === "}"
        || ch === "\""
        || ch === "'"
        || cjkOrFullwidthUrlStopPattern.test(ch)
        || matchesUnescapedBusinessTokenAt(input, cursor, tokenWatermark)
      ) {
        break;
      }
      if (ch === "(") {
        parenDepth += 1;
        cursor += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth > 0) {
          parenDepth -= 1;
          cursor += 1;
          continue;
        }
        break;
      }
      if (isDelimiterChar(ch)) {
        // Only single `_` (standard filename separator, e.g. `_https://a/report_初稿_终版.pdf_`,
        // `_请看 https://a/x_甲_乙_丙.pdf 详情_`) may be crossed before URL syntax is found; never cross
        // `**` / `*` / `__` / `~~` into subsequent emphasis spans (`**https://a/x**和**v1.2 更新**`,
        // `**https://a/x**和**报告.pdf 下载**`, `**https://a/x**和**目录/文件**`).
        if (hasUrlSyntax || ch !== "_" || firstRunChar !== "_" || firstRunLength !== 1) break;
        let runEnd = cursor + 1;
        while (runEnd < input.length && input[runEnd] === ch) runEnd += 1;
        if (runEnd - cursor !== 1) break;
        const nextChar = input[runEnd];
        if (
          nextChar === undefined
          || nextChar === "."
          || isWhitespaceChar(nextChar)
          || nextChar === "<"
          || nextChar === ">"
          || cjkOrFullwidthUrlStopPattern.test(nextChar)
          || startsAutolinkSchemeAt(input, runEnd)
          || matchesUnescapedBusinessTokenAt(input, runEnd, tokenWatermark)
        ) {
          break;
        }
        cursor = runEnd;
        continue;
      }
      const next = input[cursor + 1];
      // Require URL syntax outside parenthesized prose so `**https://a.test/x**(版本2.0)` stays outside the URL
      // while `_https://a.test/report_终版(1).pdf_` and `https://b.test/a*(1).pdf` recognize `.pdf` after `)`.
      if (
        parenDepth === 0
        && (
          (ch === "." && isAsciiWordChar(next))
          || (ch === "/" && isNonStopUrlContinuation(next))
          || ((ch === "?" || ch === "#" || ch === "=") && isNonStopUrlContinuation(next))
          || (ch === "%" && isHexDigitChar(next) && isHexDigitChar(input[cursor + 2]))
        )
      ) {
        hasUrlSyntax = true;
      }
      cursor += 1;
    }
    return hasUrlSyntax
      ? { isBoundary: false, safeUntil: cursor }
      : { isBoundary: true, safeUntil: cursor };
  }
  if (
    after === "["
    || after === "{"
    || after === ")"
    || after === "]"
    || after === "}"
    || after === "\""
    || after === "'"
  ) {
    return { isBoundary: true, safeUntil: -1 };
  }
  if (trailingAutolinkPunctuation.includes(after)) {
    const nextAfterPunct = input[groupEnd + 1];
    return !isAsciiWordChar(nextAfterPunct) && nextAfterPunct !== "/"
      ? { isBoundary: true, safeUntil: -1 }
      : { isBoundary: false, safeUntil: groupEnd };
  }
  return { isBoundary: false, safeUntil: groupEnd };
}

type AutolinkTrailingDelimiterRun = {
  char: DelimiterChar;
  length: number;
};

type ScannedAutolink = {
  cjkTail: string;
  delimRuns: AutolinkTrailingDelimiterRun[];
  midUrlBreakStart?: number;
  prefix: string;
  rawAdvanceLength: number;
  url: string;
};

// Extracts at most one contiguous trailing stack of eligible emphasis closers at the end of a URL
// (or directly before a pure CJK ideograph prose tail like `**https://example.com/**内容`).
function splitAutolinkTrailingDelimiters(url: string): {
  cjkTail: string;
  delimRuns: AutolinkTrailingDelimiterRun[];
  prefix: string;
} {
  let delimEnd = url.length;
  let cjkTail = "";
  if (delimEnd > 0 && !isDelimiterChar(url[delimEnd - 1])) {
    let cjkStart = delimEnd;
    while (cjkStart > 0 && cjkIdeographCharPattern.test(url[cjkStart - 1]!)) {
      cjkStart -= 1;
    }
    if (cjkStart < delimEnd && cjkStart > 0 && isDelimiterChar(url[cjkStart - 1])) {
      cjkTail = url.slice(cjkStart);
      delimEnd = cjkStart;
    } else {
      return { cjkTail: "", delimRuns: [], prefix: url };
    }
  }

  const delimRuns: AutolinkTrailingDelimiterRun[] = [];
  let cursor = delimEnd;
  while (cursor > 0) {
    const ch = url[cursor - 1];
    if (!isDelimiterChar(ch)) break;
    let runStart = cursor - 1;
    while (runStart > 0 && url[runStart - 1] === ch) runStart -= 1;
    const runLen = cursor - runStart;
    if (!isEligibleDelimiterRun(ch, runLen)) break;
    delimRuns.push({ char: ch, length: runLen });
    cursor = runStart;
  }
  if (delimRuns.length === 0) return { cjkTail: "", delimRuns: [], prefix: url };

  const prefix = url.slice(0, cursor);
  const { url: prefixUrl } = splitAutolinkTrailingText(prefix);
  if (!prefixUrl || !validAutolinkUrlPattern.test(prefixUrl) || !hrefForOrfAutolink(prefixUrl)) {
    return { cjkTail: "", delimRuns: [], prefix: url };
  }
  delimRuns.reverse();
  return { cjkTail, delimRuns, prefix };
}

// Single-pass O(n) purely lexical autolink scanner (ZERO premature prefix delimiter resolution):
// - End-of-URL stacked delimiters AND mid-URL boundary candidate delimiter runs are both emitted as
//   reversible `isUrlTrailingCloser` tokens so `LineDelimiterResolver` makes 100% of pairing decisions.
export function scanAutolinkAt(
  input: string,
  start: number,
  hasLineOpenerByChar: Readonly<Record<DelimiterChar, boolean>>,
  tokenWatermark: OrfTokenScanWatermark,
  rejectedUrlCharKeys: ReadonlyMap<number, ReadonlySet<string>> | null,
): ScannedAutolink | null {
  const isFeedbackPath = input[start] === "/";
  let pathStart = start;
  let scanPath = true;
  let hasPath = isFeedbackPath;

  if (isFeedbackPath) {
    if (!input.startsWith("/feedback/", start) || !isAsciiUrlTokenChar(input[start + "/feedback/".length])) {
      return null;
    }
    pathStart = start + "/feedback/".length;
  } else {
    let hostStart = start;
    let schemePrefix = "";
    if (input[start] === "h" || input[start] === "H") {
      if (input.slice(start, start + 8).toLowerCase() === "https://") {
        hostStart = start + 8;
        schemePrefix = input.slice(start, hostStart);
      } else if (input.slice(start, start + 7).toLowerCase() === "http://") {
        hostStart = start + 7;
        schemePrefix = input.slice(start, hostStart);
      } else {
        return null;
      }
    } else if (input.slice(start, start + 4).toLowerCase() === "www.") {
      hostStart = start;
      schemePrefix = "";
    } else {
      return null;
    }

    let cursor = hostStart;
    let stoppedAtBusinessToken = false;
    if (input[cursor] === "[") {
      // IPv6 literal host `[...]` (max 45 chars + optional `:port`)
      cursor += 1;
      while (cursor < input.length && cursor - hostStart <= 46 && input[cursor] !== "]") {
        const ch = input[cursor] ?? "";
        if (isWhitespaceChar(ch) || ch === "<" || ch === ">" || ch === "/" || ch === "[") return null;
        cursor += 1;
      }
      if (input[cursor] !== "]") return null;
      cursor += 1;
      if (input[cursor] === ":") {
        cursor += 1;
        const portStart = cursor;
        let digits = 0;
        while (cursor < input.length && input[cursor]! >= "0" && input[cursor]! <= "9" && digits < 6) {
          cursor += 1;
          digits += 1;
        }
        if (digits === 0 || Number(input.slice(portStart, cursor)) > 65535) return null;
      }
    } else {
      while (cursor < input.length && cursor - hostStart <= 260) {
        const ch = input[cursor] ?? "";
        if (
          ch === "/"
          || ch === "?"
          || ch === "#"
          || isWhitespaceChar(ch)
          || ch === "<"
          || ch === ">"
          || ch === ")"
          || ch === "]"
          || ch === "}"
          || ch === "\""
          || ch === "'"
          || ch === "*"
          || ch === "~"
        ) {
          break;
        }
        if (matchesUnescapedBusinessTokenAt(input, cursor, tokenWatermark)) {
          stoppedAtBusinessToken = true;
          break;
        }
        if (ch === "_") {
          // Allow internal underscore hostnames (`https://my_service.local/api`) while stopping
          // before a closing `_` delimiter at a boundary (`_https://example.com_`).
          if (isAsciiWordChar(input[cursor + 1])) {
            cursor += 1;
            continue;
          }
          break;
        }
        if (!isValidHostnameChar(ch)) {
          if (trailingAutolinkPunctuation.includes(ch) || cjkOrFullwidthUrlStopPattern.test(ch)) break;
          return null;
        }
        cursor += 1;
      }
      if (cursor - hostStart > 260) return null;
    }

    if (cursor <= hostStart) return null;
    const authorityRaw = `${schemePrefix}${input.slice(hostStart, cursor)}`;
    const afterAuthority = input[cursor];

    if (afterAuthority === "/" || afterAuthority === "?" || afterAuthority === "#") {
      // Validate UNTRIMMED authority before scanning the path so malformed authorities like
      // `https://a:./`, `https://a:80./`, `www.a:./` fail immediately in O(1).
      if (!hrefForOrfAutolink(authorityRaw)) return null;
      pathStart = cursor;
      hasPath = true;
    } else {
      const { url: authorityUrl } = splitAutolinkTrailingText(authorityRaw);
      if (!authorityUrl || !hrefForOrfAutolink(authorityUrl)) return null;

      const businessTokenAtAuthorityEnd =
        stoppedAtBusinessToken || matchesUnescapedBusinessTokenAt(input, cursor, tokenWatermark);

      const isValidAuthorityEnd =
        businessTokenAtAuthorityEnd
        || afterAuthority === undefined
        || isWhitespaceChar(afterAuthority)
        || afterAuthority === "<"
        || afterAuthority === ">"
        || afterAuthority === "\""
        || afterAuthority === "'"
        || afterAuthority.charCodeAt(0) >= 128
        || trailingAutolinkPunctuation.includes(afterAuthority)
        || (
          (afterAuthority === ")" || afterAuthority === "]" || afterAuthority === "}")
          && !isAsciiWordChar(input[cursor + 1])
          && input[cursor + 1] !== "/"
        )
        || (
          isDelimiterChar(afterAuthority)
          && (() => {
            let runEnd = cursor + 1;
            while (runEnd < input.length && input[runEnd] === afterAuthority) runEnd += 1;
            return isDelimiterAtAutolinkBoundary(input, runEnd, tokenWatermark);
          })()
        );
      if (!isValidAuthorityEnd) return null;
      pathStart = cursor;
      scanPath = false;
    }
  }

  let end = pathStart;
  let midUrlBreakStart: number | undefined;
  let midUrlBreakRuns: AutolinkTrailingDelimiterRun[] | null = null;
  let midUrlBreakEnd = -1;
  let midUrlSafeUntil = -1;
  const rejectedKeysForUrl = rejectedUrlCharKeys?.get(start);
  while (scanPath && end < input.length) {
    const ch = input[end] ?? "";
    if (
      invalidHrefPattern.test(ch)
      || cjkOrFullwidthUrlStopPattern.test(ch)
      || (isFeedbackPath && ch === "\\")
    ) {
      break;
    }
    if (matchesUnescapedBusinessTokenAt(input, end, tokenWatermark)) {
      break;
    }
    if (isDelimiterChar(ch)) {
      const groupStart = end;
      let groupEnd = end;
      const runsInGroup: AutolinkTrailingDelimiterRun[] = [];
      let hasEligibleOpener = false;
      while (groupEnd < input.length) {
        const gCh = input[groupEnd];
        if (!isDelimiterChar(gCh)) break;
        let nextEnd = groupEnd + 1;
        while (nextEnd < input.length && input[nextEnd] === gCh) nextEnd += 1;
        const runLen = nextEnd - groupEnd;
        if (!isEligibleDelimiterRun(gCh, runLen)) {
          if (groupEnd === groupStart) groupEnd = nextEnd;
          break;
        }
        runsInGroup.push({ char: gCh, length: runLen });
        if (hasLineOpenerByChar[gCh] && !rejectedKeysForUrl?.has(`${gCh}:${runLen}`)) {
          hasEligibleOpener = true;
        }
        groupEnd = nextEnd;
      }

      if (
        groupStart > start
        && groupStart >= midUrlSafeUntil
        && hasEligibleOpener
        && runsInGroup.length > 0
      ) {
        const boundary = checkMidUrlDelimiterBoundary(
          input,
          groupEnd,
          runsInGroup[0]!.char,
          runsInGroup[0]!.length,
          tokenWatermark,
        );
        if (boundary.isBoundary) {
          const candidatePrefix = input.slice(start, groupStart);
          const { url: candidateUrl } = splitAutolinkTrailingText(candidatePrefix);
          if (candidateUrl && validAutolinkUrlPattern.test(candidateUrl) && hrefForOrfAutolink(candidateUrl)) {
            end = groupStart;
            midUrlBreakStart = groupStart;
            midUrlBreakRuns = runsInGroup;
            midUrlBreakEnd = groupEnd;
            break;
          }
        }
        if (boundary.safeUntil > midUrlSafeUntil) {
          midUrlSafeUntil = boundary.safeUntil;
        }
      }

      end = groupEnd;
      continue;
    }
    end += 1;
  }

  const rawSlice = input.slice(start, end);
  const { url } = splitAutolinkTrailingText(rawSlice);
  if (!url || !validAutolinkUrlPattern.test(url) || !hrefForOrfAutolink(url)) return null;
  if (midUrlBreakStart !== undefined && midUrlBreakRuns) {
    return {
      cjkTail: "",
      delimRuns: midUrlBreakRuns,
      midUrlBreakStart,
      prefix: rawSlice,
      rawAdvanceLength: midUrlBreakEnd - start,
      url,
    };
  }
  if (!hasPath) {
    return { cjkTail: "", delimRuns: [], prefix: url, rawAdvanceLength: url.length, url };
  }
  const { cjkTail, delimRuns, prefix } = splitAutolinkTrailingDelimiters(url);
  return { cjkTail, delimRuns, prefix, rawAdvanceLength: url.length, url };
}

export function findRawAutolinkContinuationEnd(
  input: string,
  fromIndex: number,
  lineEnd: number,
  isFeedbackPath: boolean,
  tokenWatermark: OrfTokenScanWatermark,
) {
  let cursor = fromIndex;
  while (cursor < lineEnd) {
    const ch = input[cursor] ?? "";
    if (
      invalidHrefPattern.test(ch)
      || cjkOrFullwidthUrlStopPattern.test(ch)
      || (isFeedbackPath && ch === "\\")
      || matchesUnescapedBusinessTokenAt(input, cursor, tokenWatermark)
    ) {
      break;
    }
    cursor += 1;
  }
  return cursor;
}
