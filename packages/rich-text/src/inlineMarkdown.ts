import { type OrfMarkdownInlineSlot, parseOrfMarkdownDocumentStructure } from "./blocks";
import {
  type OrfAttachmentReference,
  type OrfMentionReference,
  type OrfTokenScanWatermark,
  createOrfTokenScanWatermark,
  isEscapedOrfMarkdownToken,
  isOrfMarkdownEscapableChar,
  matchOrfAttachmentMarkdownTokens,
  matchOrfMentionMarkdownTokens,
  tryMatchOrfAttachmentTokenAtWithWatermark,
  tryMatchOrfMentionTokenAtWithWatermark,
  unescapeOrfMarkdownPlainText,
} from "./tokens";

export type OrfInlineMarkdownNode =
  | { kind: "attachment"; reference: OrfAttachmentReference; token: string }
  | { kind: "autolink"; text: string }
  | { kind: "bold"; children: OrfInlineMarkdownNode[] }
  | { kind: "code"; text: string }
  | { kind: "externalImage"; alt: string; children: OrfInlineMarkdownNode[]; href: string; raw: string }
  | { kind: "hardBreak" }
  | { kind: "italic"; children: OrfInlineMarkdownNode[] }
  | { kind: "link"; children: OrfInlineMarkdownNode[]; href: string }
  | { kind: "mention"; reference: OrfMentionReference; token: string }
  | { kind: "strike"; children: OrfInlineMarkdownNode[] }
  | { kind: "text"; text: string };

export type ParsedOrfMarkdownLinkToken = {
  href: string;
  label: string;
  labelRaw: string;
};

export type ApplyOrfMarkdownLinkResult =
  | { ok: true; token: string }
  | { error: string; ok: false };

export type DocumentLinkEditResult =
  | { markdown: string; ok: true; selection: { from: number; to: number } }
  | { error: string; ok: false };

type DelimiterChar = "*" | "_" | "~";
type EmphasisKind = "bold" | "italic" | "strike";

type WrapRecord = {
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

type DelimiterEntry = DelimiterClassification & {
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

type InlineSpanEvent =
  | { end: number; href: string; kind: "autolink" | "externalImage" | "link"; start: number; text?: string }
  | { end: number; kind: "attachment"; reference: OrfAttachmentReference; start: number }
  | { end: number; kind: "code"; start: number }
  | { end: number; kind: "emphasisClose" | "emphasisOpen"; start: number }
  | { closeEnd: number; closeStart: number; emphasisKind: EmphasisKind; kind: "emphasisPair"; openEnd: number; openStart: number }
  | { end: number; kind: "hardBreak"; start: number }
  | { end: number; kind: "mention"; reference: OrfMentionReference; start: number };

type InlineToken =
  | { kind: "node"; node: OrfInlineMarkdownNode; end?: number; start?: number }
  | { kind: "autolinkCandidate"; cjkTail: string; delimCount: number; prefix: string; start: number }
  | { kind: "autolinkTail"; text: string }
  | { kind: "pendingLink"; end: number; href: string; labelRaw: string; start: number }
  | { kind: "pendingExternalImage"; end: number; href: string; labelRaw: string; raw: string; start: number }
  | { kind: "delimiter"; entry: DelimiterEntry };

type ScannedMarkdownLink = {
  href: string;
  labelRaw: string;
  nextIndex: number;
};

type BacktickRun = {
  end: number;
  line: number;
  start: number;
};

const MAX_INLINE_NESTING_DEPTH = 8;
const INTERNAL_URL_BASE = "https://orf.invalid";

const inlineMarkdownTriggerPattern = /[\\*_~`[\]!@<hHwW/]/;
const emptyOpenWraps: ReadonlyMap<number, WrapRecord[]> = new Map();
const emptyCloseCounts: ReadonlyMap<number, number> = new Map();
const validAutolinkUrlPattern = /^(?:https?:\/\/[^\s<]+|www\.[^\s<]+|\/feedback\/[^\s<]+)$/i;
const explicitHardBreakStickyPattern = /<[bB][rR][ \t]*\/?>/y;
const globDotStarStickyPattern = /\*\*?\.\*/y;

// Note: `/` is NOT in openingOrSeparatorPunctPattern so closing delimiters after `/`
// (such as `**https://example.com/**内容` or `**目录/**内容`) remain valid closers.
const openingOrSeparatorPunctPattern = /[,;:!?，。；：！？、(\[{（【《「“‘]/;
const globPrefixSeparatorPattern = /[\/,，、;；:：(\[（【'"“‘]/;
const closingOrSeparatorPunctPattern = /[.,;:!?，。；：！？、)）\]】》」”’]/;
const globSuffixBoundaryPattern = /[\/,，、;；:：)）\]】.。!！?？'"”’]/;

const trailingAutolinkPunctuation = ".,;:!?，。；：！？";
// CJK / fullwidth sentence punctuation and brackets that terminate bare URLs in Chinese prose,
// while preserving valid IDNs (`https://例え.jp`) and Chinese URL path segments (`https://example.test/中文路径`).
const cjkOrFullwidthUrlStopPattern = /[，。、；：！？（）【】《》「」『』“”‘’—…·～\u3000-\u303f\uff00-\uffef]/;
const cjkIdeographCharPattern = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const nonAsciiPathCharPattern = /[^A-Za-z0-9_./-]/;

function validateOrfHref(rawValue: string, options: { allowWww?: boolean; canonicalizeHttp?: boolean } = {}): string | null {
  const value = rawValue.trim();
  if (!value || /[\s<>]/.test(value)) return null;

  if (value.startsWith("/")) {
    if (value.startsWith("//") || value.includes("\\")) return null;
    try {
      const parsed = new URL(value, INTERNAL_URL_BASE);
      if (parsed.origin !== INTERNAL_URL_BASE) return null;
      return value;
    } catch {
      return null;
    }
  }

  const candidate = options.allowWww && value.toLowerCase().startsWith("www.") ? `https://${value}` : value;
  if (!/^https?:\/\//i.test(candidate)) return null;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return options.canonicalizeHttp ? parsed.toString() : candidate;
  } catch {
    return null;
  }
}

export function normalizeSafeOrfRichTextHref(rawValue: string): string | null {
  return validateOrfHref(rawValue);
}

export function isSafeOrfRichTextHref(value: string) {
  return normalizeSafeOrfRichTextHref(value) !== null;
}

export function hrefForOrfAutolink(value: string): string | null {
  return validateOrfHref(value, { allowWww: true, canonicalizeHttp: true });
}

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

function isAsciiWordChar(character: string | undefined) {
  if (!character) return false;
  const code = character.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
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

function isWhitespaceChar(character: string | undefined) {
  return character === undefined || /\s/.test(character);
}

function isDelimiterChar(character: string | undefined): character is DelimiterChar {
  return character === "*" || character === "_" || character === "~";
}

function isEligibleDelimiterRun(char: DelimiterChar, length: number) {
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

function isValidHostnameChar(character: string | undefined) {
  if (!character) return false;
  const code = character.charCodeAt(0);
  if (code >= 128) return !cjkOrFullwidthUrlStopPattern.test(character);
  return isAsciiWordChar(character) || character === "." || character === "-" || character === ":";
}

function isOnlyHorizontalWhitespaceToLineEnd(input: string, fromIndex: number) {
  for (let index = fromIndex; index < input.length; index += 1) {
    const ch = input[index] ?? "";
    if (ch === "\n") return true;
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function pushTextNode(nodes: OrfInlineMarkdownNode[], text: string) {
  if (!text) return;
  const last = nodes[nodes.length - 1];
  if (last?.kind === "text") {
    last.text += text;
    return;
  }
  nodes.push({ kind: "text", text });
}

// Single O(n) pass per input (computed lazily only when a `](` exists) so href paren matching is O(1).
function buildHrefCloseParenMap(input: string): Map<number, number> {
  const closeMap = new Map<number, number>();
  const stack: number[] = [];

  for (let index = 0; index < input.length; index += 1) {
    const ch = input[index] ?? "";
    if (ch === "\n" || ch === "<" || /\s/.test(ch)) {
      stack.length = 0;
      continue;
    }
    if (ch === "(") {
      stack.push(index);
      continue;
    }
    if (ch === ")") {
      const openIndex = stack.pop();
      if (openIndex !== undefined) closeMap.set(openIndex, index);
    }
  }

  return closeMap;
}

// Pure, side-effect-free backtick run index built once per input in strict O(n) via one forward scan
// and one reverse pass, giving O(1) lookup for both normal run starts and escaped-mid-run starts (`\``x``).
class BacktickRunIndex {
  private readonly closingByStart = new Map<number, BacktickRun>();

  constructor(input: string) {
    const allRuns: BacktickRun[] = [];
    let line = 0;
    let index = 0;
    while (index < input.length) {
      const ch = input[index];
      if (ch === "\n") {
        line += 1;
        index += 1;
        continue;
      }
      if (ch !== "`") {
        index += 1;
        continue;
      }
      let end = index + 1;
      while (end < input.length && input[end] === "`") end += 1;
      allRuns.push({ end, line, start: index });
      index = end;
    }

    const nextRunByLength = new Map<number, BacktickRun>();
    for (let k = allRuns.length - 1; k >= 0; k -= 1) {
      const run = allRuns[k]!;
      const runLen = run.end - run.start;
      const nextExact = nextRunByLength.get(runLen);
      if (nextExact && nextExact.line === run.line) {
        this.closingByStart.set(run.start, nextExact);
      }
      if (runLen >= 2) {
        const nextMid = nextRunByLength.get(runLen - 1);
        if (nextMid && nextMid.line === run.line) {
          this.closingByStart.set(run.start + 1, nextMid);
        }
      }
      nextRunByLength.set(runLen, run);
    }
  }

  matchSpan(input: string, start: number, line: number) {
    const closing = this.closingByStart.get(start);
    if (!closing || closing.line !== line) return null;
    const fenceLength = closing.end - closing.start;
    const openEnd = start + fenceLength;

    let content = input.slice(openEnd, closing.start);
    if (!content) return null;
    if (
      fenceLength > 1
      && content.length >= 2
      && content.startsWith(" ")
      && content.endsWith(" ")
      && content.trim().length > 0
    ) {
      content = content.slice(1, -1);
    }
    return { content, nextIndex: closing.end };
  }
}

function scanMarkdownLinkAt(
  input: string,
  openBracketIndex: number,
  currentLine: number,
  getCloseParenMap: () => Map<number, number>,
  getBacktickIndex: () => BacktickRunIndex,
): { link: ScannedMarkdownLink | null; scannedTo: number } {
  if (input[openBracketIndex] !== "[") return { link: null, scannedTo: openBracketIndex };

  let cursor = openBracketIndex + 1;
  let closeBracketIndex = -1;
  while (cursor < input.length) {
    const ch = input[cursor];
    if (ch === "\n" || ch === "[") return { link: null, scannedTo: cursor };
    if (ch === "\\" && cursor + 1 < input.length && input[cursor + 1] !== "\n") {
      cursor += 2;
      continue;
    }
    if (ch === "`") {
      const codeSpan = getBacktickIndex().matchSpan(input, cursor, currentLine);
      if (codeSpan) {
        cursor = codeSpan.nextIndex;
        continue;
      }
      while (cursor < input.length && input[cursor] === "`") cursor += 1;
      continue;
    }
    if (ch === "]") {
      closeBracketIndex = cursor;
      break;
    }
    cursor += 1;
  }

  if (closeBracketIndex === -1) return { link: null, scannedTo: cursor };
  if (input[closeBracketIndex + 1] !== "(") return { link: null, scannedTo: closeBracketIndex };

  const openParenIndex = closeBracketIndex + 1;
  const closeParenIndex = getCloseParenMap().get(openParenIndex);
  if (closeParenIndex === undefined) return { link: null, scannedTo: closeBracketIndex };

  const href = input.slice(openParenIndex + 1, closeParenIndex);
  if (!href) return { link: null, scannedTo: closeParenIndex };

  return {
    link: {
      href,
      labelRaw: input.slice(openBracketIndex + 1, closeBracketIndex),
      nextIndex: closeParenIndex + 1,
    },
    scannedTo: closeParenIndex + 1,
  };
}

function hasBalancedParens(value: string) {
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

// Single-pass O(n) bracket encoder: collects deduplicated `[`/`]` indices across all
// matched mentions and attachments (handling overlapping matches like `@[a](orf-user:![x](orf-attachment:a1))`
// safely) while preserving IPv6 literal host brackets (`https://[::1]/...`).
function encodeBusinessTokenBracketsOnly(value: string) {
  const mentions = matchOrfMentionMarkdownTokens(value);
  const attachments = matchOrfAttachmentMarkdownTokens(value);
  if (mentions.length === 0 && attachments.length === 0) return value;

  const bracketIndices = new Set<number>();
  const collect = (matches: readonly { index: number; token: string }[]) => {
    for (const match of matches) {
      const end = match.index + match.token.length;
      for (let i = match.index; i < end; i += 1) {
        if (value[i] === "[" || value[i] === "]") bracketIndices.add(i);
      }
    }
  };
  collect(mentions);
  collect(attachments);
  if (bracketIndices.size === 0) return value;

  let output = "";
  let cursor = 0;
  for (let i = 0; i < value.length; i += 1) {
    if (!bracketIndices.has(i)) continue;
    output += value.slice(cursor, i);
    output += value[i] === "[" ? "%5B" : "%5D";
    cursor = i + 1;
  }
  return output + value.slice(cursor);
}

function serializeMarkdownLinkHref(rawHref: string): string | null {
  const safeHref = normalizeSafeOrfRichTextHref(rawHref);
  if (!safeHref) return null;
  let encoded = hasBalancedParens(safeHref)
    ? safeHref
    : safeHref.replace(/\(/g, "%28").replace(/\)/g, "%29");
  // Encode `|` so inserting a link inside a Markdown table cell never splits the row or breaks the table.
  encoded = encoded.replace(/\|/g, "%7C");
  // Encode ONLY brackets inside conflicting business tokens so IPv6 host brackets (`https://[::1]/...`) stay intact.
  encoded = encodeBusinessTokenBracketsOnly(encoded);
  return normalizeSafeOrfRichTextHref(encoded);
}

function orderedBusinessRefKeys(value: string): string[] {
  const mentions = matchOrfMentionMarkdownTokens(value).map((match) => ({
    index: match.index,
    key: `mention:${match.reference.userId}`,
  }));
  const attachments = matchOrfAttachmentMarkdownTokens(value).map((match) => ({
    index: match.index,
    key: match.reference.kind === "pending"
      ? `pending-attachment:${match.reference.pendingAttachmentId}`
      : `attachment:${match.reference.attachmentId}`,
  }));
  return [...mentions, ...attachments]
    .sort((left, right) => left.index - right.index)
    .map((item) => item.key);
}

function sameStringSequence(left: readonly string[], right: readonly string[]) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function containsOrfBusinessTokens(value: string) {
  return matchOrfMentionMarkdownTokens(value).length > 0 || matchOrfAttachmentMarkdownTokens(value).length > 0;
}

function selectionIntersectsBusinessToken(markdown: string, from: number, to: number) {
  const check = (start: number, end: number) => {
    if (from === to) return from > start && from < end;
    return from < end && to > start;
  };
  for (const match of matchOrfMentionMarkdownTokens(markdown)) {
    if (check(match.index, match.index + match.token.length)) return true;
  }
  for (const match of matchOrfAttachmentMarkdownTokens(markdown)) {
    if (check(match.index, match.index + match.token.length)) return true;
  }
  return false;
}

function skipBacktickRun(value: string, start: number) {
  let end = start + 1;
  while (end < value.length && value[end] === "`") end += 1;
  return end;
}

function escapeUnescapedLinkLabelBrackets(value: string) {
  const normalizedInput = value.replace(/\r?\n/g, " ");
  const backticks = normalizedInput.includes("`") ? new BacktickRunIndex(normalizedInput) : null;
  let output = "";
  for (let index = 0; index < normalizedInput.length; index += 1) {
    const ch = normalizedInput[index] ?? "";
    if (ch === "\\" && index + 1 < normalizedInput.length) {
      output += `${ch}${normalizedInput[index + 1]}`;
      index += 1;
      continue;
    }
    // Use the exact same backtick-run skipping contract as `scanMarkdownLinkAt`:
    // valid code spans stay verbatim, unmatched runs skip the entire run (O(n) and never split `` ` ``).
    if (ch === "`" && backticks) {
      const codeSpan = backticks.matchSpan(normalizedInput, index, 0);
      const runEnd = codeSpan ? codeSpan.nextIndex : skipBacktickRun(normalizedInput, index);
      output += normalizedInput.slice(index, runEnd);
      index = runEnd - 1;
      continue;
    }
    if (ch === "[" || ch === "]") {
      output += `\\${ch}`;
      continue;
    }
    output += ch;
  }
  return isEscapedOrfMarkdownToken(`${output}]`, output.length) ? `${output}\\` : output;
}

function unescapeLinkLabelBrackets(value: string) {
  const backticks = value.includes("`") ? new BacktickRunIndex(value) : null;
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index] ?? "";
    if (ch === "\\" && index + 1 < value.length) {
      const next = value[index + 1] ?? "";
      output += next === "[" || next === "]" ? next : `\\${next}`;
      index += 1;
      continue;
    }
    if (ch === "`" && backticks) {
      const codeSpan = backticks.matchSpan(value, index, 0);
      const runEnd = codeSpan ? codeSpan.nextIndex : skipBacktickRun(value, index);
      output += value.slice(index, runEnd);
      index = runEnd - 1;
      continue;
    }
    output += ch;
  }
  return output;
}

function inlineNodesContainLinkOrImage(nodes: readonly OrfInlineMarkdownNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === "link" || node.kind === "externalImage") return true;
    if ((node.kind === "bold" || node.kind === "italic" || node.kind === "strike") && inlineNodesContainLinkOrImage(node.children)) {
      return true;
    }
  }
  return false;
}

export function parseOrfMarkdownLinkToken(value: string): ParsedOrfMarkdownLinkToken | null {
  let closeParenMap: Map<number, number> | null = null;
  let backtickIndex: BacktickRunIndex | null = null;
  const { link: scanned } = scanMarkdownLinkAt(
    value,
    0,
    0,
    () => {
      closeParenMap ??= buildHrefCloseParenMap(value);
      return closeParenMap;
    },
    () => {
      backtickIndex ??= new BacktickRunIndex(value);
      return backtickIndex;
    },
  );
  if (!scanned || scanned.nextIndex !== value.length || !scanned.labelRaw) return null;
  const safeHref = normalizeSafeOrfRichTextHref(scanned.href);
  if (!safeHref) return null;
  return {
    href: safeHref,
    label: unescapeOrfMarkdownPlainText(scanned.labelRaw),
    labelRaw: scanned.labelRaw,
  };
}

// Single shared literal-text escaper for auto-generated Markdown link labels and wrapped autolinks
// so underscores, stars, pipes, and brackets stay literal without breaking tables or synthesizing emphasis.
export function escapeOrfMarkdownLiteralText(value: string) {
  let output = "";
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (
      ch === "\\"
      || ch === "`"
      || ch === "*"
      || ch === "_"
      || ch === "~"
      || ch === "["
      || ch === "]"
      || ch === "|"
    ) {
      output += `\\${ch}`;
    } else {
      output += ch;
    }
  }
  return output;
}

// Portable-Markdown escaper for degraded mention labels and attachment alts:
// extends `escapeOrfMarkdownLiteralText` to neutralize explicit `<br>` breaks and bare autolink prefixes
// (`http(s)://`, `www.`, `/feedback/`) so clipboard projection never synthesizes links or line breaks.
export function escapeOrfMarkdownPortableText(value: string) {
  return escapeOrfMarkdownLiteralText(value)
    .replace(/<(?=[bB][rR][ \t]*\/?>)/g, "\\<")
    .replace(/(?<![A-Za-z0-9])(https?):\/\//gi, "$1\\://")
    .replace(/(?<![A-Za-z0-9])(www)\./gi, "$1\\.")
    .replace(/(?<![A-Za-z0-9/])\/(?=feedback\/)/gi, "\\/");
}

type NormalizedInlineLinkSelection =
  | { kind: "empty"; ok: true }
  | { core: string; kind: "text"; leadingLen: number; ok: true; trailingLen: number }
  | { error: string; ok: false };

export type ResolvedOrfMarkdownLinkSelection =
  | {
    existing: ParsedOrfMarkdownLinkToken | null;
    from: number;
    kind: "empty" | "text";
    ok: true;
    selected: string;
    to: number;
  }
  | { error: string; ok: false };

// Single authoritative selection normalizer shared by `applyOrfMarkdownLink`, `resolveOrfMarkdownLinkSelection`,
// `applyOrfMarkdownLinkInDocument`, `removeOrfMarkdownLinkInDocument`, and `OrfRichTextEditor`.
function normalizeInlineLinkSelection(selected: string): NormalizedInlineLinkSelection {
  if (/[\r\n]/.test(selected)) {
    return { error: "不支持跨行选区添加链接", ok: false };
  }
  if (selected.length === 0) {
    return { kind: "empty", ok: true };
  }
  let start = 0;
  let end = selected.length;
  while (start < end && /\s/.test(selected[start]!)) start += 1;
  while (end > start && /\s/.test(selected[end - 1]!)) end -= 1;
  if (start >= end) {
    return { error: "请先选中非空白文本，或将光标停在插入位置", ok: false };
  }
  return {
    core: selected.slice(start, end),
    kind: "text",
    leadingLen: start,
    ok: true,
    trailingLen: selected.length - end,
  };
}

export function resolveOrfMarkdownLinkSelection(
  markdown: string,
  range: { from: number; to: number },
): ResolvedOrfMarkdownLinkSelection {
  let from = Math.max(0, Math.min(range.from, range.to, markdown.length));
  let to = Math.max(0, Math.min(Math.max(range.from, range.to), markdown.length));
  const rawSelected = markdown.slice(from, to);
  const normalized = normalizeInlineLinkSelection(rawSelected);
  if (!normalized.ok) return normalized;
  if (normalized.kind === "text") {
    from += normalized.leadingLen;
    to -= normalized.trailingLen;
  }
  const selected = markdown.slice(from, to);
  const existing = selected ? parseOrfMarkdownLinkToken(selected) : null;
  return {
    existing,
    from,
    kind: normalized.kind,
    ok: true,
    selected,
    to,
  };
}

function buildOrfMarkdownLinkResult(
  selected: string,
  rawHref: string,
  labelRawOverride?: string,
): ApplyOrfMarkdownLinkResult {
  const normalized = normalizeInlineLinkSelection(selected);
  if (!normalized.ok) return normalized;

  const serializedHref = serializeMarkdownLinkHref(rawHref);
  if (!serializedHref) {
    return { error: "只支持 http(s) 链接或站内 / 路径", ok: false };
  }

  const core = normalized.kind === "text" ? normalized.core : "";
  const existing = core ? parseOrfMarkdownLinkToken(core) : null;
  let token: string;
  if (existing) {
    token = `[${existing.labelRaw}](${serializedHref})`;
  } else {
    if (core && containsOrfBusinessTokens(core)) {
      return { error: "不能给成员提及或附件添加外层链接", ok: false };
    }
    const labelRaw = labelRawOverride !== undefined
      ? labelRawOverride
      : core
        ? escapeUnescapedLinkLabelBrackets(core)
        : escapeOrfMarkdownLiteralText(serializedHref);
    token = `[${labelRaw}](${serializedHref})`;
  }

  if (!sameStringSequence(orderedBusinessRefKeys(selected), orderedBusinessRefKeys(token))) {
    return { error: "不能修改或注入成员提及与附件引用", ok: false };
  }
  // Round-trip invariant: any `ok: true` link must re-parse back into the same safe link target.
  const reparsed = parseOrfMarkdownLinkToken(token);
  if (!reparsed || reparsed.href !== serializedHref) {
    return { error: "当前选区无法生成合法的 Markdown 链接", ok: false };
  }
  return { ok: true, token };
}

export function applyOrfMarkdownLink(selected: string, rawHref: string): ApplyOrfMarkdownLinkResult {
  return buildOrfMarkdownLinkResult(selected, rawHref);
}

// Serializes an autolink as an explicit Markdown link whose visible label stays 100% literal
// so portable Markdown / clipboard HTML never loses table columns (`|`) or turns URL symbols into emphasis.
export function formatOrfAutolinkAsLiteralMarkdownLink(urlText: string): string | null {
  const rawHref = urlText.toLowerCase().startsWith("www.")
    ? (hrefForOrfAutolink(urlText) ?? urlText)
    : urlText;
  const serializedHref = serializeMarkdownLinkHref(rawHref);
  if (!serializedHref) return null;

  const token = `[${escapeOrfMarkdownLiteralText(urlText)}](${serializedHref})`;
  const reparsed = parseOrfMarkdownLinkToken(token);
  if (!reparsed || reparsed.href !== serializedHref) return null;
  return token;
}

export function formatOrfMarkdownLinkToken(selected: string, rawHref: string): string | null {
  const result = applyOrfMarkdownLink(selected, rawHref);
  return result.ok ? result.token : null;
}

function isSinglePlainOrAutolink(value: string, autolinkOnly = false) {
  const nodes = parseOrfInlineMarkdown(value);
  if (nodes.length !== 1) return false;
  const node = nodes[0]!;
  if (node.kind === "autolink") return node.text === value;
  return !autolinkOnly && node.kind === "text" && node.text === value;
}

function restoreEscapedAutolinksInUnwrappedLabel(value: string, allowPipe: boolean) {
  if (!value.includes("\\")) return value;
  const backticks = value.includes("`") ? new BacktickRunIndex(value) : null;
  let output = "";
  let index = 0;

  while (index < value.length) {
    const ch = value[index]!;
    if (ch === "\\" && index + 1 < value.length) {
      output += value.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === "`" && backticks) {
      const codeSpan = backticks.matchSpan(value, index, 0);
      const runEnd = codeSpan ? codeSpan.nextIndex : skipBacktickRun(value, index);
      output += value.slice(index, runEnd);
      index = runEnd;
      continue;
    }

    const prevChar = index > 0 ? value[index - 1] : undefined;
    // `/feedback/` autolinks terminate at `\` in `scanAutolinkAt`, so any `\` after `/feedback/...`
    // is outside the autolink and must never be unescaped into it (`/feedback/42\/abc`, `/feedback/42\_x`).
    const validStart =
      ch !== "/"
      && startsAutolinkSchemeAt(value, index)
      && !isAsciiWordChar(prevChar)
      && !isEscapedOrfMarkdownToken(value, index);

    if (validStart) {
      let spanEnd = index;
      let hasBackslash = false;
      while (spanEnd < value.length) {
        const sc = value[spanEnd]!;
        if (sc === "\\" && spanEnd + 1 < value.length && isOrfMarkdownEscapableChar(value[spanEnd + 1])) {
          hasBackslash = true;
          spanEnd += 2;
          continue;
        }
        if (sc === "<" || sc === ">" || isWhitespaceChar(sc) || cjkOrFullwidthUrlStopPattern.test(sc)) {
          break;
        }
        spanEnd += 1;
      }

      if (hasBackslash) {
        const rawSpan = value.slice(index, spanEnd);
        let unescapedSpan = "";
        const origOffsets: number[] = [];
        for (let k = 0; k < rawSpan.length; ) {
          origOffsets.push(k);
          if (rawSpan[k] === "\\" && k + 1 < rawSpan.length && isOrfMarkdownEscapableChar(rawSpan[k + 1])) {
            const escapedChar = rawSpan[k + 1]!;
            if (!allowPipe && escapedChar === "|") {
              unescapedSpan += "\\|";
              origOffsets.push(k + 1);
            } else {
              unescapedSpan += escapedChar;
            }
            k += 2;
          } else {
            unescapedSpan += rawSpan[k]!;
            k += 1;
          }
        }
        origOffsets.push(rawSpan.length);

        const { url } = splitAutolinkTrailingText(unescapedSpan);
        const validationUrl = allowPipe ? url : url.replace(/\\\|/g, "|");
        if (
          url
          && (allowPipe || !url.includes("|") || !validationUrl.includes("\\"))
          && !containsOrfBusinessTokens(validationUrl)
          && isSinglePlainOrAutolink(validationUrl, true)
        ) {
          const origUrlEnd = origOffsets[url.length] ?? rawSpan.length;
          output += url;
          output += rawSpan.slice(origUrlEnd);
          index = spanEnd;
          continue;
        }
      }

      output += value.slice(index, spanEnd);
      index = spanEnd;
      continue;
    }

    output += ch;
    index += 1;
  }

  return output;
}

function removeOrfMarkdownLinkInternal(selected: string, allowPipe: boolean) {
  const existing = parseOrfMarkdownLinkToken(selected);
  if (!existing) return selected;
  // Unwrap auto-generated URL/plain links back to their clean text ONLY when the raw text re-parses
  // as a single literal text or autolink (so `/docs/报告_终版_定稿.pdf` retains `\_` escapes instead of becoming `<em>`).
  if (
    (allowPipe || !existing.label.includes("|"))
    && !containsOrfBusinessTokens(existing.label)
    && (
      (existing.label === existing.href && isSinglePlainOrAutolink(existing.label, false))
      || (
        !existing.label.startsWith("/feedback/")
        && existing.labelRaw === escapeOrfMarkdownLiteralText(existing.label)
        && isSinglePlainOrAutolink(existing.label, true)
      )
    )
  ) {
    return existing.label;
  }
  const bracketUnescaped = unescapeLinkLabelBrackets(existing.labelRaw);
  const baseLabel =
    containsOrfBusinessTokens(bracketUnescaped) || inlineNodesContainLinkOrImage(parseOrfInlineMarkdown(bracketUnescaped))
      ? existing.labelRaw
      : bracketUnescaped;
  const restored = restoreEscapedAutolinksInUnwrappedLabel(baseLabel, allowPipe);
  if (containsOrfBusinessTokens(restored) || inlineNodesContainLinkOrImage(parseOrfInlineMarkdown(restored))) {
    return baseLabel;
  }
  return restored;
}

export function removeOrfMarkdownLink(selected: string) {
  return removeOrfMarkdownLinkInternal(selected, false);
}

type DocumentLinkEntry = {
  docEnd: number;
  docStart: number;
  href: string;
  kind: "autolink" | "externalImage" | "link";
  slotKey: string;
};

type DocumentRangeEntry = {
  docEnd: number;
  docStart: number;
  slotKey: string;
};

type DocumentEmphasisPairEntry = {
  closeEnd: number;
  closeStart: number;
  emphasisKind: EmphasisKind;
  openEnd: number;
  openStart: number;
  slotKey: string;
};

type DocumentLinkInventory = {
  blockShapes: string[];
  codes: DocumentRangeEntry[];
  emphasisPairs: DocumentEmphasisPairEntry[];
  hardBreaks: DocumentRangeEntry[];
  links: DocumentLinkEntry[];
  slots: OrfMarkdownInlineSlot[];
};

function mapSlotRangeToDoc(slot: OrfMarkdownInlineSlot, start: number, end: number): { docEnd: number; docStart: number } {
  if (slot.charStarts && slot.charEnds && start < slot.charStarts.length && end > start && end - 1 < slot.charEnds.length) {
    return {
      docEnd: slot.charEnds[end - 1]!,
      docStart: slot.charStarts[start]!,
    };
  }
  return {
    docEnd: slot.docStart + end,
    docStart: slot.docStart + start,
  };
}

function getSlotDocEnd(slot: OrfMarkdownInlineSlot) {
  if (slot.charEnds && slot.charEnds.length > 0) {
    return slot.charEnds[slot.charEnds.length - 1]!;
  }
  return slot.docStart + slot.text.length;
}

function normalizeCrLfOffset(value: string, rawOffset: number) {
  let crCount = 0;
  for (let i = 0; i < rawOffset && i < value.length; i += 1) {
    if (value[i] === "\r" && value[i + 1] === "\n") crCount += 1;
  }
  return rawOffset - crCount;
}

function isBlankLineAtOffset(normalizedMarkdown: string, offset: number) {
  let lineStart = offset;
  while (lineStart > 0 && normalizedMarkdown[lineStart - 1] !== "\n") lineStart -= 1;
  let lineEnd = offset;
  while (lineEnd < normalizedMarkdown.length && normalizedMarkdown[lineEnd] !== "\n") lineEnd += 1;
  for (let i = lineStart; i < lineEnd; i += 1) {
    const ch = normalizedMarkdown[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function isBlockShapePreserved(
  prevShapes: readonly string[],
  nextShapes: readonly string[],
  allowInsertedParagraph: boolean,
) {
  if (prevShapes.length === nextShapes.length) {
    for (let i = 0; i < prevShapes.length; i += 1) {
      if (prevShapes[i] !== nextShapes[i]) return false;
    }
    return true;
  }
  if (!allowInsertedParagraph || nextShapes.length !== prevShapes.length + 1) return false;
  // Allow exactly one new `paragraph` block inserted anywhere while every pre-existing block keeps its exact shape and order.
  let diffIndex = 0;
  while (diffIndex < prevShapes.length && prevShapes[diffIndex] === nextShapes[diffIndex]) {
    diffIndex += 1;
  }
  if (nextShapes[diffIndex] !== "paragraph") return false;
  for (let i = diffIndex; i < prevShapes.length; i += 1) {
    if (prevShapes[i] !== nextShapes[i + 1]) return false;
  }
  return true;
}

function collectDocumentLinkInventory(normalizedMarkdown: string): DocumentLinkInventory {
  const structure = parseOrfMarkdownDocumentStructure(normalizedMarkdown);
  const links: DocumentLinkEntry[] = [];
  const emphasisPairs: DocumentEmphasisPairEntry[] = [];
  const codes: DocumentRangeEntry[] = [];
  const hardBreaks: DocumentRangeEntry[] = [];
  for (const slot of structure.slots) {
    const events: InlineSpanEvent[] = [];
    parseInlineInternal(slot.text, { allowLinks: true, baseDepth: 0, onSpan: (event) => events.push(event) });
    for (const event of events) {
      if (event.kind === "link" || event.kind === "autolink" || event.kind === "externalImage") {
        const { docEnd, docStart } = mapSlotRangeToDoc(slot, event.start, event.end);
        links.push({
          docEnd,
          docStart,
          href: event.href,
          kind: event.kind,
          slotKey: slot.slotKey,
        });
      } else if (event.kind === "emphasisPair") {
        const openMapped = mapSlotRangeToDoc(slot, event.openStart, event.openEnd);
        const closeMapped = mapSlotRangeToDoc(slot, event.closeStart, event.closeEnd);
        emphasisPairs.push({
          closeEnd: closeMapped.docEnd,
          closeStart: closeMapped.docStart,
          emphasisKind: event.emphasisKind,
          openEnd: openMapped.docEnd,
          openStart: openMapped.docStart,
          slotKey: slot.slotKey,
        });
      } else if (event.kind === "code") {
        const { docEnd, docStart } = mapSlotRangeToDoc(slot, event.start, event.end);
        codes.push({ docEnd, docStart, slotKey: slot.slotKey });
      } else if (event.kind === "hardBreak") {
        const { docEnd, docStart } = mapSlotRangeToDoc(slot, event.start, event.end);
        hardBreaks.push({ docEnd, docStart, slotKey: slot.slotKey });
      }
    }
  }
  return { blockShapes: structure.blockShapes, codes, emphasisPairs, hardBreaks, links, slots: structure.slots };
}

function sameDocumentLinkEntry(
  left: DocumentLinkEntry,
  right: DocumentLinkEntry,
  shift: number,
  checkSlotKey: boolean,
) {
  return (
    (!checkSlotKey || left.slotKey === right.slotKey)
    && left.kind === right.kind
    && left.href === right.href
    && left.docStart + shift === right.docStart
    && left.docEnd + shift === right.docEnd
  );
}

function partitionLinksByRange(links: readonly DocumentLinkEntry[], start: number, end: number) {
  const before: DocumentLinkEntry[] = [];
  const inside: DocumentLinkEntry[] = [];
  const after: DocumentLinkEntry[] = [];
  const overlap: DocumentLinkEntry[] = [];
  for (const link of links) {
    if (link.docEnd <= start) before.push(link);
    else if (link.docStart >= end) after.push(link);
    else if (link.docStart >= start && link.docEnd <= end) inside.push(link);
    else overlap.push(link);
  }
  return { after, before, inside, overlap };
}

function deepEqualInlineNodes(left: readonly OrfInlineMarkdownNode[], right: readonly OrfInlineMarkdownNode[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.kind !== b.kind) return false;
    switch (a.kind) {
      case "text":
      case "autolink":
      case "code":
        if (a.text !== (b as typeof a).text) return false;
        break;
      case "hardBreak":
        break;
      case "mention":
      case "attachment":
        if (a.token !== (b as typeof a).token) return false;
        break;
      case "externalImage":
        if (
          a.href !== (b as typeof a).href
          || a.raw !== (b as typeof a).raw
          || !deepEqualInlineNodes(a.children, (b as typeof a).children)
        ) {
          return false;
        }
        break;
      case "link":
        if (a.href !== (b as typeof a).href || !deepEqualInlineNodes(a.children, (b as typeof a).children)) {
          return false;
        }
        break;
      case "bold":
      case "italic":
      case "strike":
        if (!deepEqualInlineNodes(a.children, (b as typeof a).children)) return false;
        break;
    }
  }
  return true;
}

type SlotSemanticTransform = {
  linkTransform?: {
    docEnd: number;
    docStart: number;
    mode: "remove" | "unwrap";
    onRemovedChildren?: (children: OrfInlineMarkdownNode[]) => void;
  };
  slot: OrfMarkdownInlineSlot;
  unwrapAutolinkDocRange?: { docEnd: number; docStart: number };
};

function findSlotContainingRange(slots: readonly OrfMarkdownInlineSlot[], start: number, end: number) {
  return slots.find((slot) => slot.docStart <= start && end <= getSlotDocEnd(slot));
}

// Shared source-range document edit validator for BOTH `applyOrfMarkdownLinkInDocument` and `removeOrfMarkdownLinkInDocument`:
// guarantees block/table structure preservation, untouched neighbor links (with exact shifted offsets), and exact
// full-AST semantic equivalence (emphasis scope/nesting/depth cap, inline code, hard breaks, escapes, and visible text).
function validateDocumentLinkEdit(params: {
  allowInsertedParagraph: boolean;
  from: number;
  linkEndOffset?: number;
  linkStartOffset?: number;
  markdown: string;
  mode: { existing: boolean; expectedHref: string; isEmptySelection: boolean; kind: "apply" } | { kind: "remove" };
  nextMarkdown: string;
  prevInv: DocumentLinkInventory;
  replacementLength: number;
  to: number;
}): { error?: string; ok: boolean } {
  const { allowInsertedParagraph, from, linkEndOffset, linkStartOffset, markdown, mode, nextMarkdown, prevInv, replacementLength, to } = params;
  const hasCr = markdown.includes("\r");
  const normNext = hasCr ? nextMarkdown.replace(/\r\n?/g, "\n") : nextMarkdown;
  const normFrom = hasCr ? normalizeCrLfOffset(markdown, from) : from;
  const normTo = hasCr ? normalizeCrLfOffset(markdown, to) : to;
  const normReplacementEnd = normFrom + replacementLength;
  const delta = replacementLength - (normTo - normFrom);

  const nextInv = collectDocumentLinkInventory(normNext);

  if (!isBlockShapePreserved(prevInv.blockShapes, nextInv.blockShapes, allowInsertedParagraph)) {
    return {
      error: mode.kind === "apply"
        ? "当前位置无法在不破坏块结构的情况下插入链接"
        : "移除链接不能改变原有块结构",
      ok: false,
    };
  }

  const prevParts = partitionLinksByRange(prevInv.links, normFrom, normTo);
  const nextParts = partitionLinksByRange(nextInv.links, normFrom, normReplacementEnd);

  if (prevParts.overlap.length > 0) {
    return {
      error: mode.kind === "apply"
        ? "不能在已有链接内部局部插入或修改链接"
        : "当前选区不是生效的 Markdown 链接",
      ok: false,
    };
  }
  if (nextParts.overlap.length > 0) {
    return {
      error: mode.kind === "apply"
        ? "当前位置插入链接会影响相邻链接"
        : "移除链接不能破坏相邻的链接或自动链接",
      ok: false,
    };
  }

  // Inserting at a blank line can legitimately shift subsequent block indices (new paragraph)
  // OR line indices within a paragraph (`\n[b](/b)` at 0..0: `l:0` -> `l:1`), while keeping
  // exact document-offset shift and block-shape invariants.
  const checkAfterSlotKey = !allowInsertedParagraph && prevInv.blockShapes.length === nextInv.blockShapes.length;
  if (prevParts.before.length !== nextParts.before.length || prevParts.after.length !== nextParts.after.length) {
    return {
      error: mode.kind === "apply"
        ? "当前位置插入链接会影响相邻链接"
        : "移除链接不能破坏相邻的链接或自动链接",
      ok: false,
    };
  }
  for (let i = 0; i < prevParts.before.length; i += 1) {
    if (!sameDocumentLinkEntry(prevParts.before[i]!, nextParts.before[i]!, 0, true)) {
      return {
        error: mode.kind === "apply"
          ? "当前位置插入链接会影响相邻链接"
          : "移除链接不能破坏相邻的链接或自动链接",
        ok: false,
      };
    }
  }
  for (let i = 0; i < prevParts.after.length; i += 1) {
    if (!sameDocumentLinkEntry(prevParts.after[i]!, nextParts.after[i]!, delta, checkAfterSlotKey)) {
      return {
        error: mode.kind === "apply"
          ? "当前位置插入链接会影响相邻链接"
          : "移除链接不能破坏相邻的链接或自动链接",
        ok: false,
      };
    }
  }

  if (mode.kind === "apply") {
    if (mode.existing) {
      if (
        prevParts.inside.length !== 1
        || prevParts.inside[0]!.kind !== "link"
        || prevParts.inside[0]!.docStart !== normFrom
        || prevParts.inside[0]!.docEnd !== normTo
      ) {
        return { error: "当前选区不是生效的 Markdown 链接", ok: false };
      }
    } else if (prevParts.inside.some((link) => link.kind === "link" || link.kind === "externalImage")) {
      return { error: "不能在已有链接外层嵌套链接", ok: false };
    }

    if (nextParts.inside.length !== 1) {
      return { error: "当前位置无法生成生效的 Markdown 链接", ok: false };
    }
    const inserted = nextParts.inside[0]!;
    const expectedLinkStart = linkStartOffset ?? normFrom;
    const expectedLinkEnd = linkEndOffset ?? normReplacementEnd;
    if (
      inserted.kind !== "link"
      || inserted.href !== mode.expectedHref
      || inserted.docStart !== expectedLinkStart
      || inserted.docEnd !== expectedLinkEnd
      || (mode.existing && inserted.slotKey !== prevParts.inside[0]!.slotKey)
    ) {
      return { error: "当前位置无法生成生效的 Markdown 链接", ok: false };
    }

    const prevSlot = findSlotContainingRange(prevInv.slots, normFrom, normTo);
    const nextSlot = findSlotContainingRange(nextInv.slots, expectedLinkStart, expectedLinkEnd);
    if (!nextSlot) {
      return { error: "当前位置无法生成生效的 Markdown 链接", ok: false };
    }

    if (mode.isEmptySelection) {
      let removedChildren: OrfInlineMarkdownNode[] | null = null;
      const nextSemantic = parseInlineInternal(nextSlot.text, {
        allowLinks: true,
        baseDepth: 0,
        semanticTransform: {
          linkTransform: {
            docEnd: expectedLinkEnd,
            docStart: expectedLinkStart,
            mode: "remove",
            onRemovedChildren: (children) => {
              removedChildren = children;
            },
          },
          slot: nextSlot,
        },
      });
      if (!removedChildren || !deepEqualInlineNodes(removedChildren, [{ kind: "text", text: mode.expectedHref }])) {
        return { error: "当前位置无法无损插入链接", ok: false };
      }
      if (prevSlot) {
        const prevSemantic = parseInlineInternal(prevSlot.text, { allowLinks: true, baseDepth: 0 });
        if (!deepEqualInlineNodes(prevSemantic, nextSemantic)) {
          return { error: "当前位置添加链接会改变原有格式或可见文本", ok: false };
        }
      } else if (nextSemantic.length > 0) {
        return { error: "当前位置无法无损插入链接", ok: false };
      }
      return { ok: true };
    }

    if (!prevSlot) {
      return { error: "当前位置无法生成生效的 Markdown 链接", ok: false };
    }
    const prevSemantic = parseInlineInternal(prevSlot.text, {
      allowLinks: true,
      baseDepth: 0,
      semanticTransform: mode.existing
        ? { linkTransform: { docEnd: normTo, docStart: normFrom, mode: "unwrap" }, slot: prevSlot }
        : { slot: prevSlot, unwrapAutolinkDocRange: { docEnd: normTo, docStart: normFrom } },
    });
    const nextSemantic = parseInlineInternal(nextSlot.text, {
      allowLinks: true,
      baseDepth: 0,
      semanticTransform: {
        linkTransform: { docEnd: expectedLinkEnd, docStart: expectedLinkStart, mode: "unwrap" },
        slot: nextSlot,
      },
    });
    if (!deepEqualInlineNodes(prevSemantic, nextSemantic)) {
      return { error: "当前选区无法在不改变原有格式、转义或可见文本的情况下添加链接", ok: false };
    }
    return { ok: true };
  }

  // `mode.kind === "remove"`: require the removed range to be one real link, and verify full slot AST equivalence
  // (allowing naturally restored autolinks strictly inside the unwrapped range, while forbidding neighbor emphasis,
  // escape, code, or link degradation).
  if (
    prevParts.inside.length !== 1
    || prevParts.inside[0]!.kind !== "link"
    || prevParts.inside[0]!.docStart !== normFrom
    || prevParts.inside[0]!.docEnd !== normTo
  ) {
    return { error: "当前选区不是生效的 Markdown 链接", ok: false };
  }
  if (nextParts.inside.some((link) => link.kind !== "autolink")) {
    return { error: "移除链接后选区内产生了意外的链接结构", ok: false };
  }
  const prevSlot = findSlotContainingRange(prevInv.slots, normFrom, normTo);
  const nextSlot = findSlotContainingRange(nextInv.slots, normFrom, normReplacementEnd);
  if (!prevSlot || !nextSlot) {
    return { error: "移除链接不能改变原有行内结构", ok: false };
  }
  const prevSemantic = parseInlineInternal(prevSlot.text, {
    allowLinks: true,
    baseDepth: 0,
    semanticTransform: {
      linkTransform: { docEnd: normTo, docStart: normFrom, mode: "unwrap" },
      slot: prevSlot,
    },
  });
  const nextSemantic = parseInlineInternal(nextSlot.text, {
    allowLinks: true,
    baseDepth: 0,
    semanticTransform: {
      slot: nextSlot,
      unwrapAutolinkDocRange: { docEnd: normReplacementEnd, docStart: normFrom },
    },
  });
  if (!deepEqualInlineNodes(prevSemantic, nextSemantic)) {
    return { error: "移除链接会改变相邻强调、转义或可见文本语义", ok: false };
  }
  return { ok: true };
}

export type PortableMarkdownReplacement =
  | { end: number; kind: "autolink"; start: number; text: string }
  | {
    end: number;
    kind: "attachment";
    needSpaceAfterIfAsciiEnd: boolean;
    needSpaceBeforeIfAsciiStart: boolean;
    reference: OrfAttachmentReference;
    start: number;
  }
  | {
    end: number;
    kind: "mention";
    needSpaceAfterIfAsciiEnd: boolean;
    needSpaceBeforeIfAsciiStart: boolean;
    reference: OrfMentionReference;
    start: number;
  };

// Single source-range projection collector for portable Markdown / clipboard HTML:
// identifies non-code business tokens (for literal escaping + emphasis-boundary protection)
// and bare autolinks adjacent to business tokens on either side (even across closing delimiters/punctuation).
export function collectPortableMarkdownReplacements(normalizedMarkdown: string): PortableMarkdownReplacement[] {
  if (!normalizedMarkdown.includes("@[") && !normalizedMarkdown.includes("![")) return [];

  const structure = parseOrfMarkdownDocumentStructure(normalizedMarkdown);
  const replacements: PortableMarkdownReplacement[] = [];

  for (const slot of structure.slots) {
    if (!slot.text.includes("@[") && !slot.text.includes("![")) continue;
    const events: InlineSpanEvent[] = [];
    parseInlineInternal(slot.text, {
      allowLinks: true,
      baseDepth: 0,
      onSpan: (event) => {
        if (event.kind !== "emphasisPair" && event.kind !== "code" && event.kind !== "hardBreak") {
          events.push(event);
        }
      },
    });

    for (let i = 0; i < events.length; i += 1) {
      const current = events[i]!;
      if (current.kind === "mention" || current.kind === "attachment") {
        const prev = i > 0 ? events[i - 1] : undefined;
        const next = i + 1 < events.length ? events[i + 1] : undefined;
        const needSpaceBeforeIfAsciiStart =
          prev !== undefined && prev.kind === "emphasisClose" && prev.end === current.start;
        const needSpaceAfterIfAsciiEnd =
          next !== undefined && next.kind === "emphasisOpen" && current.end === next.start;
        const { docEnd, docStart } = mapSlotRangeToDoc(slot, current.start, current.end);
        if (current.kind === "mention") {
          replacements.push({
            end: docEnd,
            kind: "mention",
            needSpaceAfterIfAsciiEnd,
            needSpaceBeforeIfAsciiStart,
            reference: current.reference,
            start: docStart,
          });
        } else {
          replacements.push({
            end: docEnd,
            kind: "attachment",
            needSpaceAfterIfAsciiEnd,
            needSpaceBeforeIfAsciiStart,
            reference: current.reference,
            start: docStart,
          });
        }
        continue;
      }

      if (current.kind === "autolink" && current.text) {
        const prev = i > 0 ? events[i - 1] : undefined;
        // Skip over any closing emphasis delimiters immediately following the autolink to check
        // whether a right-side business token sits without a hard URL stop (`**https://a/**@[张](...)`).
        let nextIdx = i + 1;
        while (nextIdx < events.length && events[nextIdx]!.kind === "emphasisClose") {
          nextIdx += 1;
        }
        const next = nextIdx < events.length ? events[nextIdx] : undefined;
        const adjacentLeft =
          prev !== undefined
          && (prev.kind === "mention" || prev.kind === "attachment")
          && prev.end === current.start;
        const rightGap =
          next !== undefined && (next.kind === "mention" || next.kind === "attachment") && next.start >= current.end
            ? slot.text.slice(current.end, next.start)
            : null;
        const adjacentRight =
          rightGap !== null
          && !/[\s<>]/.test(rightGap)
          && !cjkOrFullwidthUrlStopPattern.test(rightGap);
        if (adjacentLeft || adjacentRight) {
          const { docEnd, docStart } = mapSlotRangeToDoc(slot, current.start, current.end);
          replacements.push({ end: docEnd, kind: "autolink", start: docStart, text: current.text });
        }
      }
    }
  }

  replacements.sort((a, b) => a.start - b.start || a.end - b.end);
  return replacements;
}

function isSoleInterParagraphBlankLine(normalizedMarkdown: string, offset: number) {
  if (!isBlankLineAtOffset(normalizedMarkdown, offset)) return false;
  let lineStart = offset;
  while (lineStart > 0 && normalizedMarkdown[lineStart - 1] !== "\n") lineStart -= 1;
  let lineEnd = offset;
  while (lineEnd < normalizedMarkdown.length && normalizedMarkdown[lineEnd] !== "\n") lineEnd += 1;
  if (lineStart === 0 || lineEnd >= normalizedMarkdown.length) return false;

  // Check whether the line immediately before and immediately after this blank line are both non-blank.
  let prevStart = lineStart - 1;
  while (prevStart > 0 && normalizedMarkdown[prevStart - 1] !== "\n") prevStart -= 1;
  let nextEnd = lineEnd + 1;
  while (nextEnd < normalizedMarkdown.length && normalizedMarkdown[nextEnd] !== "\n") nextEnd += 1;
  return (
    normalizedMarkdown.slice(prevStart, lineStart - 1).trim().length > 0
    && normalizedMarkdown.slice(lineEnd + 1, nextEnd).trim().length > 0
  );
}

function escapePassiveInlineMarkdownInSelection(
  selected: string,
  normFrom: number,
  expectedPairs: readonly DocumentEmphasisPairEntry[],
  expectedCodes: readonly DocumentRangeEntry[],
  expectedHardBreaks: readonly DocumentRangeEntry[],
  expectedAutolinks: readonly DocumentLinkEntry[],
  isTableSlot: boolean,
) {
  const activeMask = new Uint8Array(selected.length);
  const autolinkMask = new Uint8Array(selected.length);
  const markRange = (mask: Uint8Array, docStart: number, docEnd: number) => {
    const start = Math.max(0, docStart - normFrom);
    const end = Math.min(selected.length, docEnd - normFrom);
    for (let i = start; i < end; i += 1) mask[i] = 1;
  };
  for (const pair of expectedPairs) {
    markRange(activeMask, pair.openStart, pair.openEnd);
    markRange(activeMask, pair.closeStart, pair.closeEnd);
  }
  for (const item of expectedCodes) markRange(activeMask, item.docStart, item.docEnd);
  for (const item of expectedHardBreaks) markRange(activeMask, item.docStart, item.docEnd);
  for (const item of expectedAutolinks) markRange(autolinkMask, item.docStart, item.docEnd);

  let output = "";
  for (let idx = 0; idx < selected.length; idx += 1) {
    if (activeMask[idx]) {
      output += selected[idx]!;
      continue;
    }
    const ch = selected[idx]!;
    if (ch === "\\") {
      if (autolinkMask[idx] && !(isTableSlot && selected[idx + 1] === "|")) {
        // Inside bare autolinks (`https://...`), `\` is literal text rather than an escape introducer,
        // except `\|` inside a table cell where `\|` is the cell-level pipe escape.
        output += "\\\\";
        continue;
      }
      if (idx + 1 < selected.length) {
        output += `${ch}${selected[idx + 1]}`;
        idx += 1;
        continue;
      }
    }
    if (ch === "*" || ch === "_" || ch === "~" || ch === "`" || ch === "[" || ch === "]") {
      output += `\\${ch}`;
      continue;
    }
    if (ch === "<") {
      explicitHardBreakStickyPattern.lastIndex = idx;
      if (explicitHardBreakStickyPattern.exec(selected)) {
        output += "\\<";
        continue;
      }
    }
    output += ch;
  }
  return isEscapedOrfMarkdownToken(`${output}]`, output.length) ? `${output}\\` : output;
}

// Computes candidate protected label (using the ALREADY collected `prevInv` spans — zero duplicate parsing!)
// whenever the naive bracket-escaped label fails full-AST semantic equivalence (e.g. `sk*xxx*ddd` selecting `*xxx*`,
// `2*3和*重点*` selecting `*3和*重点*`, or wrapping a bare autolink containing `_`).
function buildProtectedDocumentLinkLabel(
  prevInv: DocumentLinkInventory,
  normFrom: number,
  normTo: number,
  selected: string,
): { error: string; ok: false } | { labelRaw?: string; ok: true } {
  const slot = findSlotContainingRange(prevInv.slots, normFrom, normTo);
  if (!slot) return { ok: true };

  const slotCodes = prevInv.codes.filter((item) => item.slotKey === slot.slotKey);
  const slotHardBreaks = prevInv.hardBreaks.filter((item) => item.slotKey === slot.slotKey);
  const slotPairs = prevInv.emphasisPairs.filter((item) => item.slotKey === slot.slotKey);

  for (const code of slotCodes) {
    if (code.docStart < normTo && code.docEnd > normFrom && !(code.docStart >= normFrom && code.docEnd <= normTo)) {
      return { error: "不能只选中行内代码的一部分添加链接", ok: false };
    }
  }
  for (const hb of slotHardBreaks) {
    if (hb.docStart < normTo && hb.docEnd > normFrom && !(hb.docStart >= normFrom && hb.docEnd <= normTo)) {
      return { error: "不能只选中换行标记的一部分添加链接", ok: false };
    }
  }
  for (const pair of slotPairs) {
    const openTouches = pair.openStart < normTo && pair.openEnd > normFrom;
    const closeTouches = pair.closeStart < normTo && pair.closeEnd > normFrom;
    const completelyInside = pair.openStart >= normFrom && pair.closeEnd <= normTo;
    if ((openTouches || closeTouches) && !completelyInside) {
      return { error: "不能只选中强调语法的一部分添加链接", ok: false };
    }
  }

  const exactAutolink = prevInv.links.some(
    (item) => item.kind === "autolink" && item.docStart === normFrom && item.docEnd === normTo,
  );
  if (exactAutolink) {
    return { labelRaw: escapeOrfMarkdownLiteralText(selected), ok: true };
  }

  const expectedPairs = slotPairs.filter((pair) => pair.openStart >= normFrom && pair.closeEnd <= normTo);
  const expectedCodes = slotCodes.filter((item) => item.docStart >= normFrom && item.docEnd <= normTo);
  const expectedHardBreaks = slotHardBreaks.filter((item) => item.docStart >= normFrom && item.docEnd <= normTo);
  const expectedAutolinks = prevInv.links.filter(
    (item) => item.slotKey === slot.slotKey && item.kind === "autolink" && item.docStart >= normFrom && item.docEnd <= normTo,
  );
  return {
    labelRaw: escapePassiveInlineMarkdownInSelection(
      selected,
      normFrom,
      expectedPairs,
      expectedCodes,
      expectedHardBreaks,
      expectedAutolinks,
      /(?:^|:)table:/.test(slot.slotKey),
    ),
    ok: true,
  };
}

export function applyOrfMarkdownLinkInDocument(
  markdown: string,
  range: { from: number; to: number },
  rawHref: string,
): DocumentLinkEditResult {
  const resolved = resolveOrfMarkdownLinkSelection(markdown, range);
  if (!resolved.ok) return resolved;
  const { existing, from, selected, to } = resolved;

  if (selectionIntersectsBusinessToken(markdown, from, to)) {
    return { error: "不能在成员提及或附件内添加、修改或移除链接", ok: false };
  }

  const hasCr = markdown.includes("\r");
  const normPrev = hasCr ? markdown.replace(/\r\n?/g, "\n") : markdown;
  const normFrom = hasCr ? normalizeCrLfOffset(markdown, from) : from;
  const normTo = hasCr ? normalizeCrLfOffset(markdown, to) : to;
  const prevInv = collectDocumentLinkInventory(normPrev);

  const allowInsertedParagraph = from === to && isBlankLineAtOffset(normPrev, normFrom);
  // When inserting into the sole blank separator line between two paragraphs (`"甲\n\n乙"` at offset 2),
  // preserve both paragraph breaks by wrapping the inserted link in blank-line separators.
  const padParagraphSeparators = allowInsertedParagraph && isSoleInterParagraphBlankLine(normPrev, normFrom);
  const lineEnding = markdown.includes("\r\n") ? "\r\n" : "\n";

  const tryApplyCandidate = (labelRawOverride?: string): DocumentLinkEditResult => {
    const applied = buildOrfMarkdownLinkResult(selected, rawHref, labelRawOverride);
    if (!applied.ok) return applied;

    const reparsed = parseOrfMarkdownLinkToken(applied.token);
    if (!reparsed) {
      return { error: "当前选区无法生成合法的 Markdown 链接", ok: false };
    }

    const replacement = padParagraphSeparators ? `${lineEnding}${applied.token}${lineEnding}` : applied.token;
    const normReplacementLength = padParagraphSeparators ? applied.token.length + 2 : applied.token.length;
    const nextMarkdown = `${markdown.slice(0, from)}${replacement}${markdown.slice(to)}`;
    if (!sameStringSequence(orderedBusinessRefKeys(markdown), orderedBusinessRefKeys(nextMarkdown))) {
      return { error: "链接编辑不能改变正文中的成员提及或附件引用", ok: false };
    }

    const validation = validateDocumentLinkEdit({
      allowInsertedParagraph,
      from,
      linkEndOffset: padParagraphSeparators ? normFrom + 1 + applied.token.length : undefined,
      linkStartOffset: padParagraphSeparators ? normFrom + 1 : undefined,
      markdown,
      mode: {
        existing: existing !== null,
        expectedHref: reparsed.href,
        isEmptySelection: from === to,
        kind: "apply",
      },
      nextMarkdown,
      prevInv,
      replacementLength: normReplacementLength,
      to,
    });
    if (!validation.ok) {
      return { error: validation.error ?? "当前位置无法生成生效的 Markdown 链接", ok: false };
    }

    const linkSelectionFrom = padParagraphSeparators ? from + lineEnding.length : from;
    return {
      markdown: nextMarkdown,
      ok: true,
      selection: { from: linkSelectionFrom, to: linkSelectionFrom + applied.token.length },
    };
  };

  // First try the clean standard label; if full-AST semantic validation rejects it for a non-empty non-existing
  // selection (e.g. literal `*xxx*` inside `sk*xxx*ddd`, `2*3和*重点*`, or bare URL with `_`), retry once with
  // passive delimiters escaped from the already-parsed `prevInv` spans.
  const primary = tryApplyCandidate();
  if (primary.ok || existing || selected.length === 0) return primary;

  const protectedCandidate = buildProtectedDocumentLinkLabel(prevInv, normFrom, normTo, selected);
  if (!protectedCandidate.ok) return protectedCandidate;
  if (protectedCandidate.labelRaw === undefined) return primary;

  const fallback = tryApplyCandidate(protectedCandidate.labelRaw);
  return fallback.ok ? fallback : primary;
}

export function removeOrfMarkdownLinkInDocument(
  markdown: string,
  range: { from: number; to: number },
): DocumentLinkEditResult {
  const resolved = resolveOrfMarkdownLinkSelection(markdown, range);
  if (!resolved.ok) return resolved;
  const { existing, from, selected, to } = resolved;

  if (selectionIntersectsBusinessToken(markdown, from, to)) {
    return { error: "不能在成员提及或附件内添加、修改或移除链接", ok: false };
  }

  if (!existing) {
    return { error: "当前选区不是生效的 Markdown 链接", ok: false };
  }

  const hasCr = markdown.includes("\r");
  const normPrev = hasCr ? markdown.replace(/\r\n?/g, "\n") : markdown;
  const normFrom = hasCr ? normalizeCrLfOffset(markdown, from) : from;
  const normTo = hasCr ? normalizeCrLfOffset(markdown, to) : to;
  const prevInv = collectDocumentLinkInventory(normPrev);
  const prevSlot = findSlotContainingRange(prevInv.slots, normFrom, normTo);
  const isTableSlot = prevSlot !== undefined && /(?:^|:)table:/.test(prevSlot.slotKey);

  const unwrapped = removeOrfMarkdownLinkInternal(selected, !isTableSlot);
  const nextMarkdown = `${markdown.slice(0, from)}${unwrapped}${markdown.slice(to)}`;
  if (!sameStringSequence(orderedBusinessRefKeys(markdown), orderedBusinessRefKeys(nextMarkdown))) {
    return { error: "移除链接不能改变正文中的成员提及或附件引用", ok: false };
  }
  const validation = validateDocumentLinkEdit({
    allowInsertedParagraph: false,
    from,
    markdown,
    mode: { kind: "remove" },
    nextMarkdown,
    prevInv,
    replacementLength: unwrapped.length,
    to,
  });
  if (!validation.ok) {
    return { error: validation.error ?? "当前选区不是生效的 Markdown 链接", ok: false };
  }

  return {
    markdown: nextMarkdown,
    ok: true,
    selection: { from, to: from + unwrapped.length },
  };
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
function classifyDelimiterRun(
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

// Pure fixed-bucket O(1) opener query index (28 fixed buckets separating non-glob, spaced dot prefix,
// slash prefix, and other glob prefixes so an ineligible glob opener at bucket top never shadows an
// earlier eligible opener, with O(1) non-whitespace run skip pointers inside slash buckets).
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
    options: {
      allowGlobOpeners?: boolean;
      allowSamePathSlashPrefix?: boolean;
      allowSpacedDoubleStarPrefixOnly?: boolean;
      exactLength?: boolean;
      preferNearestOverGlob?: boolean;
      preferredOnly?: boolean;
    } = {},
  ): { bucket: OpenerBucket; entryIndex: number } | null {
    const closerOrigMod3 = closer.originalLength % 3;
    const preferredOnly = options.preferredOnly ?? false;
    const allowGlobOpeners = options.allowGlobOpeners ?? (closer.globRole === "none");
    const allowSamePathSlashPrefix = options.allowSamePathSlashPrefix ?? false;
    const allowSpacedDoubleStarPrefixOnly = options.allowSpacedDoubleStarPrefixOnly ?? false;
    const exactLength = options.exactLength ?? false;
    const preferNearestOverGlob = options.preferNearestOverGlob ?? false;

    let bestTier = 5;
    let bestTokenIndex = -1;
    let bestResult: { bucket: OpenerBucket; entryIndex: number } | null = null;

    for (const bucket of this.bucketsByChar[closer.char]) {
      const entries = bucket.entries;
      if (entries.length === 0) continue;
      if (exactLength && bucket.length !== closer.length) continue;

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

// Dual-pass O(n) pre-pass backed by the shared fixed-bucket `OpenerBucketIndex`:
// 1. Forward pass identifies tight zero-space glob-closed openers (`**目录/**`, `**文件**.PDF`) with full
//    cross-length (`***`), mod-3, and arbitrary-chain prefix parity.
// 2. Backward pass lets all `**` prefix openers consume their rightward closer (matching Pass 3) and
//    classifies which dual non-glob delimiters fail to pair as an opener to their right.
function computeUnmatchedAsOpenerTokens(
  group: readonly DelimiterEntry[],
  simIndex: OpenerBucketIndex,
): { unmatchedForCrossGlob: Set<number>; unmatchedForPrefix: Set<number> } {
  const unmatchedForPrefix = new Set<number>();
  const unmatchedForCrossGlob = new Set<number>();

  const nextSameCharIdx = new Int32Array(group.length).fill(-1);
  const nextSeenByChar: Record<DelimiterChar, number> = { "*": -1, _: -1, "~": -1 };
  for (let k = group.length - 1; k >= 0; k -= 1) {
    const ch = group[k]!.char;
    nextSameCharIdx[k] = nextSeenByChar[ch];
    nextSeenByChar[ch] = k;
  }

  const isTightGlobCloserEntry = (entry: DelimiterEntry) =>
    entry.globRole !== "none" && entry.canClose && (entry.globRole === "trailingPath" || (!entry.isSlashPrefix && entry.length === 2));

  const tightGlobCloserOf = new Int32Array(group.length).fill(-1);
  const topLevelPrefixOpened = new Uint8Array(group.length);
  const lastSameCharIdx: Record<DelimiterChar, number> = { "*": -1, _: -1, "~": -1 };
  const activeOpenerCopyByIdx = new Array<DelimiterEntry | null>(group.length).fill(null);
  simIndex.clear();
  for (let k = 0; k < group.length; k += 1) {
    const e = group[k]!;
    if (e.length <= 0) continue;
    const prevIdx = lastSameCharIdx[e.char];

    if (e.globRole !== "none") {
      if (isTightGlobCloserEntry(e) && prevIdx >= 0) {
        const prevCopy = activeOpenerCopyByIdx[prevIdx];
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
            prevCopy.length = 0;
            activeOpenerCopyByIdx[prevIdx] = null;
            tightGlobCloserOf[prevIdx] = k;
            lastSameCharIdx[e.char] = k;
            continue;
          }
        }
      }
      if (e.globRole === "prefix" && e.canOpen && e.length === 2 && !simIndex.hasActiveOpener(e.char)) {
        const nextIdx = nextSameCharIdx[k]!;
        const nextEntry = nextIdx >= 0 ? group[nextIdx] : undefined;
        let shouldPushPrefix = e.isSpacedDoubleStarPrefix;
        if (!shouldPushPrefix && nextEntry && nextEntry.globRole === "none" && nextEntry.canClose && canPrefixReserveDualCloser(e, nextEntry)) {
          const next2Idx = nextSameCharIdx[nextIdx]!;
          const next2 = next2Idx >= 0 ? group[next2Idx] : undefined;
          const immediatelyTightGlob =
            next2 !== undefined
            && (next2.globRole === "trailingPath" || (isTightGlobCloserEntry(next2) && nextSameCharIdx[next2Idx]! < 0))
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
      lastSameCharIdx[e.char] = k;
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
        const useDelims: 1 | 2 = copy.char === "~" ? 2 : op.length >= 2 && copy.length >= 2 ? 2 : 1;
        simIndex.popAfter(op.tokenIndex);
        simIndex.popTop(match.bucket);
        op.length -= useDelims;
        copy.length -= useDelims;
        if (op.length > 0) simIndex.push(op);
      }
    }
    if (copy.length > 0 && copy.canOpen && !copy.isUrlTrailingCloser) {
      simIndex.push(copy);
      activeOpenerCopyByIdx[k] = copy;
    }
    lastSameCharIdx[e.char] = k;
  }

  simIndex.clear();
  const openedPrefixTokens = new Set<number>();

  const makeMirroredEntry = (entry: DelimiterEntry, asNonGlob = false): DelimiterEntry => ({
    ...entry,
    canClose: entry.canOpen,
    canOpen: entry.canClose,
    globRole: asNonGlob ? "none" : entry.globRole,
    meaningfulCountAtToken: -entry.meaningfulCountBefore,
    meaningfulCountBefore: -entry.meaningfulCountAtToken,
    requiresDoubleMatch: false,
    tokenIndex: -entry.tokenIndex,
  });

  for (let k = group.length - 1; k >= 0; k -= 1) {
    const e = group[k]!;
    if (e.length <= 0) continue;

    if (e.globRole !== "none") {
      // Top-level `**` prefix openers identified in the forward pass (plus dual-flanking prefixes
      // such as `~~**.NET 项目**~~`) consume their own right-side closer, while nested bare-space
      // prefix literals like `**保留 **/index.ts 文件**` do not steal the outer closer.
      if (e.globRole === "prefix" && (topLevelPrefixOpened[k] || (e.canOpen && e.canClose && e.length === 2))) {
        const copy = makeMirroredEntry(e, true);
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
        simIndex.push(makeMirroredEntry(e, true));
      }
      continue;
    }

    const tightCloserIdx = tightGlobCloserOf[k]!;
    if (tightCloserIdx >= 0 && !openedPrefixTokens.has(group[tightCloserIdx]!.tokenIndex)) {
      // Consumed cleanly as the opener of its immediately following tight zero-space glob closer.
      continue;
    }

    const copy = makeMirroredEntry(e, true);
    const originalLen = copy.length;
    let matchedAny = false;
    let matchedRealCloser = false;
    if (e.canOpen) {
      while (copy.length > 0) {
        const match = simIndex.findBest(copy, copy.meaningfulCountBefore, {
          allowGlobOpeners: false,
          preferredOnly: true,
        });
        if (!match) break;
        const rightCloser = match.bucket.entries[match.entryIndex]!;
        const useDelims: 1 | 2 = e.char === "~" ? 2 : rightCloser.length >= 2 && copy.length >= 2 ? 2 : 1;
        simIndex.popAfter(rightCloser.tokenIndex);
        simIndex.popTop(match.bucket);
        rightCloser.length -= useDelims;
        copy.length -= useDelims;
        matchedAny = true;
        if (!rightCloser.isUrlTrailingCloser) matchedRealCloser = true;
        if (rightCloser.length > 0) simIndex.push(rightCloser);
      }
    }

    if (e.canOpen && e.canClose) {
      if (copy.length === originalLen) {
        unmatchedForPrefix.add(e.tokenIndex);
        unmatchedForCrossGlob.add(e.tokenIndex);
      } else if (matchedAny && !matchedRealCloser) {
        unmatchedForCrossGlob.add(e.tokenIndex);
      }
    }

    if (copy.length > 0 && e.canClose) {
      simIndex.push(copy);
    }
  }

  simIndex.clear();
  return { unmatchedForCrossGlob, unmatchedForPrefix };
}

// Phase 2: Single-owner span-scoped line delimiter resolver (shared across the entire inline pipeline).
// Every matched pair `(opener, closer)` moves remaining entries strictly inside `(opener, closer)` into a fresh
// nested `spanId` in O(1) amortized time via `liveBetweenStack`, preventing crossing pairs while allowing valid nesting.
function resolveLineDelimiters(
  lineDelims: readonly DelimiterEntry[],
  getIndex: () => OpenerBucketIndex,
  getSimIndex: () => OpenerBucketIndex,
  openWraps: Map<number, WrapRecord[]>,
  closeCounts: Map<number, number>,
  closerMatchedOpeners?: Map<number, number[]>,
) {
  if (lineDelims.length < 2) return;
  const index = getIndex();
  let nextSpanId = 1;

  const pairCloser = (
    closer: DelimiterEntry,
    liveBetweenStack: DelimiterEntry[],
    options: {
      allowGlobOpeners?: boolean;
      allowSamePathSlashPrefix?: boolean;
      allowSpacedDoubleStarPrefixOnly?: boolean;
      exactLength?: boolean;
      preferNearestOverGlob?: boolean;
      preferredOnly?: boolean;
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

  const reservedPrefixCloserTokens = new Set<number>();

  // Pass 1: Local clean non-glob pairs, source-ordered URL trailing closers, and tight zero-space glob-closed spans
  // (`**目录/**`, `*目录/*`, `**文件**.PDF`, `**文件**.tar.gz`).
  forEachAliveSpanGroup((group) => {
    const groupSpanId = group[0]!.spanId;
    const { unmatchedForCrossGlob, unmatchedForPrefix } = computeUnmatchedAsOpenerTokens(group, getSimIndex());
    index.clear();
    const liveBetween: DelimiterEntry[] = [];
    const lastGlobCloserEntryByChar: Record<DelimiterChar, DelimiterEntry | null> = { "*": null, _: null, "~": null };
    const lastDelimTokenByChar: Record<DelimiterChar, number> = { "*": -1, _: -1, "~": -1 };
    const activePrefixByLen: { 1: { entry: DelimiterEntry; groupIdx: number } | null; 2: { entry: DelimiterEntry; groupIdx: number } | null } = {
      1: null,
      2: null,
    };

    const getLastGlobCloserToken = (char: DelimiterChar) => {
      const entry = lastGlobCloserEntryByChar[char];
      if (!entry || entry.spanId !== groupSpanId) {
        lastGlobCloserEntryByChar[char] = null;
        return -1;
      }
      return entry.tokenIndex;
    };

    const getAlivePrefix = (len: 1 | 2) => {
      const active = activePrefixByLen[len];
      if (!active || active.entry.spanId !== groupSpanId) {
        activePrefixByLen[len] = null;
        return null;
      }
      return active;
    };

    const getMatchingPrefix = (entry: DelimiterEntry) => {
      if (entry.char !== "*") return null;
      if (entry.length === 2) return getAlivePrefix(2);
      if (entry.length === 1) return getAlivePrefix(1);
      if (entry.length === 3) {
        const p1 = getAlivePrefix(1);
        const p2 = getAlivePrefix(2);
        if (p1 && p2) return p1.groupIdx > p2.groupIdx ? p1 : p2;
        return p2 ?? p1;
      }
      return null;
    };

    const clearPrefixLen = (len: 1 | 2) => {
      activePrefixByLen[len] = null;
    };

    for (let i = 0; i < group.length; i += 1) {
      const entry = group[i]!;
      if (entry.length <= 0) continue;

      if (entry.globRole !== "none") {
        // Tight zero-space glob-closed span (`**目录/**`, `*目录/*`, `**文件**.PDF`, `**文件**.tar.gz`):
        // closes immediately iff its non-glob opener is the immediately preceding delimiter of the same char with zero spaces.
        if (entry.canClose && (entry.globRole === "trailingPath" || (!entry.isSlashPrefix && entry.length === 2))) {
          const prevDelimToken = lastDelimTokenByChar[entry.char];
          if (prevDelimToken >= 0) {
            pairCloser(entry, liveBetween, {
              allowGlobOpeners: false,
              exactLength: true,
              requireOpenerCheck: (opener, closerEntry) => (
                opener.tokenIndex === prevDelimToken
                && opener.whitespaceCountAtToken === closerEntry.whitespaceCountAtToken
              ),
            });
          }
        }
        if (entry.length > 0) {
          liveBetween.push(entry);
          if (entry.canClose) lastGlobCloserEntryByChar[entry.char] = entry;
          if (entry.globRole === "prefix" && entry.canOpen && (entry.length === 1 || entry.length === 2)) {
            activePrefixByLen[entry.length] = { entry, groupIdx: i };
          }
          lastDelimTokenByChar[entry.char] = entry.tokenIndex;
        }
        continue;
      }

      if (entry.isUrlTrailingCloser) {
        const matchingPrefix = getMatchingPrefix(entry);
        const lastPrefixToken = matchingPrefix ? matchingPrefix.entry.tokenIndex : -1;
        if (entry.canClose) {
          const best = index.findBest(entry, entry.meaningfulCountBefore, {
            allowGlobOpeners: false,
            preferredOnly: true,
          });
          if (best) {
            const topOpener = best.bucket.entries[best.entryIndex]!;
            const crossesSpacedPrefix =
              Boolean(matchingPrefix?.entry.isSpacedDoubleStarPrefix)
              && topOpener.tokenIndex < lastPrefixToken;
            if (!crossesSpacedPrefix) {
              pairCloser(entry, liveBetween, {
                allowGlobOpeners: false,
                preferredOnly: true,
                requireOpenerCheck: (opener) => (
                  !matchingPrefix?.entry.isSpacedDoubleStarPrefix || opener.tokenIndex > lastPrefixToken
                ),
              });
            }
          }
        }
        if (entry.length > 0) {
          liveBetween.push(entry);
          // An unmatched URL closer after an eligible double-star prefix (`**.NET 文档 https://a/x**，请**回复**`,
          // `**/api/users 配置 https://a/x**，请**回复**`) will settle that prefix in Pass 4B.
          if (
            matchingPrefix
            && entry.length >= 2
            && isEligibleUrlPrefixOpener(matchingPrefix.entry, entry.nonWhitespaceRunCountAtToken)
          ) {
            clearPrefixLen(2);
          }
        }
        lastDelimTokenByChar[entry.char] = entry.tokenIndex;
        continue;
      }

      const lastGlobCloserToken = getLastGlobCloserToken(entry.char);
      const matchingPrefix = getMatchingPrefix(entry);
      const lastPrefixToken = matchingPrefix ? matchingPrefix.entry.tokenIndex : -1;

      if (entry.canClose) {
        const best = index.findBest(entry, entry.meaningfulCountBefore, {
          allowGlobOpeners: false,
          preferredOnly: true,
        });
        if (best) {
          const topOpener = best.bucket.entries[best.entryIndex]!;
          const crossesGlobCloser = topOpener.tokenIndex < lastGlobCloserToken;
          const crossesSpacedPrefix =
            Boolean(matchingPrefix?.entry.isSpacedDoubleStarPrefix)
            && topOpener.tokenIndex < lastPrefixToken;
          if (!crossesSpacedPrefix && (!crossesGlobCloser || !entry.canOpen)) {
            pairCloser(entry, liveBetween, {
              allowGlobOpeners: false,
              preferredOnly: true,
              requireOpenerCheck: (opener) => (
                (!entry.canOpen || opener.tokenIndex > lastGlobCloserToken)
                && (!matchingPrefix?.entry.isSpacedDoubleStarPrefix || opener.tokenIndex > lastPrefixToken)
              ),
            });
          } else if (
            crossesSpacedPrefix
            && entry.canOpen
            && matchingPrefix
            && unmatchedForPrefix.has(entry.tokenIndex)
            && canPrefixReserveDualCloser(matchingPrefix.entry, entry)
          ) {
            reservedPrefixCloserTokens.add(entry.tokenIndex);
            liveBetween.push(entry);
            clearPrefixLen(matchingPrefix.entry.length as 1 | 2);
            lastDelimTokenByChar[entry.char] = entry.tokenIndex;
            continue;
          } else if (!crossesSpacedPrefix && crossesGlobCloser && entry.canOpen && unmatchedForCrossGlob.has(entry.tokenIndex)) {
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
          && unmatchedForPrefix.has(entry.tokenIndex)
          && canPrefixReserveDualCloser(matchingPrefix.entry, entry)
        ) {
          reservedPrefixCloserTokens.add(entry.tokenIndex);
          liveBetween.push(entry);
          clearPrefixLen(matchingPrefix.entry.length as 1 | 2);
          lastDelimTokenByChar[entry.char] = entry.tokenIndex;
          continue;
        }
      }

      if (entry.length > 0) {
        liveBetween.push(entry);
        if (entry.canOpen) {
          index.push(entry);
        } else if (entry.canClose && matchingPrefix) {
          // An unmatched pure closer after an alive `prefix` (`**.NET 项目**，请**回复**`) will close it in Pass 3.
          clearPrefixLen(matchingPrefix.entry.length as 1 | 2);
        }
        lastDelimTokenByChar[entry.char] = entry.tokenIndex;
      }
    }
  });

  const runSpanPass = (
    shouldPushOpener: (entry: DelimiterEntry) => boolean,
    shouldClose: (entry: DelimiterEntry) => boolean,
    matchOptions: {
      allowGlobOpeners?: boolean;
      allowSamePathSlashPrefix?: boolean;
      allowSpacedDoubleStarPrefixOnly?: boolean;
      exactLength?: boolean;
      preferNearestOverGlob?: boolean;
      preferredOnly?: boolean;
    },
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

function startsAutolinkSchemeAt(input: string, index: number) {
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
//   reversible `isUrlTrailingCloser` tokens so `resolveLineDelimiters` makes 100% of pairing decisions.
function scanAutolinkAt(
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
      ch === "<"
      || ch === ">"
      || isWhitespaceChar(ch)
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

type ActiveFrame =
  | { kind: EmphasisKind; literal: false; openEnd: number; openStart: number }
  | { char: DelimiterChar; literal: true; useDelims: 1 | 2 };

function buildNodesFromTokens(
  tokens: readonly InlineToken[],
  openWraps: ReadonlyMap<number, WrapRecord[]>,
  closeCounts: ReadonlyMap<number, number>,
  baseDepth: number,
  onSpan?: (event: InlineSpanEvent) => void,
  semanticTransform?: SlotSemanticTransform,
): OrfInlineMarkdownNode[] {
  const rootChildren: OrfInlineMarkdownNode[] = [];
  const childrenStack: OrfInlineMarkdownNode[][] = [rootChildren];
  const frames: ActiveFrame[] = [];
  let realDepth = baseDepth;

  const appendNode = (node: OrfInlineMarkdownNode) => {
    const current = childrenStack[childrenStack.length - 1]!;
    if (node.kind === "text") {
      pushTextNode(current, node.text);
      return;
    }
    current.push(node);
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "node") {
      if (onSpan && token.start !== undefined && token.end !== undefined) {
        if (token.node.kind === "mention") {
          onSpan({ end: token.end, kind: "mention", reference: token.node.reference, start: token.start });
        } else if (token.node.kind === "attachment") {
          onSpan({ end: token.end, kind: "attachment", reference: token.node.reference, start: token.start });
        } else if (token.node.kind === "autolink") {
          onSpan({
            end: token.end,
            href: hrefForOrfAutolink(token.node.text) ?? token.node.text,
            kind: "autolink",
            start: token.start,
            text: token.node.text,
          });
        } else if (token.node.kind === "code") {
          onSpan({ end: token.end, kind: "code", start: token.start });
        } else if (token.node.kind === "hardBreak") {
          onSpan({ end: token.end, kind: "hardBreak", start: token.start });
        }
      }
      if (
        semanticTransform?.unwrapAutolinkDocRange
        && token.node.kind === "autolink"
        && token.start !== undefined
        && token.end !== undefined
      ) {
        const mapped = mapSlotRangeToDoc(semanticTransform.slot, token.start, token.end);
        const range = semanticTransform.unwrapAutolinkDocRange;
        if (mapped.docStart >= range.docStart && mapped.docEnd <= range.docEnd) {
          appendNode({ kind: "text", text: token.node.text });
          continue;
        }
      }
      appendNode(token.node);
      continue;
    }

    if (token.kind === "autolinkCandidate") {
      let mergedUrl = token.prefix;
      let consumedThrough = index;
      for (let offset = 1; offset <= token.delimCount; offset += 1) {
        const delimIndex = index + offset;
        const delimToken = tokens[delimIndex];
        if (
          !delimToken
          || delimToken.kind !== "delimiter"
          || (closeCounts.get(delimIndex) ?? 0) > 0
        ) {
          break;
        }
        mergedUrl += delimToken.entry.char.repeat(delimToken.entry.length);
        consumedThrough = delimIndex;
      }

      const allDelimsUntouched = consumedThrough === index + token.delimCount;
      if (allDelimsUntouched && token.cjkTail) {
        mergedUrl += token.cjkTail;
        consumedThrough += 1;
      }

      const { trailingText, url } = splitAutolinkTrailingText(mergedUrl);
      const finalUrl = url && validAutolinkUrlPattern.test(url) && hrefForOrfAutolink(url) ? url : mergedUrl;
      const finalTrailing = finalUrl === url ? trailingText : "";
      if (onSpan) {
        onSpan({
          end: token.start + finalUrl.length,
          href: hrefForOrfAutolink(finalUrl) ?? finalUrl,
          kind: "autolink",
          start: token.start,
          text: finalUrl,
        });
      }
      let emitAsText = false;
      if (semanticTransform?.unwrapAutolinkDocRange) {
        const mapped = mapSlotRangeToDoc(semanticTransform.slot, token.start, token.start + finalUrl.length);
        const range = semanticTransform.unwrapAutolinkDocRange;
        if (mapped.docStart >= range.docStart && mapped.docEnd <= range.docEnd) {
          emitAsText = true;
        }
      }
      appendNode(emitAsText ? { kind: "text", text: finalUrl } : { kind: "autolink", text: finalUrl });
      if (finalTrailing) appendNode({ kind: "text", text: finalTrailing });
      index = consumedThrough;
      continue;
    }

    if (token.kind === "autolinkTail") {
      appendNode({ kind: "text", text: token.text });
      continue;
    }

    if (token.kind === "pendingLink") {
      if (onSpan) {
        onSpan({ end: token.end, href: token.href, kind: "link", start: token.start });
      }
      const children = parseInlineInternal(token.labelRaw, {
        allowLinks: false,
        baseDepth: realDepth + 1,
      });
      if (semanticTransform?.linkTransform) {
        const mapped = mapSlotRangeToDoc(semanticTransform.slot, token.start, token.end);
        const lt = semanticTransform.linkTransform;
        if (mapped.docStart === lt.docStart && mapped.docEnd === lt.docEnd) {
          if (lt.mode === "unwrap") {
            for (const child of children) appendNode(child);
          } else {
            lt.onRemovedChildren?.(children);
          }
          continue;
        }
      }
      appendNode({ kind: "link", href: token.href, children });
      continue;
    }

    if (token.kind === "pendingExternalImage") {
      const alt = unescapeOrfMarkdownPlainText(token.labelRaw);
      const children = token.labelRaw
        ? parseInlineInternal(token.labelRaw, {
          allowLinks: false,
          baseDepth: realDepth + 1,
        })
        : [];
      if (onSpan && children.length > 0) {
        onSpan({ end: token.end, href: token.href, kind: "externalImage", start: token.start });
      }
      appendNode({
        alt,
        children,
        href: token.href,
        kind: "externalImage",
        raw: token.raw,
      });
      continue;
    }

    const closeCount = closeCounts.get(index) ?? 0;
    let closedRealEmphasis = false;
    for (let closeIdx = 0; closeIdx < closeCount; closeIdx += 1) {
      const frame = frames.pop();
      if (!frame) continue;
      if (frame.literal) {
        appendNode({ kind: "text", text: frame.char.repeat(frame.useDelims) });
      } else {
        const children = childrenStack.pop()!;
        realDepth -= 1;
        closedRealEmphasis = true;
        if (onSpan) {
          onSpan({
            closeEnd: token.entry.sourceEnd,
            closeStart: token.entry.sourceStart,
            emphasisKind: frame.kind,
            kind: "emphasisPair",
            openEnd: frame.openEnd,
            openStart: frame.openStart,
          });
        }
        appendNode({ kind: frame.kind, children });
      }
    }
    if (onSpan && closedRealEmphasis) {
      onSpan({ end: token.entry.sourceEnd, kind: "emphasisClose", start: token.entry.sourceStart });
    }

    if (token.entry.length > 0) {
      appendNode({ kind: "text", text: token.entry.char.repeat(token.entry.length) });
    }

    const opens = openWraps.get(index);
    if (opens) {
      let openedRealEmphasis = false;
      for (let openIdx = opens.length - 1; openIdx >= 0; openIdx -= 1) {
        const wrap = opens[openIdx]!;
        if (realDepth < MAX_INLINE_NESTING_DEPTH) {
          realDepth += 1;
          openedRealEmphasis = true;
          const nextChildren: OrfInlineMarkdownNode[] = [];
          frames.push({
            kind: wrap.kind,
            literal: false,
            openEnd: token.entry.sourceEnd,
            openStart: token.entry.sourceStart,
          });
          childrenStack.push(nextChildren);
        } else {
          appendNode({ kind: "text", text: wrap.char.repeat(wrap.useDelims) });
          frames.push({ char: wrap.char, literal: true, useDelims: wrap.useDelims });
        }
      }
      if (onSpan && openedRealEmphasis) {
        onSpan({ end: token.entry.sourceEnd, kind: "emphasisOpen", start: token.entry.sourceStart });
      }
    }
  }

  return rootChildren;
}

function findRawAutolinkContinuationEnd(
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
      ch === "<"
      || ch === ">"
      || isWhitespaceChar(ch)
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

function parseInlineInternal(
  rawInput: string,
  options: {
    allowLinks: boolean;
    baseDepth: number;
    onSpan?: (event: InlineSpanEvent) => void;
    semanticTransform?: SlotSemanticTransform;
  },
): OrfInlineMarkdownNode[] {
  if (!rawInput) return [];
  const input = rawInput.includes("\r") ? rawInput.replace(/\r\n?/g, "\n") : rawInput;
  if (!inlineMarkdownTriggerPattern.test(input)) {
    return [{ kind: "text", text: input }];
  }

  const tokens: InlineToken[] = [];
  let openWraps: Map<number, WrapRecord[]> | null = null;
  let closeCounts: Map<number, number> | null = null;
  let resolveIndex: OpenerBucketIndex | null = null;
  let simIndex: OpenerBucketIndex | null = null;
  let closeParenMap: Map<number, number> | null = null;
  let backtickIndex: BacktickRunIndex | null = null;

  const getResolveIndex = () => {
    resolveIndex ??= new OpenerBucketIndex();
    return resolveIndex;
  };

  const getSimIndex = () => {
    simIndex ??= new OpenerBucketIndex();
    return simIndex;
  };

  const getCloseParenMap = () => {
    closeParenMap ??= buildHrefCloseParenMap(input);
    return closeParenMap;
  };

  const getBacktickIndex = () => {
    backtickIndex ??= new BacktickRunIndex(input);
    return backtickIndex;
  };

  type MidUrlBreakRecord = {
    breakSourceStart: number;
    delimCount: number;
    delimKeys: string[];
    delimStartTokenIndex: number;
    isFeedbackPath: boolean;
    urlStart: number;
  };

  // Every line lex attempt runs against completely isolated buffers, counters, and monotonic scan watermarks,
  // committing into `tokens` only after the line settles (preventing stale watermarks and cross-line text mutation).
  const lexLineRange = (
    lineStart: number,
    lineEnd: number,
    currentLine: number,
    tokenBase: number,
    rejectedUrlCharKeys: ReadonlyMap<number, ReadonlySet<string>> | null,
  ): { lineDelims: DelimiterEntry[]; lineTokens: InlineToken[]; midUrlBreakRecords: MidUrlBreakRecord[] } => {
    const lineTokens: InlineToken[] = [];
    const lineDelims: DelimiterEntry[] = [];
    const midUrlBreakRecords: MidUrlBreakRecord[] = [];
    const lineWatermark = createOrfTokenScanWatermark();
    const hasLineOpenerByChar: Record<DelimiterChar, boolean> = { "*": false, _: false, "~": false };
    let lineEscapedLinkFailedUntil = -1;
    let meaningfulCount = 0;
    let nonPathBreakCount = 0;
    let whitespaceCount = 0;
    let nonWhitespaceRunCount = 0;
    let inNonWhitespaceRun = false;
    let index = lineStart;

    const markNonWhitespaceRun = () => {
      if (!inNonWhitespaceRun) {
        inNonWhitespaceRun = true;
        nonWhitespaceRunCount += 1;
      }
    };

    const pushLineText = (text: string) => {
      if (!text) return;
      let hasNonWs = false;
      let hasWs = false;
      for (let i = 0; i < text.length; i += 1) {
        if (/\s/.test(text[i]!)) {
          hasWs = true;
          inNonWhitespaceRun = false;
        } else {
          hasNonWs = true;
          if (!inNonWhitespaceRun) {
            inNonWhitespaceRun = true;
            nonWhitespaceRunCount += 1;
          }
        }
      }
      if (hasNonWs) meaningfulCount += 1;
      if (hasWs) whitespaceCount += 1;
      if (nonAsciiPathCharPattern.test(text)) nonPathBreakCount += 1;
      const last = lineTokens[lineTokens.length - 1];
      if (last?.kind === "node" && last.node.kind === "text") {
        last.node.text += text;
        return;
      }
      lineTokens.push({ kind: "node", node: { kind: "text", text } });
    };

    const pushLineNode = (node: OrfInlineMarkdownNode, start?: number, end?: number) => {
      meaningfulCount += 1;
      nonPathBreakCount += 1;
      markNonWhitespaceRun();
      lineTokens.push({ end, kind: "node", node, start });
    };

    while (index < lineEnd) {
      const char = input[index] ?? "";

      if (char === "\\" && index + 1 < lineEnd) {
        const next = input[index + 1];
        if (next === "!") {
          const escapedAttachment = tryMatchOrfAttachmentTokenAtWithWatermark(input, index + 1, lineWatermark);
          if (escapedAttachment) {
            pushLineText(escapedAttachment.token);
            index += 1 + escapedAttachment.token.length;
            continue;
          }
          if (index + 2 >= lineEscapedLinkFailedUntil && input[index + 2] === "[") {
            const { link: escapedImage, scannedTo } = scanMarkdownLinkAt(input, index + 2, currentLine, getCloseParenMap, getBacktickIndex);
            if (escapedImage) {
              pushLineText(input.slice(index + 1, escapedImage.nextIndex));
              index = escapedImage.nextIndex;
              continue;
            }
            lineEscapedLinkFailedUntil = scannedTo;
          }
        }
        if (next === "@") {
          const escapedMention = tryMatchOrfMentionTokenAtWithWatermark(input, index + 1, lineWatermark);
          if (escapedMention) {
            pushLineText(`\\${escapedMention.token}`);
            index += 1 + escapedMention.token.length;
            continue;
          }
        }
        if (next === "[" && index + 1 >= lineEscapedLinkFailedUntil) {
          const { link: escapedLink, scannedTo } = scanMarkdownLinkAt(input, index + 1, currentLine, getCloseParenMap, getBacktickIndex);
          if (escapedLink) {
            pushLineText(input.slice(index + 1, escapedLink.nextIndex));
            index = escapedLink.nextIndex;
            continue;
          }
          lineEscapedLinkFailedUntil = scannedTo;
        }
        if (isOrfMarkdownEscapableChar(next)) {
          pushLineText(next ?? "");
          index += 2;
          continue;
        }
      }

      const escaped = isEscapedOrfMarkdownToken(input, index);

      // ORF attachment token or external Markdown image
      if (char === "!" && !escaped) {
        const attachmentMatch = tryMatchOrfAttachmentTokenAtWithWatermark(input, index, lineWatermark);
        if (attachmentMatch) {
          pushLineNode(
            { kind: "attachment", reference: attachmentMatch.reference, token: attachmentMatch.token },
            index,
            index + attachmentMatch.token.length,
          );
          index += attachmentMatch.token.length;
          continue;
        }

        if (options.allowLinks && input[index + 1] === "[") {
          const { link: scannedImage } = scanMarkdownLinkAt(input, index + 1, currentLine, getCloseParenMap, getBacktickIndex);
          if (scannedImage) {
            const safeHref = normalizeSafeOrfRichTextHref(scannedImage.href);
            if (safeHref) {
              meaningfulCount += 1;
              nonPathBreakCount += 1;
              markNonWhitespaceRun();
              lineTokens.push({
                end: scannedImage.nextIndex,
                href: safeHref,
                kind: "pendingExternalImage",
                labelRaw: scannedImage.labelRaw,
                raw: input.slice(index, scannedImage.nextIndex),
                start: index,
              });
            } else {
              pushLineText(input.slice(index, scannedImage.nextIndex));
            }
            index = scannedImage.nextIndex;
            continue;
          }
        }
      }

      // ORF mention token
      if (char === "@" && !escaped) {
        const mentionMatch = tryMatchOrfMentionTokenAtWithWatermark(input, index, lineWatermark);
        if (mentionMatch) {
          pushLineNode(
            { kind: "mention", reference: mentionMatch.reference, token: mentionMatch.token },
            index,
            index + mentionMatch.token.length,
          );
          index += mentionMatch.token.length;
          continue;
        }
      }

      // Markdown link [label](href)
      if (char === "[" && !escaped && options.allowLinks) {
        const { link: scannedLink } = scanMarkdownLinkAt(input, index, currentLine, getCloseParenMap, getBacktickIndex);
        if (scannedLink) {
          const safeHref = scannedLink.labelRaw ? normalizeSafeOrfRichTextHref(scannedLink.href) : null;
          if (safeHref) {
            meaningfulCount += 1;
            nonPathBreakCount += 1;
            markNonWhitespaceRun();
            lineTokens.push({
              end: scannedLink.nextIndex,
              href: safeHref,
              kind: "pendingLink",
              labelRaw: scannedLink.labelRaw,
              start: index,
            });
          } else {
            pushLineText(input.slice(index, scannedLink.nextIndex));
          }
          index = scannedLink.nextIndex;
          continue;
        }
      }

      // Autolinks (http(s)://, www., /feedback/)
      if (options.allowLinks && !escaped && (char === "h" || char === "H" || char === "w" || char === "W" || char === "/")) {
        const prevChar = index > 0 ? input[index - 1] : undefined;
        const validAutolinkStart = !isAsciiWordChar(prevChar) && (char !== "/" || prevChar !== "/");
        if (validAutolinkStart) {
          const scanned = scanAutolinkAt(input, index, hasLineOpenerByChar, lineWatermark, rejectedUrlCharKeys);
          if (scanned) {
            if (scanned.delimRuns.length === 0) {
              pushLineNode({ kind: "autolink", text: scanned.url }, index, index + scanned.url.length);
            } else {
              meaningfulCount += 1;
              nonPathBreakCount += 1;
              markNonWhitespaceRun();
              lineTokens.push({
                cjkTail: scanned.cjkTail,
                delimCount: scanned.delimRuns.length,
                kind: "autolinkCandidate",
                prefix: scanned.prefix,
                start: index,
              });
              const delimStartTokenIndex = tokenBase + lineTokens.length;
              const rejectedForThisUrl = rejectedUrlCharKeys?.get(index);
              let delimOffset = index + scanned.prefix.length;
              for (const run of scanned.delimRuns) {
                const isRejectedRun = Boolean(rejectedForThisUrl?.has(`${run.char}:${run.length}`));
                const meaningfulCountBefore = meaningfulCount;
                meaningfulCount += 1;
                const entry: DelimiterEntry = {
                  canClose: !isRejectedRun,
                  canOpen: false,
                  char: run.char,
                  globRole: "none",
                  isMidUrlBreak: scanned.midUrlBreakStart !== undefined,
                  isSlashPrefix: false,
                  isSpacedDoubleStarPrefix: false,
                  isUrlTrailingCloser: true,
                  length: run.length,
                  meaningfulCountAtToken: meaningfulCount,
                  meaningfulCountBefore,
                  nonPathBreakCountAtToken: nonPathBreakCount,
                  nonWhitespaceRunCountAtToken: nonWhitespaceRunCount,
                  originalLength: run.length,
                  requiresDoubleMatch: false,
                  sourceEnd: delimOffset + run.length,
                  sourceStart: delimOffset,
                  spanId: 0,
                  tokenIndex: tokenBase + lineTokens.length,
                  whitespaceCountAtToken: whitespaceCount,
                };
                delimOffset += run.length;
                lineTokens.push({ kind: "delimiter", entry });
                if (!isRejectedRun) lineDelims.push(entry);
              }
              if (scanned.midUrlBreakStart !== undefined) {
                midUrlBreakRecords.push({
                  breakSourceStart: scanned.midUrlBreakStart,
                  delimCount: scanned.delimRuns.length,
                  delimKeys: scanned.delimRuns.map((run) => `${run.char}:${run.length}`),
                  delimStartTokenIndex,
                  isFeedbackPath: char === "/",
                  urlStart: index,
                });
              }
              if (scanned.cjkTail) {
                meaningfulCount += 1;
                nonPathBreakCount += 1;
                markNonWhitespaceRun();
                lineTokens.push({ kind: "autolinkTail", text: scanned.cjkTail });
              }
            }
            index += scanned.rawAdvanceLength;
            continue;
          }
        }
      }

      // Inline code span
      if (char === "`" && !escaped) {
        const codeSpan = getBacktickIndex().matchSpan(input, index, currentLine);
        if (codeSpan) {
          pushLineNode({ kind: "code", text: codeSpan.content }, index, codeSpan.nextIndex);
          index = codeSpan.nextIndex;
          continue;
        }
        const runEnd = skipBacktickRun(input, index);
        pushLineText(input.slice(index, runEnd));
        index = runEnd;
        continue;
      }

      // Explicit <br> hard break (horizontal whitespace only so `<br\n>` never bridges lines)
      if (char === "<" && !escaped) {
        explicitHardBreakStickyPattern.lastIndex = index;
        const brMatch = explicitHardBreakStickyPattern.exec(input);
        if (brMatch) {
          pushLineNode({ kind: "hardBreak" }, index, index + brMatch[0].length);
          index += brMatch[0].length;
          continue;
        }
      }

      // Emphasis / strikethrough delimiter runs (*, _, ~)
      if (isDelimiterChar(char) && !escaped) {
        let runEnd = index + 1;
        while (runEnd < lineEnd && input[runEnd] === char) runEnd += 1;
        const runLength = runEnd - index;

        if (!isEligibleDelimiterRun(char, runLength)) {
          pushLineText(input.slice(index, runEnd));
          index = runEnd;
          continue;
        }

        if (char === "*" && runLength <= 2) {
          globDotStarStickyPattern.lastIndex = index;
          const dotStar = globDotStarStickyPattern.exec(input);
          if (dotStar) {
            const dotStarEnd = index + dotStar[0].length;
            const afterDotStar = input[dotStarEnd];
            if (!isAsciiWordChar(afterDotStar) && afterDotStar !== "*") {
              pushLineText(dotStar[0]);
              index = dotStarEnd;
              continue;
            }
          }
        }

        const prevToken = lineTokens[lineTokens.length - 1];
        const prevWasAutolink =
          prevToken?.kind === "autolinkCandidate"
          || (prevToken?.kind === "node" && prevToken.node.kind === "autolink");
        const classified = classifyDelimiterRun(input, index, runEnd, char, prevWasAutolink);

        if (!classified.canOpen && !classified.canClose) {
          pushLineText(input.slice(index, runEnd));
        } else {
          const meaningfulCountBefore = meaningfulCount;
          meaningfulCount += 1;
          markNonWhitespaceRun();
          const tokenIndex = tokenBase + lineTokens.length;
          let isSpacedDoubleStarPrefix = false;
          if (classified.globRole === "prefix" && !classified.isSlashPrefix && char === "*" && runLength === 2) {
            let probe = runEnd;
            while (probe < lineEnd && /[A-Za-z0-9._-]/.test(input[probe]!)) probe += 1;
            isSpacedDoubleStarPrefix = probe > runEnd && probe < lineEnd && isWhitespaceChar(input[probe]);
          }
          const entry: DelimiterEntry = {
            ...classified,
            char,
            isMidUrlBreak: false,
            isSpacedDoubleStarPrefix,
            isUrlTrailingCloser: prevWasAutolink,
            length: runLength,
            meaningfulCountAtToken: meaningfulCount,
            meaningfulCountBefore,
            nonPathBreakCountAtToken: nonPathBreakCount,
            nonWhitespaceRunCountAtToken: nonWhitespaceRunCount,
            originalLength: runLength,
            sourceEnd: runEnd,
            sourceStart: index,
            spanId: 0,
            tokenIndex,
            whitespaceCountAtToken: whitespaceCount,
          };
          lineTokens.push({ kind: "delimiter", entry });
          lineDelims.push(entry);
          if (entry.canOpen) hasLineOpenerByChar[char] = true;
        }
        index = runEnd;
        continue;
      }

      pushLineText(char);
      index += 1;
    }

    return { lineDelims, lineTokens, midUrlBreakRecords };
  };

  // Process one line at a time through the SINGLE `resolveLineDelimiters` engine.
  // Rejected mid-URL breaks invalidate `(urlStart, char:len)` for the whole URL (at most 6 distinct eligible
  // `(char, len)` keys exist) and propagate dependent cascades using monotonic cached continuation cursors => strict O(n).
  const MAX_MID_URL_ATTEMPTS = 7;
  let lineStart = 0;
  let currentLine = 0;
  while (lineStart <= input.length) {
    let lineEnd = input.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = input.length;

    const tokenBase = tokens.length;
    let rejectedUrlCharKeys: Map<number, Set<string>> | null = null;
    let committedLineTokens: InlineToken[] = [];

    for (let attempt = 0; attempt < MAX_MID_URL_ATTEMPTS; attempt += 1) {
      const { lineDelims, lineTokens, midUrlBreakRecords } = lexLineRange(
        lineStart,
        lineEnd,
        currentLine,
        tokenBase,
        rejectedUrlCharKeys,
      );
      const closerMatchedOpeners = midUrlBreakRecords.length > 0 && attempt + 1 < MAX_MID_URL_ATTEMPTS
        ? new Map<number, number[]>()
        : undefined;

      if (lineDelims.length >= 2) {
        openWraps ??= new Map();
        closeCounts ??= new Map();
        resolveLineDelimiters(lineDelims, getResolveIndex, getSimIndex, openWraps, closeCounts, closerMatchedOpeners);
      }

      if (!closerMatchedOpeners) {
        committedLineTokens = lineTokens;
        break;
      }

      const failedIndices: number[] = [];
      for (let r = 0; r < midUrlBreakRecords.length; r += 1) {
        const rec = midUrlBreakRecords[r]!;
        let anyClosed = false;
        for (let offset = 0; offset < rec.delimCount; offset += 1) {
          if ((closeCounts?.get(rec.delimStartTokenIndex + offset) ?? 0) > 0) {
            anyClosed = true;
            break;
          }
        }
        if (!anyClosed) failedIndices.push(r);
      }
      if (failedIndices.length === 0) {
        committedLineTokens = lineTokens;
        break;
      }

      rejectedUrlCharKeys ??= new Map();
      // O(n) left-to-right cascade propagation with monotonic cached continuation cursors and fresh watermarks:
      // each failed URL rejects all unclosed `(char, len)` keys across that entire URL in one retry.
      const invalidatedOpenerTokens = new Set<number>();
      let delimCursor = 0;
      let maxAbsorbedEnd = -1;
      let cachedNonFeedbackEnd = -1;
      let cachedFeedbackEnd = -1;
      const nonFeedbackWatermark = createOrfTokenScanWatermark();
      const feedbackWatermark = createOrfTokenScanWatermark();
      const failedSet = new Set<number>(failedIndices);

      const getUnbrokenEnd = (fromIdx: number, isFeedbackPath: boolean) => {
        if (isFeedbackPath) {
          if (fromIdx < cachedFeedbackEnd) return cachedFeedbackEnd;
          cachedFeedbackEnd = findRawAutolinkContinuationEnd(input, fromIdx, lineEnd, true, feedbackWatermark);
          return cachedFeedbackEnd;
        }
        if (fromIdx < cachedNonFeedbackEnd) return cachedNonFeedbackEnd;
        cachedNonFeedbackEnd = findRawAutolinkContinuationEnd(input, fromIdx, lineEnd, false, nonFeedbackWatermark);
        return cachedNonFeedbackEnd;
      };

      const absorbRecord = (rec: MidUrlBreakRecord) => {
        let keySet = rejectedUrlCharKeys!.get(rec.urlStart);
        if (!keySet) {
          keySet = new Set();
          rejectedUrlCharKeys!.set(rec.urlStart, keySet);
        }
        for (const key of rec.delimKeys) keySet.add(key);

        const unbrokenEnd = getUnbrokenEnd(rec.breakSourceStart, rec.isFeedbackPath);
        if (unbrokenEnd > maxAbsorbedEnd) maxAbsorbedEnd = unbrokenEnd;
        while (delimCursor < lineDelims.length && lineDelims[delimCursor]!.sourceStart < maxAbsorbedEnd) {
          const delim = lineDelims[delimCursor]!;
          if (delim.sourceStart >= rec.breakSourceStart) {
            invalidatedOpenerTokens.add(delim.tokenIndex);
          }
          delimCursor += 1;
        }
      };

      for (let r = 0; r < midUrlBreakRecords.length; r += 1) {
        const rec = midUrlBreakRecords[r]!;
        if (failedSet.has(r)) {
          absorbRecord(rec);
          continue;
        }
        let hasValidOpener = false;
        for (let offset = 0; offset < rec.delimCount; offset += 1) {
          const openers = closerMatchedOpeners.get(rec.delimStartTokenIndex + offset);
          if (openers?.some((openerToken) => !invalidatedOpenerTokens.has(openerToken))) {
            hasValidOpener = true;
            break;
          }
        }
        if (!hasValidOpener) {
          absorbRecord(rec);
        }
      }

      // Clear any wraps/closes written during this aborted line pass before retrying.
      for (const delim of lineDelims) {
        openWraps?.delete(delim.tokenIndex);
        closeCounts?.delete(delim.tokenIndex);
      }
    }

    for (const token of committedLineTokens) {
      tokens.push(token);
    }

    if (lineEnd >= input.length) break;
    tokens.push({ kind: "node", node: { kind: "text", text: "\n" } });
    currentLine += 1;
    lineStart = lineEnd + 1;
  }

  return buildNodesFromTokens(
    tokens,
    openWraps ?? emptyOpenWraps,
    closeCounts ?? emptyCloseCounts,
    options.baseDepth,
    options.onSpan,
    options.semanticTransform,
  );
}

export function parseOrfInlineMarkdown(input: string): OrfInlineMarkdownNode[] {
  return parseInlineInternal(input, { allowLinks: true, baseDepth: 0 });
}
