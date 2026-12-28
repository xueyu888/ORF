import {
  isEscapedOrfMarkdownToken,
  matchOrfAttachmentMarkdownTokens,
  matchOrfMentionMarkdownTokens,
  unescapeOrfMarkdownPlainText,
} from "./tokens";

export type ParsedOrfMarkdownLinkToken = {
  href: string;
  label: string;
  labelRaw: string;
};

export type ApplyOrfMarkdownLinkResult =
  | { ok: true; token: string }
  | { error: string; ok: false };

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

const INTERNAL_URL_BASE = "https://orf.invalid";

export const invalidHrefPattern = /[\s<>\u0000-\u001f\u007f]/;

function validateOrfHref(rawValue: string, options: { allowWww?: boolean; canonicalizeHttp?: boolean } = {}): string | null {
  const value = rawValue.trim();
  if (!value || invalidHrefPattern.test(value)) return null;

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
    // Avoid building an exception for every malformed pasted URL on modern runtimes.
    const parsed = typeof URL.parse === "function" ? URL.parse(candidate) : new URL(candidate);
    if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) return null;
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

// Single O(n) pass per input (computed lazily only when a `](` exists) so href paren matching is O(1).
export function buildHrefCloseParenMap(input: string): Map<number, number> {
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
export class BacktickRunIndex {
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

    const content = input.slice(openEnd, closing.start);
    if (!content) return null;
    return {
      content: decodeInlineCodeContent(content, fenceLength),
      nextIndex: closing.end,
    };
  }
}

export function hasInlineCodePadding(content: string) {
  return content.length >= 2 && content.startsWith(" ") && content.endsWith(" ") && /[^ ]/.test(content);
}

export function decodeInlineCodeContent(content: string, width: number) {
  return width > 1 && hasInlineCodePadding(content) ? content.slice(1, -1) : content;
}

export function encodeInlineCodeContent(content: string, width = 1) {
  if (!content) return "";
  const pad = content.startsWith("`") || content.endsWith("`") || hasInlineCodePadding(content);
  // ORF's single-tick parser preserves surrounding spaces. Use a wider
  // delimiter when padding is needed so ORF and CommonMark both round-trip.
  let size = pad ? Math.max(width, 2) : width;
  if (content.includes("`")) {
    const conflicts = new Set<number>();
    for (let i = 0; i < content.length;) {
      if (content[i] !== "`") {
        i++;
        continue;
      }
      const start = i;
      i = skipBacktickRun(content, start);
      if (i - start >= size) conflicts.add(i - start);
    }
    while (conflicts.has(size)) size++;
  }
  const delimiter = "`".repeat(size);
  return delimiter + (pad ? " " + content + " " : content) + delimiter;
}

export function scanMarkdownLinkAt(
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

export function serializeMarkdownLinkHref(rawHref: string): string | null {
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

// Both scanners already emit source order. Keep overlapping references for
// link validation; projection can skip tokens covered by an earlier match.
export function* orderedBusinessTokens(value: string) {
  const mentions = matchOrfMentionMarkdownTokens(value);
  const attachments = matchOrfAttachmentMarkdownTokens(value);
  let i = 0;
  let j = 0;
  while (i < mentions.length || j < attachments.length) {
    if (j === attachments.length || (i < mentions.length && mentions[i]!.index < attachments[j]!.index)) {
      yield mentions[i++]!;
    } else {
      yield attachments[j++]!;
    }
  }
}

export function orderedBusinessRefKeys(value: string): string[] {
  return Array.from(orderedBusinessTokens(value), ({ reference }) => {
    if ("userId" in reference) return `mention:${reference.userId}`;
    return reference.kind === "pending"
      ? `pending-attachment:${reference.pendingAttachmentId}`
      : `attachment:${reference.attachmentId}`;
  });
}

export function sameStringSequence(left: readonly string[], right: readonly string[]) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function containsOrfBusinessTokens(value: string) {
  return matchOrfMentionMarkdownTokens(value).length > 0 || matchOrfAttachmentMarkdownTokens(value).length > 0;
}

export function skipBacktickRun(value: string, start: number) {
  let end = start + 1;
  while (end < value.length && value[end] === "`") end += 1;
  return end;
}

export function transformLinkLabelBrackets(value: string, mode: "escape" | "unescape") {
  const backticks = value.includes("`") ? new BacktickRunIndex(value) : null;
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    const ch = value[index]!;
    if (ch === "\\" && index + 1 < value.length) {
      const next = value[++index]!;
      if (mode === "escape" || (next !== "[" && next !== "]")) output += "\\";
      output += next;
      continue;
    }
    if (ch === "`" && backticks) {
      const end = backticks.matchSpan(value, index, 0)?.nextIndex ?? skipBacktickRun(value, index);
      output += value.slice(index, end);
      index = end - 1;
      continue;
    }
    if (mode === "escape" && (ch === "[" || ch === "]")) output += "\\";
    output += ch;
  }
  if (mode === "escape" && isEscapedOrfMarkdownToken(output, output.length)) output += "\\";
  return output;
}

export function parseOrfMarkdownLinkToken(value: string): ParsedOrfMarkdownLinkToken | null {
  if (/[\r\n\u2028\u2029]/.test(value)) return null;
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
  if (!scanned || scanned.nextIndex !== value.length || !scanned.labelRaw.trim()) return null;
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

export const orfWhitespaceEntityPattern = /&#(9|32|160|12288);/g;

// Portable-Markdown escaper for degraded mention labels and attachment alts:
// extends `escapeOrfMarkdownLiteralText` to neutralize explicit `<br>` breaks and bare autolink prefixes
// (`http(s)://`, `www.`, `/feedback/`) so clipboard projection never synthesizes links or line breaks.
export function escapeOrfMarkdownPortableText(value: string) {
  return escapeOrfMarkdownLiteralText(value)
    .replace(orfWhitespaceEntityPattern, "\\$&")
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
  if (/[\r\n\u2028\u2029]/.test(selected)) {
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
  if ([from, to].some((offset) => markdown[offset - 1] === "\r" && markdown[offset] === "\n")) {
    return { error: "选区不能拆分换行符", ok: false };
  }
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

export function buildOrfMarkdownLinkResult(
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
        ? transformLinkLabelBrackets(core, "escape")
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
