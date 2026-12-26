export type DelimiterChar = "*" | "_" | "~";
export type EmphasisKind = "bold" | "italic" | "strike";

export type WrapRecord = {
  char: DelimiterChar;
  kind: EmphasisKind;
  useDelims: 1 | 2;
};

type DelimiterGlobRole = "none" | "prefix" | "trailingPath";

type DelimiterClassification = {
  canClose: boolean;
  canOpen: boolean;
  globRole: DelimiterGlobRole;
  isSlashPrefix: boolean;
  requiresDoubleMatch: boolean;
};

export type DelimiterEntry = DelimiterClassification & {
  char: DelimiterChar;
  isMidUrlBreak: boolean;
  isSpacedDoubleStarPrefix: boolean;
  isUrlTrailingCloser: boolean;
  length: number;
  meaningfulCountAtToken: number;
  meaningfulCountBefore: number;
  nonPathBreakCountAtToken: number;
  nonWhitespaceRunCountAtToken: number;
  originalLength: number;
  sourceEnd: number;
  sourceStart: number;
  spanId: number;
  tokenIndex: number;
  whitespaceCountAtToken: number;
};

// Note: `/` is NOT in openingOrSeparatorPunctPattern so closing delimiters after `/`
// (such as `**https://example.com/**内容` or `**目录/**内容`) remain valid closers.
const openingOrSeparatorPunctPattern = /[,;:!?，。；：！？、(\[{（【《「“‘]/;
const globPrefixSeparatorPattern = /[\/,，、;；:：(\[（【'"“‘]/;
const closingOrSeparatorPunctPattern = /[.,;:!?，。；：！？、)）\]】》」”’]/;
const globSuffixBoundaryPattern = /[\/,，、;；:：)）\]】.。!！?？'"”’]/;

// CJK / fullwidth sentence punctuation and brackets that terminate bare URLs in Chinese prose,
// while preserving valid IDNs (`https://例え.jp`) and Chinese URL path segments (`https://example.test/中文路径`).
export const cjkOrFullwidthUrlStopPattern = /[，。、；：！？（）【】《》「」『』“”‘’—…·～\u3000-\u303f\uff00-\uffef]/;

export function isAsciiWordChar(character: string | undefined) {
  if (!character) return false;
  const code = character.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

export function isWhitespaceChar(character: string | undefined) {
  return character === undefined || /\s/.test(character);
}

export function isDelimiterChar(character: string | undefined): character is DelimiterChar {
  return character === "*" || character === "_" || character === "~";
}

export function isEligibleDelimiterRun(char: DelimiterChar, length: number) {
  if (char === "*") return length >= 1 && length <= 3;
  if (char === "_") return length >= 1 && length <= 2;
  return length === 2;
}

function isGlobSuffixBoundary(character: string | undefined) {
  return character === undefined || isWhitespaceChar(character) || globSuffixBoundaryPattern.test(character);
}

function isTrailingPathGlobSuffix(character: string | undefined) {
  if (isGlobSuffixBoundary(character)) return true;
  // Unspaced Chinese/non-ASCII text right after a trailing path glob (`目录/*和图片/*`, `数据/**和源文件/**`)
  // terminates the path segment so the trailing wildcard cannot open emphasis.
  return character !== undefined && character.charCodeAt(0) >= 128;
}

function isOnlyHorizontalWhitespaceToLineEnd(input: string, fromIndex: number) {
  for (let index = fromIndex; index < input.length; index += 1) {
    const ch = input[index] ?? "";
    if (ch === "\n") return true;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function isWildcardAfterSlash(input: string, slashIndex: number) {
  const afterSlash = input[slashIndex + 1];
  if (afterSlash !== "*") return false;
  let starEnd = slashIndex + 1;
  while (starEnd < input.length && input[starEnd] === "*") starEnd += 1;
  if (starEnd - (slashIndex + 1) > 2) return false;
  const afterStars = input[starEnd];
  return afterStars === "." || afterStars === "/" || isGlobSuffixBoundary(afterStars);
}

// Unambiguous path wildcards (`**/*.ts`, `**/*`, `src/**/a`, `src/*/a`) are always pure literal text
// and never participate as emphasis delimiters.
function isUnambiguousLiteralPathGlob(input: string, runStart: number, runEnd: number) {
  if (runEnd - runStart > 2) return false;
  const before = runStart > 0 ? input[runStart - 1] : undefined;
  const after = runEnd < input.length ? input[runEnd] : undefined;
  if (after !== "/") return false;
  return before === "/" || isWildcardAfterSlash(input, runEnd);
}

function isGlobFilenameChar(character: string | undefined) {
  if (!character) return false;
  if (isAsciiWordChar(character)) return true;
  return character.charCodeAt(0) >= 128 && !cjkOrFullwidthUrlStopPattern.test(character);
}

function isGlobStartAsterisk(input: string, runStart: number, runEnd: number): { isGlobStart: boolean; isSlashPrefix: boolean } {
  if (runEnd - runStart > 2) return { isGlobStart: false, isSlashPrefix: false };
  const after = runEnd < input.length ? input[runEnd] : undefined;
  const after2 = runEnd + 1 < input.length ? input[runEnd + 1] : undefined;

  // Extension wildcard prefix: `*.ts`, `*.中文`, `*.{ts,tsx}`, `**.ts`, `包含**.ts和**.tsx文件`, `**.NET`, `**文件**.txt`.
  if (after === "." && (isGlobFilenameChar(after2) || after2 === "{" || after2 === "*")) {
    return { isGlobStart: true, isSlashPrefix: false };
  }

  // Directory wildcard prefix: `**/index.ts`, `**/合同.pdf`, `*/foo`, `*/合同.pdf`, `**/ 和 **/`, `**/api/users 配置**`, `**/api/users/**`.
  if (
    after === "/"
    && !input.startsWith("/feedback/", runEnd)
    && (
      isGlobSuffixBoundary(after2)
      || isGlobFilenameChar(after2)
      || after2 === "."
      || after2 === "_"
      || after2 === "-"
    )
  ) {
    return { isGlobStart: true, isSlashPrefix: true };
  }

  return { isGlobStart: false, isSlashPrefix: false };
}

// Single authoritative delimiter-qualification function classifying emphasis/glob runs for the inline loop.
export function classifyDelimiterRun(
  input: string,
  runStart: number,
  runEnd: number,
  char: DelimiterChar,
  prevWasAutolink: boolean,
): DelimiterClassification {
  const runLength = runEnd - runStart;
  if (char === "*" && !prevWasAutolink && isUnambiguousLiteralPathGlob(input, runStart, runEnd)) {
    return {
      canClose: false,
      canOpen: false,
      globRole: "none",
      isSlashPrefix: false,
      requiresDoubleMatch: false,
    };
  }

  const before = runStart > 0 ? input[runStart - 1] : undefined;
  const after = runEnd < input.length ? input[runEnd] : undefined;
  const before2 = runStart > 1 ? input[runStart - 2] : undefined;
  const after2 = runEnd + 1 < input.length ? input[runEnd + 1] : undefined;

  const { isGlobStart, isSlashPrefix } = char === "*"
    ? isGlobStartAsterisk(input, runStart, runEnd)
    : { isGlobStart: false, isSlashPrefix: false };
  const isTrailingPathGlob =
    char === "*"
    && runLength <= 2
    && !prevWasAutolink
    && before === "/"
    && before2 !== undefined
    && !isWhitespaceChar(before2)
    && before2 !== "*"
    && isTrailingPathGlobSuffix(after);
  const globRole: DelimiterGlobRole = isTrailingPathGlob ? "trailingPath" : isGlobStart ? "prefix" : "none";

  const beforeIsOpenOrSepPunct = before !== undefined && openingOrSeparatorPunctPattern.test(before);
  // A dot immediately followed by an ASCII word char (e.g. `.NET` in `使用**.NET**开发`) is a prefix dot,
  // not sentence-ending punctuation.
  const afterIsDotIdentifier = after === "." && isAsciiWordChar(after2);
  const afterIsCloseOrSepPunct = after !== undefined && closingOrSeparatorPunctPattern.test(after) && !afterIsDotIdentifier;
  const beforeIsWordLike =
    before !== undefined
    && !isWhitespaceChar(before)
    && !beforeIsOpenOrSepPunct
    && !closingOrSeparatorPunctPattern.test(before)
    && before !== "/";
  const afterIsWordLike =
    after !== undefined
    && !isWhitespaceChar(after)
    && !afterIsCloseOrSepPunct
    && !openingOrSeparatorPunctPattern.test(after)
    && after !== "/";

  const canOpen =
    !prevWasAutolink
    && globRole !== "trailingPath"
    && !isAsciiWordChar(before)
    && !isWhitespaceChar(after)
    && !(beforeIsWordLike && afterIsCloseOrSepPunct && globRole !== "prefix");

  const standardCanClose =
    !isAsciiWordChar(after)
    && !isWhitespaceChar(before)
    && !(beforeIsOpenOrSepPunct && afterIsWordLike);

  const trailingSpaceDoubleStarClose =
    !standardCanClose
    && char === "*"
    && runLength === 2
    && !isAsciiWordChar(after)
    && isOnlyHorizontalWhitespaceToLineEnd(input, runEnd);

  const globStartBlockedClose = isGlobStart && before !== undefined && globPrefixSeparatorPattern.test(before);
  const canClose = !globStartBlockedClose && (standardCanClose || trailingSpaceDoubleStarClose);

  return {
    canClose,
    canOpen,
    globRole,
    isSlashPrefix,
    requiresDoubleMatch: trailingSpaceDoubleStarClose,
  };
}

// Single authoritative URL-trailing-closer eligibility rule for `**` prefix openers:
// spaced dot-prefixes (`**.NET 文档 https://...**`) are always eligible, while slash prefixes
// (`**/api/users 配置 https://...**`) require at least one distinct intervening non-whitespace prose segment
// between the slash path and the URL (invariant to consecutive spaces and host-only vs path URLs).
function isEligibleUrlPrefixOpener(
  opener: Pick<DelimiterEntry, "isSlashPrefix" | "isSpacedDoubleStarPrefix" | "length" | "nonWhitespaceRunCountAtToken">,
  closerNonWhitespaceRunCount: number | undefined,
) {
  return (
    opener.isSpacedDoubleStarPrefix
    || (
      opener.isSlashPrefix
      && opener.length === 2
      && closerNonWhitespaceRunCount !== undefined
      && closerNonWhitespaceRunCount - opener.nonWhitespaceRunCountAtToken >= 2
    )
  );
}

type OpenerGlobBucket = "none" | "otherGlob" | "slash" | "spacedDot";

type OpenerBucket = {
  canClose: boolean;
  char: DelimiterChar;
  entries: DelimiterEntry[];
  globBucket: OpenerGlobBucket;
  isGlob: boolean;
  length: 1 | 2 | 3;
  origMod3: 0 | 1 | 2;
  prevDifferentNonWsIdx: number[];
};

type MatchOptions = {
  allowGlobOpeners?: boolean;
  allowSamePathSlashPrefix?: boolean;
  allowSpacedDoubleStarPrefixOnly?: boolean;
  exactLength?: boolean;
  preferNearestOverGlob?: boolean;
  preferredOnly?: boolean;
};

// Fixed buckets separate non-glob, spaced dot prefix,
// slash prefix, and other glob prefixes so an ineligible glob opener at bucket top never shadows an
// earlier eligible opener, with O(1) non-whitespace run skip pointers inside slash buckets.
class OpenerBucketIndex {
  private readonly bucketsByChar: Record<DelimiterChar, OpenerBucket[]>;
  private readonly bucketLookup = new Map<string, OpenerBucket>();
  private readonly allBuckets: OpenerBucket[] = [];

  constructor() {
    this.bucketsByChar = { "*": [], _: [], "~": [] };
    this.initCharBuckets("*", [1, 2, 3]);
    this.initCharBuckets("_", [1, 2]);
    this.initCharBuckets("~", [2]);
  }

  private initCharBuckets(char: DelimiterChar, origLengths: readonly (1 | 2 | 3)[]) {
    for (const origLen of origLengths) {
      const origMod3 = (origLen % 3) as 0 | 1 | 2;
      const minLen = char === "~" ? 2 : 1;
      for (let length = minLen; length <= origLen; length += 1) {
        const globBuckets: readonly OpenerGlobBucket[] =
          char === "*" && origLen === 2 && length === 2
            ? ["none", "spacedDot", "slash", "otherGlob"]
            : char === "*" && origLen === 1 && length === 1
              ? ["none", "otherGlob"]
              : ["none"];
        for (const globBucket of globBuckets) {
          for (const canClose of [false, true]) {
            const bucket: OpenerBucket = {
              canClose,
              char,
              entries: [],
              globBucket,
              isGlob: globBucket !== "none",
              length: length as 1 | 2 | 3,
              origMod3,
              prevDifferentNonWsIdx: [],
            };
            this.bucketsByChar[char].push(bucket);
            this.allBuckets.push(bucket);
            this.bucketLookup.set(this.bucketKey(char, length, origMod3, canClose, globBucket), bucket);
          }
        }
      }
    }
  }

  private bucketKey(char: DelimiterChar, length: number, origMod3: number, canClose: boolean, globBucket: OpenerGlobBucket) {
    return `${char}:${length}:${origMod3}:${canClose ? 1 : 0}:${globBucket}`;
  }

  bucketFor(entry: DelimiterEntry) {
    let globBucket: OpenerGlobBucket = "none";
    if (entry.char === "*" && entry.originalLength <= 2 && entry.length === entry.originalLength && entry.globRole !== "none") {
      if (entry.originalLength === 2) {
        globBucket = entry.isSpacedDoubleStarPrefix ? "spacedDot" : entry.isSlashPrefix ? "slash" : "otherGlob";
      } else {
        globBucket = "otherGlob";
      }
    }
    return this.bucketLookup.get(
      this.bucketKey(entry.char, entry.length, entry.originalLength % 3, entry.canClose, globBucket),
    )!;
  }

  clear() {
    for (const bucket of this.allBuckets) {
      bucket.entries.length = 0;
      bucket.prevDifferentNonWsIdx.length = 0;
    }
  }

  push(entry: DelimiterEntry) {
    const bucket = this.bucketFor(entry);
    const prevTopIdx = bucket.entries.length - 1;
    let prevDiff = -1;
    if (prevTopIdx >= 0) {
      const prevTop = bucket.entries[prevTopIdx]!;
      prevDiff = prevTop.nonWhitespaceRunCountAtToken === entry.nonWhitespaceRunCountAtToken
        ? bucket.prevDifferentNonWsIdx[prevTopIdx]!
        : prevTopIdx;
    }
    bucket.entries.push(entry);
    bucket.prevDifferentNonWsIdx.push(prevDiff);
  }

  popTop(bucket: OpenerBucket) {
    bucket.entries.pop();
    bucket.prevDifferentNonWsIdx.pop();
  }

  popAfter(tokenIndex: number) {
    for (const bucket of this.allBuckets) {
      const entries = bucket.entries;
      while (entries.length > 0 && (entries[entries.length - 1]?.tokenIndex ?? -1) > tokenIndex) {
        entries.pop();
        bucket.prevDifferentNonWsIdx.pop();
      }
    }
  }

  hasActiveOpener(char: DelimiterChar) {
    for (const bucket of this.bucketsByChar[char]) {
      if (bucket.entries.length > 0) return true;
    }
    return false;
  }

  popSameWhitespaceTail(char: DelimiterChar, whitespaceCount: number) {
    let poppedAny = false;
    for (const bucket of this.bucketsByChar[char]) {
      const entries = bucket.entries;
      while (entries.length > 0 && entries[entries.length - 1]!.whitespaceCountAtToken === whitespaceCount) {
        entries.pop();
        bucket.prevDifferentNonWsIdx.pop();
        poppedAny = true;
      }
    }
    return poppedAny;
  }

  findBest(
    closer: Pick<DelimiterEntry, "canOpen" | "char" | "globRole" | "length" | "originalLength" | "requiresDoubleMatch"> & {
      nonPathBreakCountAtToken?: number;
      nonWhitespaceRunCountAtToken?: number;
    },
    meaningfulCount: number,
    options: MatchOptions = {},
  ): { bucket: OpenerBucket; entryIndex: number } | null {
    const closerOrigMod3 = closer.originalLength % 3;
    const preferredOnly = options.preferredOnly ?? false;
    const allowGlobOpeners = options.allowGlobOpeners ?? (closer.globRole === "none");
    const allowSamePathSlashPrefix = options.allowSamePathSlashPrefix ?? false;
    const allowSpacedDoubleStarPrefixOnly = options.allowSpacedDoubleStarPrefixOnly ?? false;
    const exactLength = options.exactLength ?? false;
    const preferNearestOverGlob = options.preferNearestOverGlob ?? false;

    let bestTier = 5;
    let bestTokenIndex = -Infinity; // Reverse simulation uses negative token indices.
    let bestResult: { bucket: OpenerBucket; entryIndex: number } | null = null;

    for (const bucket of this.bucketsByChar[closer.char]) {
      const entries = bucket.entries;
      if (entries.length === 0) continue;
      if (exactLength && bucket.length !== closer.length) continue;
      if (bucket.isGlob && bucket.length > closer.length) continue;

      if (bucket.isGlob && !allowGlobOpeners) {
        if (allowSpacedDoubleStarPrefixOnly) {
          if (bucket.globBucket !== "spacedDot" && bucket.globBucket !== "slash") continue;
        } else if (
          !(allowSamePathSlashPrefix && closer.char === "*" && closer.length === 2 && bucket.globBucket === "slash")
        ) {
          continue;
        }
      }
      if (closer.requiresDoubleMatch && bucket.length < 2) continue;

      if (
        (bucket.canClose || closer.canOpen)
        && (bucket.origMod3 + closerOrigMod3) % 3 === 0
        && (bucket.origMod3 !== 0 || closerOrigMod3 !== 0)
      ) {
        continue;
      }

      const isPreferred =
        closer.char === "~"
        || closer.length === 3
        || closer.requiresDoubleMatch
        || (closer.length === 2 ? bucket.length >= 2 : bucket.length === 1 || bucket.length === 3);
      if (preferredOnly && !isPreferred) continue;

      const tier = (isPreferred ? 0 : 2) + (bucket.isGlob && !preferNearestOverGlob ? 1 : 0);
      if (tier > bestTier) continue;

      let entryIndex = entries.length - 1;
      if (bucket.isGlob && !allowGlobOpeners && allowSpacedDoubleStarPrefixOnly && bucket.globBucket === "slash") {
        if (closer.nonWhitespaceRunCountAtToken === undefined) continue;
        const maxEligibleNonWs = closer.nonWhitespaceRunCountAtToken - 2;
        // At most 2 O(1) jumps skip entries in the same or immediately preceding non-whitespace run.
        while (entryIndex >= 0 && entries[entryIndex]!.nonWhitespaceRunCountAtToken > maxEligibleNonWs) {
          entryIndex = bucket.prevDifferentNonWsIdx[entryIndex]!;
        }
        if (entryIndex < 0) continue;
      }

      if (meaningfulCount <= entries[entryIndex]!.meaningfulCountAtToken) {
        entryIndex -= 1;
        if (entryIndex < 0 || meaningfulCount <= entries[entryIndex]!.meaningfulCountAtToken) continue;
      }

      const candidate = entries[entryIndex]!;
      if (bucket.isGlob && !allowGlobOpeners) {
        if (allowSpacedDoubleStarPrefixOnly) {
          if (!isEligibleUrlPrefixOpener(candidate, closer.nonWhitespaceRunCountAtToken)) continue;
        } else if (
          !candidate.isSlashPrefix
          || closer.nonPathBreakCountAtToken === undefined
          || candidate.nonPathBreakCountAtToken !== closer.nonPathBreakCountAtToken
        ) {
          continue;
        }
      }

      const candidateTokenIndex = candidate.tokenIndex;
      if (tier < bestTier || candidateTokenIndex > bestTokenIndex) {
        bestTier = tier;
        bestTokenIndex = candidateTokenIndex;
        bestResult = { bucket, entryIndex };
      }
    }

    return bestResult;
  }
}

// Single authoritative eligibility predicate shared by `computeUnmatchedAsOpenerTokens` and Pass 1:
// determines when a `**` prefix opener (`**.NET 项目**`, `**/api/users 配置**`, `**.NET**`) may reserve
// an unmatched dual closer in Pass 1 (while keeping `**.ts和**保留 ...**` and `**/合同.pdf和**保留 ...**` literal).
function canPrefixReserveDualCloser(
  prefix: Pick<DelimiterEntry, "isSlashPrefix" | "isSpacedDoubleStarPrefix" | "length" | "nonPathBreakCountAtToken" | "whitespaceCountAtToken">,
  closer: Pick<DelimiterEntry, "nonPathBreakCountAtToken" | "whitespaceCountAtToken">,
) {
  if (prefix.length !== 2) return false;
  if (prefix.isSpacedDoubleStarPrefix) return true;
  if (prefix.isSlashPrefix) return prefix.whitespaceCountAtToken < closer.whitespaceCountAtToken;
  return prefix.nonPathBreakCountAtToken === closer.nonPathBreakCountAtToken;
}

type UnmatchedStars = {
  forCrossGlob: Set<number>;
  forPrefix: Set<number>;
};

// Only the glob lookahead needs to know which stars share a scope. Tentatively
// match _ and ~ without mutating real entries, wrap records or span IDs. Each
// star leaves the pending stack once, at the innermost matched boundary.
function computeUnmatchedAsOpenerTokens(group: readonly DelimiterEntry[], simIndex: OpenerBucketIndex): UnmatchedStars {
  const result: UnmatchedStars = { forCrossGlob: new Set(), forPrefix: new Set() };
  const stars: DelimiterEntry[] = [];
  const scopes: DelimiterEntry[][] = [];
  simIndex.clear();
  for (const entry of group) {
    if (entry.char === "*") {
      stars.push(entry);
      continue;
    }
    const match = entry.canClose && simIndex.findBest(entry, entry.meaningfulCountBefore, { exactLength: true });
    if (!match) {
      if (entry.canOpen) simIndex.push(entry);
      continue;
    }
    const opener = match.bucket.entries[match.entryIndex]!;
    simIndex.popAfter(opener.tokenIndex);
    simIndex.popTop(match.bucket);
    const end = stars.length;
    let start = end;
    while (start > 0 && stars[start - 1]!.tokenIndex > opener.tokenIndex) start--;
    if (end - start >= 2) scopes.push(stars.slice(start));
    stars.length = start;
  }
  scopes.push(stars);
  for (const scope of scopes) {
    if (scope.length >= 2) simulateStars(scope, simIndex, result);
  }
  return result;
}

function isTightGlobCloserEntry(entry: DelimiterEntry) {
  return entry.globRole !== "none" && entry.canClose
    && (entry.globRole === "trailingPath" || (!entry.isSlashPrefix && entry.length === 2));
}

// Forward simulation reserves tight glob pairs, then reverse simulation finds
// dual closers that cannot open locally. Both see the same source-ordered stars.
function simulateStars(group: readonly DelimiterEntry[], simIndex: OpenerBucketIndex, result: UnmatchedStars) {
  const tightGlobCloserOf = new Int32Array(group.length).fill(-1);
  const topLevelPrefixOpened = new Uint8Array(group.length);
  let previousOpener: DelimiterEntry | null = null;
  simIndex.clear();
  for (let k = 0; k < group.length; k += 1) {
    const e = group[k]!;
    const prevCopy: DelimiterEntry | null = previousOpener;
    previousOpener = null;

    if (e.globRole !== "none") {
      if (isTightGlobCloserEntry(e)) {
        if (
          prevCopy
          && prevCopy.length === e.length
          && prevCopy.whitespaceCountAtToken === e.whitespaceCountAtToken
        ) {
          const match = simIndex.findBest(
            { ...e, globRole: "none" },
            e.meaningfulCountBefore,
            { allowGlobOpeners: false, exactLength: true },
          );
          if (match && match.bucket.entries[match.entryIndex] === prevCopy) {
            simIndex.popAfter(prevCopy.tokenIndex);
            simIndex.popTop(match.bucket);
            tightGlobCloserOf[k - 1] = k;
            continue;
          }
        }
      }
      if (e.globRole === "prefix" && e.canOpen && e.length === 2 && !simIndex.hasActiveOpener(e.char)) {
        const nextEntry = group[k + 1];
        let shouldPushPrefix = e.isSpacedDoubleStarPrefix;
        if (!shouldPushPrefix && nextEntry && nextEntry.globRole === "none" && nextEntry.canClose && canPrefixReserveDualCloser(e, nextEntry)) {
          const next2 = group[k + 2];
          const immediatelyTightGlob =
            next2 !== undefined
            && (next2.globRole === "trailingPath" || (isTightGlobCloserEntry(next2) && k + 3 === group.length))
            && nextEntry.canOpen
            && nextEntry.length === next2.length
            && nextEntry.whitespaceCountAtToken === next2.whitespaceCountAtToken;
          if (!immediatelyTightGlob) shouldPushPrefix = true;
        }
        if (shouldPushPrefix) {
          topLevelPrefixOpened[k] = 1;
          simIndex.push({ ...e, globRole: "none" });
        }
      }
      continue;
    }

    const copy: DelimiterEntry = { ...e };
    if (copy.canClose) {
      while (copy.length > 0) {
        const match = simIndex.findBest(copy, copy.meaningfulCountBefore, {
          allowGlobOpeners: false,
          preferredOnly: true,
        });
        if (!match) break;
        const op = match.bucket.entries[match.entryIndex]!;
        const useDelims: 1 | 2 = op.length >= 2 && copy.length >= 2 ? 2 : 1;
        simIndex.popAfter(op.tokenIndex);
        simIndex.popTop(match.bucket);
        op.length -= useDelims;
        copy.length -= useDelims;
        if (op.length > 0) simIndex.push(op);
      }
    }
    if (copy.length > 0 && copy.canOpen && !copy.isUrlTrailingCloser) {
      simIndex.push(copy);
      previousOpener = copy;
    }
  }

  simIndex.clear();
  const openedPrefixTokens = new Set<number>();

  const makeMirroredEntry = (entry: DelimiterEntry): DelimiterEntry => ({
    ...entry,
    canClose: entry.canOpen,
    canOpen: entry.canClose,
    globRole: "none",
    meaningfulCountAtToken: -entry.meaningfulCountBefore,
    meaningfulCountBefore: -entry.meaningfulCountAtToken,
    requiresDoubleMatch: false,
    tokenIndex: -entry.tokenIndex,
  });

  for (let k = group.length - 1; k >= 0; k -= 1) {
    const e = group[k]!;

    if (e.globRole !== "none") {
      // Top-level `**` prefix openers identified in the forward pass (plus dual-flanking prefixes
      // such as `~~**.NET 项目**~~`) consume their own right-side closer, while nested bare-space
      // prefix literals like `**保留 **/index.ts 文件**` do not steal the outer closer.
      if (e.globRole === "prefix" && (topLevelPrefixOpened[k] || (e.canOpen && e.canClose && e.length === 2))) {
        const copy = makeMirroredEntry(e);
        const match = simIndex.findBest(copy, copy.meaningfulCountBefore, {
          allowGlobOpeners: false,
          preferredOnly: true,
        });
        if (match) {
          const rightCloser = match.bucket.entries[match.entryIndex]!;
          const useDelims: 1 | 2 = rightCloser.length >= 2 && copy.length >= 2 ? 2 : 1;
          simIndex.popAfter(rightCloser.tokenIndex);
          simIndex.popTop(match.bucket);
          rightCloser.length -= useDelims;
          openedPrefixTokens.add(e.tokenIndex);
          if (rightCloser.length > 0) simIndex.push(rightCloser);
        }
      }
      continue;
    }

    if (e.isUrlTrailingCloser) {
      if (e.isMidUrlBreak && simIndex.popSameWhitespaceTail(e.char, e.whitespaceCountAtToken)) {
        // A mid-URL break candidate followed by an unmatched closer inside the same whitespace-free URL token
        // (`**/api/users 配置**后请看 https://a.test/报告**初稿**`) belongs to the URL if the preceding prefix closes.
        continue;
      }
      if (e.canClose) {
        simIndex.push(makeMirroredEntry(e));
      }
      continue;
    }

    const tightCloserIdx = tightGlobCloserOf[k]!;
    if (tightCloserIdx >= 0 && !openedPrefixTokens.has(group[tightCloserIdx]!.tokenIndex)) {
      // Consumed cleanly as the opener of its immediately following tight zero-space glob closer.
      continue;
    }

    const copy = makeMirroredEntry(e);
    const originalLen = copy.length;
    let matchedRealCloser = false;
    if (e.canOpen) {
      while (copy.length > 0) {
        const match = simIndex.findBest(copy, copy.meaningfulCountBefore, {
          allowGlobOpeners: false,
          preferredOnly: true,
        });
        if (!match) break;
        const rightCloser = match.bucket.entries[match.entryIndex]!;
        const useDelims: 1 | 2 = rightCloser.length >= 2 && copy.length >= 2 ? 2 : 1;
        simIndex.popAfter(rightCloser.tokenIndex);
        simIndex.popTop(match.bucket);
        rightCloser.length -= useDelims;
        copy.length -= useDelims;
        if (!rightCloser.isUrlTrailingCloser) matchedRealCloser = true;
        if (rightCloser.length > 0) simIndex.push(rightCloser);
      }
    }

    if (e.canOpen && e.canClose) {
      if (copy.length === originalLen) {
        result.forPrefix.add(e.tokenIndex);
        result.forCrossGlob.add(e.tokenIndex);
      } else if (!matchedRealCloser) {
        result.forCrossGlob.add(e.tokenIndex);
      }
    }

    if (copy.length > 0 && e.canClose) {
      simIndex.push(copy);
    }
  }

  simIndex.clear();
}

// Phase 2: Single-owner span-scoped line delimiter resolver (shared across the entire inline pipeline).
// Every matched pair `(opener, closer)` moves remaining entries strictly inside `(opener, closer)` into a fresh
// nested `spanId` in O(1) amortized time via `liveBetweenStack`, preventing crossing pairs while allowing valid nesting.
export class LineDelimiterResolver {
  private readonly index = new OpenerBucketIndex();
  private simulation?: OpenerBucketIndex;

  resolve(
    lineDelims: readonly DelimiterEntry[],
    openWraps: Map<number, WrapRecord[]>,
    closeCounts: Map<number, number>,
    closerMatchedOpeners?: Map<number, number[]>,
  ) {
    const index = this.index;
    let nextSpanId = 1;

    const pairCloser = (
      closer: DelimiterEntry,
      liveBetweenStack: DelimiterEntry[],
      options: MatchOptions & {
        requireOpenerCheck?: (opener: DelimiterEntry, closerEntry: DelimiterEntry) => boolean;
      },
    ) => {
      while (closer.length > 0) {
        const match = index.findBest(closer, closer.meaningfulCountBefore, options);
        if (!match) break;

        const opener = match.bucket.entries[match.entryIndex]!;
        if (options.requireOpenerCheck && !options.requireOpenerCheck(opener, closer)) {
          break;
        }

        const useDelims: 1 | 2 = closer.char === "~"
          ? 2
          : opener.length >= 2 && closer.length >= 2
            ? 2
            : 1;
        const kind: EmphasisKind = closer.char === "~"
          ? "strike"
          : useDelims === 2
            ? "bold"
            : "italic";

        index.popAfter(opener.tokenIndex);
        index.popTop(match.bucket);

        const innerSpanId = nextSpanId;
        nextSpanId += 1;
        while (
          liveBetweenStack.length > 0
          && liveBetweenStack[liveBetweenStack.length - 1]!.tokenIndex > opener.tokenIndex
        ) {
          const inner = liveBetweenStack.pop()!;
          if (inner.tokenIndex < closer.tokenIndex) {
            inner.spanId = innerSpanId;
          }
        }

        opener.length -= useDelims;
        closer.length -= useDelims;

        if (opener.length > 0) {
          index.push(opener);
        }

        const wrap: WrapRecord = { char: closer.char, kind, useDelims };
        const openerList = openWraps.get(opener.tokenIndex);
        if (openerList) openerList.push(wrap);
        else openWraps.set(opener.tokenIndex, [wrap]);

        closeCounts.set(closer.tokenIndex, (closeCounts.get(closer.tokenIndex) ?? 0) + 1);
        if (closerMatchedOpeners) {
          const matchedList = closerMatchedOpeners.get(closer.tokenIndex);
          if (matchedList) matchedList.push(opener.tokenIndex);
          else closerMatchedOpeners.set(closer.tokenIndex, [opener.tokenIndex]);
        }
      }
    };

    let hasGlob = false;
    let hasUrlCloser = false;
    for (const entry of lineDelims) {
      if (entry.globRole !== "none") hasGlob = true;
      if (entry.isUrlTrailingCloser) hasUrlCloser = true;
    }

    // Fast path for lines without any glob or URL-trailing delimiters: single Pass 1 sweep.
    if (!hasGlob && !hasUrlCloser) {
      index.clear();
      const liveBetween: DelimiterEntry[] = [];
      for (const entry of lineDelims) {
        if (entry.length <= 0) continue;
        if (entry.canClose) {
          pairCloser(entry, liveBetween, { allowGlobOpeners: false });
        }
        if (entry.length > 0) {
          liveBetween.push(entry);
          if (entry.canOpen) index.push(entry);
        }
      }
      index.clear();
      return;
    }

    const forEachAliveSpanGroup = (fn: (group: DelimiterEntry[]) => void) => {
      const groups = new Map<number, DelimiterEntry[]>();
      for (const entry of lineDelims) {
        if (entry.length <= 0) continue;
        let group = groups.get(entry.spanId);
        if (!group) {
          group = [];
          groups.set(entry.spanId, group);
        }
        group.push(entry);
      }
      for (const group of groups.values()) {
        if (group.length >= 2) fn(group);
      }
    };

    const runSpanPass = (
      shouldPushOpener: (entry: DelimiterEntry) => boolean,
      shouldClose: (entry: DelimiterEntry) => boolean,
      matchOptions: MatchOptions,
    ) => {
      forEachAliveSpanGroup((group) => {
        index.clear();
        const liveBetween: DelimiterEntry[] = [];
        for (const entry of group) {
          if (entry.length <= 0) continue;
          if (shouldClose(entry)) {
            pairCloser(entry, liveBetween, matchOptions);
          }
          if (entry.length > 0) {
            liveBetween.push(entry);
            if (shouldPushOpener(entry)) index.push(entry);
          }
        }
      });
    };

    const reservedPrefixCloserTokens = new Set<number>();

    // Pass 1: Local clean non-glob pairs, source-ordered URL trailing closers, and tight zero-space glob-closed spans
    // (`**目录/**`, `*目录/*`, `**文件**.PDF`, `**文件**.tar.gz`).
    {
      const unmatched = hasGlob
        ? computeUnmatchedAsOpenerTokens(lineDelims, this.simulation ??= new OpenerBucketIndex())
        : null;
      index.clear();
      const liveBetween: DelimiterEntry[] = [];
      let lastGlobCloser: DelimiterEntry | undefined;
      let lastStar: DelimiterEntry | undefined;
      const activePrefixByLen: (DelimiterEntry | undefined)[] = [];

      const getAlivePrefix = (len: number) => {
        const prefix = activePrefixByLen[len];
        return prefix?.spanId === 0 ? prefix : undefined;
      };

      const getMatchingPrefix = (entry: DelimiterEntry) => {
        if (entry.char !== "*") return null;
        if (entry.length !== 3) return getAlivePrefix(entry.length);
        const single = getAlivePrefix(1);
        const double = getAlivePrefix(2);
        if (single && double) return single.tokenIndex > double.tokenIndex ? single : double;
        return single ?? double;
      };

      for (const entry of lineDelims) {
        const previousStar = lastStar;
        if (entry.char === "*") lastStar = entry;
        if (entry.globRole !== "none") {
          // Tight zero-space glob-closed span (`**目录/**`, `*目录/*`, `**文件**.PDF`, `**文件**.tar.gz`):
          // closes immediately iff its non-glob opener is the immediately preceding delimiter of the same char with zero spaces.
          if (previousStar && isTightGlobCloserEntry(entry)) {
            pairCloser(entry, liveBetween, {
              allowGlobOpeners: false,
              exactLength: true,
              requireOpenerCheck: (opener, closerEntry) => (
                opener === previousStar
                && opener.whitespaceCountAtToken === closerEntry.whitespaceCountAtToken
              ),
            });
          }
          if (entry.length > 0) {
            liveBetween.push(entry);
            if (entry.canClose) lastGlobCloser = entry;
            if (entry.globRole === "prefix" && entry.canOpen && (entry.length === 1 || entry.length === 2)) {
              activePrefixByLen[entry.length] = entry;
            }
          }
          continue;
        }

        const matchingPrefix = getMatchingPrefix(entry);
        const lastPrefixToken = matchingPrefix?.tokenIndex ?? -1;
        if (entry.isUrlTrailingCloser) {
          if (entry.canClose) {
            pairCloser(entry, liveBetween, {
              allowGlobOpeners: false,
              preferredOnly: true,
              requireOpenerCheck: (opener) => (
                !matchingPrefix?.isSpacedDoubleStarPrefix || opener.tokenIndex > lastPrefixToken
              ),
            });
          }
          if (entry.length > 0) {
            liveBetween.push(entry);
            // An unmatched URL closer after an eligible double-star prefix (`**.NET 文档 https://a/x**，请**回复**`,
            // `**/api/users 配置 https://a/x**，请**回复**`) will settle that prefix in Pass 4B.
            if (
              matchingPrefix
              && entry.length >= 2
              && isEligibleUrlPrefixOpener(matchingPrefix, entry.nonWhitespaceRunCountAtToken)
            ) {
              activePrefixByLen[2] = undefined;
            }
          }
          continue;
        }

        const lastGlobCloserToken = entry.char === "*" && lastGlobCloser?.spanId === 0 ? lastGlobCloser.tokenIndex : -1;
        if (entry.canClose) {
          // Resolve mixed widths now if another delimiter can close across them.
          const preferredOnly = entry.char === "*" && !index.hasActiveOpener("_") && !index.hasActiveOpener("~");
          const best = index.findBest(entry, entry.meaningfulCountBefore, { allowGlobOpeners: false, preferredOnly });
          if (best) {
            const topOpener = best.bucket.entries[best.entryIndex]!;
            const crossesGlobCloser = topOpener.tokenIndex < lastGlobCloserToken;
            const crossesSpacedPrefix =
              Boolean(matchingPrefix?.isSpacedDoubleStarPrefix)
              && topOpener.tokenIndex < lastPrefixToken;
            if (!crossesSpacedPrefix && (!crossesGlobCloser || !entry.canOpen)) {
              pairCloser(entry, liveBetween, {
                allowGlobOpeners: false,
                preferredOnly,
                requireOpenerCheck: (opener) => (
                  (!entry.canOpen || opener.tokenIndex > lastGlobCloserToken)
                  && (!matchingPrefix?.isSpacedDoubleStarPrefix || opener.tokenIndex > lastPrefixToken)
                ),
              });
            } else if (
              crossesSpacedPrefix
              && entry.canOpen
              && matchingPrefix
              && unmatched?.forPrefix.has(entry.tokenIndex)
              && canPrefixReserveDualCloser(matchingPrefix, entry)
            ) {
              reservedPrefixCloserTokens.add(entry.tokenIndex);
              liveBetween.push(entry);
              activePrefixByLen[matchingPrefix.length] = undefined;
              continue;
            } else if (!crossesSpacedPrefix && crossesGlobCloser && entry.canOpen && unmatched?.forCrossGlob.has(entry.tokenIndex)) {
              // Dual delimiter after an internal glob closer (`**注意 数据/** 文件**和**回复**`, `*注意 dir/* 文件*和dir/*`):
              // close `topOpener` here iff the pre-pass confirmed `entry` is not needed as a local opener.
              pairCloser(entry, liveBetween, {
                allowGlobOpeners: false,
                preferredOnly: true,
                requireOpenerCheck: (opener) => opener.tokenIndex === topOpener.tokenIndex,
              });
            }
          } else if (
            entry.canOpen
            && matchingPrefix
            && unmatched?.forPrefix.has(entry.tokenIndex)
            && canPrefixReserveDualCloser(matchingPrefix, entry)
          ) {
            reservedPrefixCloserTokens.add(entry.tokenIndex);
            liveBetween.push(entry);
            activePrefixByLen[matchingPrefix.length] = undefined;
            continue;
          }
        }

        if (entry.length > 0) {
          liveBetween.push(entry);
          if (entry.canOpen) {
            index.push(entry);
          } else if (entry.canClose && matchingPrefix) {
            // An unmatched pure closer after an alive `prefix` (`**.NET 项目**，请**回复**`) will close it in Pass 3.
            activePrefixByLen[matchingPrefix.length] = undefined;
          }
        }
      }
    }

    // Pass 2: Spanning non-glob pairs & spanning URL trailing closers (`**请保留 dir/** 中的 https://a/x**`,
    // `**请保留 dir/** 里的 **/index.ts 文件**`, `**请保留 dir/**的说明**内容`, cross-length `***a* b**`),
    // skipping openers reserved for an earlier `prefix` (`**.NET 项目**和**.NET 项目**`).
    forEachAliveSpanGroup((group) => {
      index.clear();
      const liveBetween: DelimiterEntry[] = [];
      for (const entry of group) {
        if (entry.length <= 0) continue;
        if (entry.globRole !== "none") {
          liveBetween.push(entry);
          continue;
        }
        if (entry.isUrlTrailingCloser) {
          if (entry.canClose) {
            pairCloser(entry, liveBetween, { allowGlobOpeners: false, preferredOnly: true });
          }
          if (entry.length > 0) liveBetween.push(entry);
          continue;
        }
        if (entry.canClose) {
          pairCloser(entry, liveBetween, { allowGlobOpeners: false });
        }
        if (entry.length > 0) {
          liveBetween.push(entry);
          if (entry.canOpen && !reservedPrefixCloserTokens.has(entry.tokenIndex)) {
            index.push(entry);
          }
        }
      }
    });

    // A filename glob may wrap a balanced phrase. Its single closing star
    // must be the next unmatched delimiter in source order, including
    // delimiters isolated by a crossing pair in an inner span.
    let nextLive: DelimiterEntry | undefined;
    for (let i = lineDelims.length - 1; i >= 0; i--) {
      const entry = lineDelims[i]!;
      if (entry.length === 0) continue;
      if (entry.globRole === "prefix" && entry.length === 1 && !entry.isSlashPrefix) {
        entry.canOpen = entry.canOpen && nextLive?.char === "*" && nextLive.canClose
          && nextLive.spanId === entry.spanId && nextLive.length === 1;
      }
      nextLive = entry;
    }

    // Pass 3: Remaining non-glob closers against `prefix` openers (`**.NET 项目**`, `**.NET 项目**内容`,
    // `**/api/users 配置**`, `**.NET *模块**说明 dir/*`).
    runSpanPass(
      (entry) => entry.canOpen,
      (entry) => !entry.isUrlTrailingCloser && entry.globRole === "none" && entry.canClose,
      { allowGlobOpeners: true, preferNearestOverGlob: true },
    );

    // Pass 4A: Remaining glob closers (`**/api/users/**` same-path slash prefix or unclosed non-glob + glob closer).
    if (hasGlob) {
      runSpanPass(
        (entry) => entry.canOpen,
        (entry) => entry.globRole !== "none" && entry.canClose,
        { allowGlobOpeners: false, allowSamePathSlashPrefix: true },
      );
    }

    // Pass 4B: Remaining URL trailing closers against eligible `**` prefix openers (`**.NET 文档 https://a.test/x**`,
    // `**/api/users 配置 https://a.test/x**`), never stealing from `*.ts` or `**/合同.pdf https://a/b**`.
    if (hasUrlCloser) {
      runSpanPass(
        (entry) => entry.canOpen,
        (entry) => entry.isUrlTrailingCloser && entry.canClose,
        { allowGlobOpeners: false, allowSpacedDoubleStarPrefixOnly: true, preferredOnly: true },
      );
    }

    index.clear();
  }
}
