import {
  type OrfAttachmentReference,
  type OrfMentionReference,
  isEscapedOrfMarkdownToken,
  matchOrfMentionMarkdownTokens,
  normalizeOrfMarkdownLineEndings,
  replaceOrfAttachmentMarkdownTokens,
} from "./tokens";
import {
  type OrfMarkdownBlock,
  type OrfMarkdownList,
  parseOrfMarkdownBlocks,
  protectedOrfMarkdownLines,
} from "./blocks";
import {
  type OrfInlineMarkdownNode,
  collectPortableMarkdownReplacements,
  escapeOrfMarkdownPortableText,
  formatOrfAutolinkAsLiteralMarkdownLink,
  parseOrfInlineMarkdown,
} from "./inlineMarkdown";
import { isAsciiWordChar } from "./inlineDelimiters";
import {
  containsOrfBusinessTokens,
  decodeInlineCodeContent,
  hasInlineCodePadding,
  orderedBusinessTokens,
  skipBacktickRun,
} from "./inlineHref";

export type OrfRichTextPlainTextOptions = {
  attachmentText?: string | ((reference: OrfAttachmentReference) => string);
  preserveWhitespace?: boolean;
};

export type OrfRichTextPortableMarkdownOptions = {
  attachmentText?: string | ((reference: OrfAttachmentReference) => string);
};

export type OrfInlineNodesToPlainTextOptions = {
  attachmentText?: (reference: OrfAttachmentReference) => string;
  hardBreakText?: string;
  redactCodeTokens?: boolean;
};

export {
  type OrfMarkdownBlock,
  type OrfMarkdownList,
  type OrfMarkdownListItem,
  type OrfMarkdownListItemSegment,
  type OrfMarkdownTable,
  type OrfMarkdownTableAlignment,
  isOrfMarkdownFenceLine,
  leadingOrfMarkdownIndentColumns,
  parseOrfIndentedCodeLine,
  parseOrfMarkdownBlocks,
  splitOrfMarkdownTableRow,
} from "./blocks";

export {
  type ApplyOrfMarkdownLinkResult,
  type DocumentLinkEditResult,
  type OrfInlineMarkdownNode,
  type ParsedOrfMarkdownLinkToken,
  applyOrfMarkdownLink,
  applyOrfMarkdownLinkInDocument,
  escapeOrfMarkdownPortableText,
  formatOrfMarkdownLinkToken,
  hrefForOrfAutolink,
  isSafeOrfRichTextHref,
  normalizeSafeOrfRichTextHref,
  parseOrfInlineMarkdown,
  parseOrfMarkdownLinkToken,
  removeOrfMarkdownLink,
  removeOrfMarkdownLinkInDocument,
  resolveOrfMarkdownLinkSelection,
  splitAutolinkTrailingText,
} from "./inlineMarkdown";

export {
  type OrfAttachmentReference,
  type OrfMentionReference,
  type OrfRichTextTokenMatch,
  decodeOrfRichTextUserId,
  isEscapedOrfMarkdownToken,
  isOrfMarkdownEscapableChar,
  matchOrfAttachmentMarkdownTokenAt,
  matchOrfAttachmentMarkdownTokens,
  matchOrfMentionMarkdownTokenAt,
  matchOrfMentionMarkdownTokens,
  normalizeOrfMarkdownLineEndings,
  orfAttachmentMarkdown,
  orfMentionMarkdown,
  orfMentionMarkdownTokensToPlainText,
  orfRichTextImageAlt,
  orfRichTextMentionLabel,
  parseOrfAttachmentMarkdownToken,
  parseOrfMentionMarkdownToken,
  replaceOrfAttachmentMarkdownTokens,
  unescapeOrfMarkdownPlainText,
} from "./tokens";

export function orfInlineNodesToPlainText(
  nodes: readonly OrfInlineMarkdownNode[],
  options: OrfInlineNodesToPlainTextOptions = {},
): string {
  const attachmentTokenText = options.attachmentText ?? ((reference: OrfAttachmentReference) => reference.alt);
  const hardBreakText = options.hardBreakText ?? "\n";
  const redactCodeTokens = options.redactCodeTokens ?? true;

  let output = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
      case "autolink":
        output += node.text;
        break;
      case "code":
        output += redactCodeTokens ? replaceCodeTokens(node.text, attachmentTokenText) : node.text;
        break;
      case "attachment":
        output += attachmentTokenText(node.reference);
        break;
      case "mention":
        output += `@${node.reference.label}`;
        break;
      case "externalImage":
        output += node.alt;
        break;
      case "hardBreak":
        output += hardBreakText;
        break;
      case "bold":
      case "italic":
      case "strike":
      case "link":
        output += orfInlineNodesToPlainText(node.children, options);
        break;
    }
  }
  return output;
}

function inlineLineToPlainText(
  line: string,
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
) {
  return orfInlineNodesToPlainText(parseOrfInlineMarkdown(line), {
    attachmentText: attachmentTokenText,
    hardBreakText: "\n",
    redactCodeTokens: true,
  });
}

function listToPlainLines(
  list: OrfMarkdownList,
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
  out: string[],
) {
  for (const item of list.items) {
    const taskPrefix = item.checked === true ? "[x] " : item.checked === false ? "[ ] " : "";
    out.push(`${taskPrefix}${inlineLineToPlainText(item.text, attachmentTokenText)}`);
    for (const segment of item.segments) {
      if (segment.kind === "continuation") {
        for (const continuationLine of segment.lines) {
          out.push(inlineLineToPlainText(continuationLine, attachmentTokenText));
        }
      } else {
        listToPlainLines(segment.list, attachmentTokenText, out);
      }
    }
  }
}

function blocksToPlainText(
  blocks: readonly OrfMarkdownBlock[],
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
): string {
  let output = "";
  let pendingBlankLine = false;
  for (const block of blocks) {
    if (block.blankLineBefore) pendingBlankLine = true;
    const content = blockToPlainText(block, attachmentTokenText);
    if (!content) continue;
    if (output) {
      output += pendingBlankLine ? "\n\n" : "\n";
    }
    output += content;
    pendingBlankLine = false;
  }
  return output;
}

function blockToPlainText(
  block: OrfMarkdownBlock,
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
): string {
  switch (block.kind) {
    case "attachment":
      return attachmentTokenText(block.reference);
    case "code":
      return replaceCodeTokens(block.content, attachmentTokenText);
    case "divider":
      return "";
    case "heading":
      return inlineLineToPlainText(block.text, attachmentTokenText);
    case "list": {
      const listLines: string[] = [];
      listToPlainLines(block.list, attachmentTokenText, listLines);
      return listLines.join("\n");
    }
    case "paragraph":
      return block.lines.map((line) => inlineLineToPlainText(line, attachmentTokenText)).join("\n");
    case "quote":
      return blocksToPlainText(block.blocks, attachmentTokenText);
    case "table": {
      const formatRow = (cells: readonly string[]) =>
        cells.map((cell) => inlineLineToPlainText(cell, attachmentTokenText)).join(" | ");
      return [formatRow(block.table.headers), ...block.table.rows.map(formatRow)].join("\n");
    }
  }
}

// Linear O(n) edge & line whitespace normalizers (zero unanchored end-of-string regex backtracking).
function trimTrailingHorizontalWhitespace(value: string) {
  let end = value.length;
  while (end > 0 && (value[end - 1] === " " || value[end - 1] === "\t")) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

function normalizePreservedWhitespaceText(value: string) {
  const lines = value.split("\n");
  const normalized: string[] = [];
  let consecutiveBlank = 0;

  for (const rawLine of lines) {
    const line = trimTrailingHorizontalWhitespace(rawLine);
    if (line.length === 0) {
      consecutiveBlank += 1;
      if (consecutiveBlank <= 1 && normalized.length > 0) {
        normalized.push("");
      }
      continue;
    }
    consecutiveBlank = 0;
    normalized.push(line);
  }

  while (normalized.length > 0 && normalized[normalized.length - 1] === "") {
    normalized.pop();
  }
  return normalized.join("\n").trim();
}

function trimBlankEdgeLines(value: string) {
  const lines = value.split("\n");
  let start = 0;
  while (start < lines.length && lines[start]!.trim().length === 0) start += 1;
  if (start === lines.length) return "";

  // Trailing blank lines and horizontal spaces may belong to an unclosed
  // fence or indented code. Only consult the block parser when trimming.
  if (/\s$/.test(value)) {
    const protectedLines = protectedOrfMarkdownLines(lines);
    while (lines.length > start && protectedLines[lines.length - 1] !== "code") {
      const last = lines[lines.length - 1]!;
      if (last.trim()) {
        lines[lines.length - 1] = trimTrailingHorizontalWhitespace(last);
        break;
      }
      lines.pop();
    }
  }
  return lines.slice(start).join("\n");
}

export function orfRichTextMarkdownToPlainText(markdown: string, options: OrfRichTextPlainTextOptions = {}) {
  const attachmentText = options.attachmentText ?? "[附件]";
  const attachmentTokenText = (reference: OrfAttachmentReference) => {
    return typeof attachmentText === "function" ? attachmentText(reference) : attachmentText;
  };
  const text = blocksToPlainText(parseOrfMarkdownBlocks(markdown), attachmentTokenText);

  if (options.preserveWhitespace) {
    return normalizePreservedWhitespaceText(text);
  }

  return text.replace(/[ \t\n]+/g, " ").trim();
}

function replaceCodeTokens(
  segment: string,
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
) {
  if (!segment.includes("@[") && !segment.includes("![")) return segment;
  let output = "";
  let cursor = 0;
  for (const { index, reference, token } of orderedBusinessTokens(segment)) {
    if (index < cursor) continue;
    output += segment.slice(cursor, index);
    output += "userId" in reference ? "@" + reference.label : attachmentTokenText(reference);
    cursor = index + token.length;
  }
  return output + segment.slice(cursor);
}

function convertRawPortableCodeSegment(
  segment: string,
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
) {
  const output = replaceCodeTokens(segment, attachmentTokenText);
  if (!output.includes("![") && !output.includes("@[")) return output;
  // An inner replacement can join a surrounding label and business target.
  // Separate the synthesized brackets without interpreting the label again.
  let safe = "";
  let pos = 0;
  for (const item of orderedBusinessTokens(output)) {
    if (item.index < pos) continue;
    const closeBracket = item.token.indexOf("](");
    if (closeBracket < 0) continue;
    const splitAt = item.index + closeBracket + 1;
    safe += output.slice(pos, splitAt) + " ";
    pos = splitAt;
  }
  return safe + output.slice(pos);
}

// A deletion can merge runs of backticks. Preserve the original delimiters
// unless the projected content can now close them.
function projectPortableCode(
  raw: string,
  closedFence: boolean | undefined,
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
) {
  const width = /^\s*(`+)/.exec(raw)![1]!.length;
  if (closedFence === undefined) {
    const original = decodeInlineCodeContent(raw.slice(width, -width), width);
    const content = convertRawPortableCodeSegment(original, attachmentTokenText);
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

  const projected = convertRawPortableCodeSegment(raw, attachmentTokenText);
  if (raw === projected) return raw;
  const firstBreak = projected.indexOf("\n");
  if (firstBreak < 0) return projected;
  const end = closedFence ? projected.lastIndexOf("\n") : projected.length;
  let longest = 0;
  let run = 0;
  for (let i = firstBreak + 1; i < end; i++) {
    run = projected[i] === "`" ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  if (longest < width) return projected;
  const delimiter = "`".repeat(longest + 1);
  const opening = projected.slice(0, firstBreak).replace(/`+/, delimiter);
  const closing = closedFence ? projected.slice(end).replace(/`+/, delimiter) : "";
  return opening + projected.slice(firstBreak, end) + closing;
}

// Strict O(n) chunked portable-Markdown builder (single final `join`, zero cons-string slicing)
// that neutralizes any cross-boundary autolink prefix (`http(s)://`, `www.`, `/feedback/`) or
// unbounded `<br[ \t]*/?>` formed across a degraded mention/attachment boundary (including left-chunk
// retroactive escaping and arbitrary multi-token or whitespace splits).
class PortableMarkdownChunkBuilder {
  private readonly chunks: string[] = [];
  private escapesByChunk: Map<number, Set<number>> | null = null;
  private pendingBackslash = false;
  private pendingEmptyBoundary = false;
  private openBracketSourceId: number | null = null;
  private bracketSawReplacement = false;
  private openTokenPrefixSourceId: number | null = null;
  private tokenPrefixSawReplacement = false;
  private pendingCloseBracket: {
    closeSourceId: number;
    linkCrossBoundary: boolean;
    tokenCrossBoundary: boolean;
  } | null = null;
  private brState: {
    firstSourceId: number;
    hasDifferentSources: boolean;
    ltCharIdx: number;
    ltChunkIdx: number;
    stage: "b" | "br" | "lt" | "slash";
  } | null = null;

  private readonly tailCap = 16;
  private readonly tailCh = new Array<string>(16).fill("");
  private readonly tailChunk = new Int32Array(16);
  private readonly tailOffset = new Int32Array(16);
  private readonly tailEscaped = new Uint8Array(16);
  private readonly tailSource = new Int32Array(16);
  private tailCount = 0;
  private tailHead = 0;

  private markEscape(chunkIdx: number, charIdx: number) {
    this.escapesByChunk ??= new Map();
    let offsets = this.escapesByChunk.get(chunkIdx);
    if (!offsets) {
      offsets = new Set();
      this.escapesByChunk.set(chunkIdx, offsets);
    }
    offsets.add(charIdx);
  }

  private tailSlot(backOffset: number) {
    return (this.tailHead - 1 - backOffset + this.tailCap) & (this.tailCap - 1);
  }

  private tryNeutralizeTailSuffix(
    literalLower: string,
    escapeOffsetFromStart: number,
    forbidSlashBefore: boolean,
    requireCrossSource = true,
  ) {
    const len = literalLower.length;
    if (this.tailCount < len) return false;

    if (this.tailCount > len) {
      const prevSlot = this.tailSlot(len);
      const prevCh = this.tailCh[prevSlot];
      if (isAsciiWordChar(prevCh) || (forbidSlashBefore && prevCh === "/")) {
        return false;
      }
    }

    let firstSourceId = 0;
    let hasDifferentSources = false;
    for (let i = 0; i < len; i += 1) {
      const slot = this.tailSlot(len - 1 - i);
      if (this.tailEscaped[slot] !== 0) return false;
      const ch = this.tailCh[slot]!;
      const lower = ch >= "A" && ch <= "Z" ? String.fromCharCode(ch.charCodeAt(0) + 32) : ch;
      if (lower !== literalLower[i]) return false;
      const src = this.tailSource[slot]!;
      if (i === 0) firstSourceId = src;
      else if (src !== firstSourceId) hasDifferentSources = true;
    }

    if (requireCrossSource && !hasDifferentSources) return false;

    const targetSlot = this.tailSlot(len - 1 - escapeOffsetFromStart);
    this.tailEscaped[targetSlot] = 1;
    this.markEscape(this.tailChunk[targetSlot]!, this.tailOffset[targetSlot]!);
    return true;
  }

  // Records a deleted business token (`attachmentText: ""`) so an immediately following raw segment
  // still neutralizes bare autolink prefixes (`https://`, `www.`, `/feedback/`) and cross-boundary `](`.
  markEmptyTokenBoundary() {
    this.pendingEmptyBoundary = true;
    if (this.openBracketSourceId !== null) this.bracketSawReplacement = true;
    if (this.openTokenPrefixSourceId !== null) this.tokenPrefixSawReplacement = true;
    if (this.pendingCloseBracket) {
      this.pendingCloseBracket.linkCrossBoundary = true;
      this.pendingCloseBracket.tokenCrossBoundary = true;
    }
  }

  push(text: string, sourceId: number) {
    if (!text) return;
    // If an inert bare autolink prefix (`https://`, `http://`, `www.`, `/feedback/`) sits right before a
    // degraded mention/attachment token or an empty-attachment boundary, neutralize it before appending text.
    if ((sourceId > 0 || this.pendingEmptyBoundary) && !/[\s<>]/.test(text[0]!)) {
      if (!this.tryNeutralizeTailSuffix("https://", 5, false, false)) {
        if (!this.tryNeutralizeTailSuffix("http://", 4, false, false)) {
          if (!this.tryNeutralizeTailSuffix("/feedback/", 0, true, false)) {
            this.tryNeutralizeTailSuffix("www.", 3, false, false);
          }
        }
      }
    }
    this.pendingEmptyBoundary = false;
    if (sourceId > 0) {
      if (this.openBracketSourceId !== null) this.bracketSawReplacement = true;
      if (this.openTokenPrefixSourceId !== null) this.tokenPrefixSawReplacement = true;
    }
    const chunkIdx = this.chunks.length;
    this.chunks.push(text);

    for (let i = 0; i < text.length; i += 1) {
      const ch = text[i]!;
      let escaped = false;
      if (ch === "\\") {
        if (this.pendingBackslash) {
          escaped = true;
          this.pendingBackslash = false;
        } else {
          this.pendingBackslash = true;
        }
      } else {
        escaped = this.pendingBackslash;
        this.pendingBackslash = false;
      }

      const prevSlot = this.tailCount > 0 ? this.tailSlot(0) : -1;
      const prevCh = prevSlot >= 0 ? this.tailCh[prevSlot] : undefined;
      const prevEscaped = prevSlot >= 0 ? this.tailEscaped[prevSlot] !== 0 : false;

      // Structural projection invariant: a real Markdown link/image in the original document can never contain
      // an unescaped mention or attachment inside `[...]` or between `]` and `(`, so any cross-boundary `](`
      // is guaranteed synthesized (`[@[张](orf-user:u1)](/help)`, `![@[张](orf-user:u1)](orf-attachment:a2)`,
      // `@[张]![x](orf-attachment:a)(orf-user:u1)`). Escaping `(` -> `\(` preserves visible text identically
      // while preventing synthesized links, external images, mentions, and attachment tokens.
      if (this.pendingCloseBracket !== null) {
        const closeInfo = this.pendingCloseBracket;
        this.pendingCloseBracket = null;
        if (ch === "(" && !escaped) {
          const boundaryAtParen = closeInfo.closeSourceId !== sourceId;
          const isOrfTokenTarget =
            text.startsWith("(orf-user:", i)
            || text.startsWith("(orf-attachment:", i)
            || text.startsWith("(orf-pending-attachment:", i);
          if (boundaryAtParen || closeInfo.linkCrossBoundary || (closeInfo.tokenCrossBoundary && isOrfTokenTarget)) {
            this.markEscape(chunkIdx, i);
            escaped = true;
          }
        }
      }

      if (ch === "\n") {
        this.openBracketSourceId = null;
        this.bracketSawReplacement = false;
        this.openTokenPrefixSourceId = null;
        this.tokenPrefixSawReplacement = false;
      } else if (ch === "[" && !escaped) {
        this.openBracketSourceId = sourceId;
        this.bracketSawReplacement = false;
        if ((prevCh === "!" || prevCh === "@") && !prevEscaped) {
          this.openTokenPrefixSourceId = this.tailSource[prevSlot]!;
          this.tokenPrefixSawReplacement = false;
        }
      } else if (ch === "]" && !escaped) {
        const linkCrossBoundary =
          this.openBracketSourceId !== null
          && (this.bracketSawReplacement || this.openBracketSourceId !== sourceId);
        const tokenCrossBoundary =
          this.openTokenPrefixSourceId !== null
          && (this.tokenPrefixSawReplacement || this.openTokenPrefixSourceId !== sourceId);
        this.pendingCloseBracket = {
          closeSourceId: sourceId,
          linkCrossBoundary,
          tokenCrossBoundary,
        };
      }

      const slot = this.tailHead;
      this.tailCh[slot] = ch;
      this.tailChunk[slot] = chunkIdx;
      this.tailOffset[slot] = i;
      this.tailEscaped[slot] = escaped ? 1 : 0;
      this.tailSource[slot] = sourceId;
      this.tailHead = (slot + 1) & (this.tailCap - 1);
      if (this.tailCount < this.tailCap) this.tailCount += 1;

      if (ch === "/") {
        if (!this.tryNeutralizeTailSuffix("https://", 5, false)) {
          if (!this.tryNeutralizeTailSuffix("http://", 4, false)) {
            this.tryNeutralizeTailSuffix("/feedback/", 0, true);
          }
        }
      } else if (ch === ".") {
        this.tryNeutralizeTailSuffix("www.", 3, false);
      }

      if (this.brState !== null) {
        const state = this.brState;
        if (state.stage === "lt") {
          if ((ch === "b" || ch === "B") && !escaped) {
            state.stage = "b";
            if (sourceId !== state.firstSourceId) state.hasDifferentSources = true;
            continue;
          }
          this.brState = null;
        } else if (state.stage === "b") {
          if ((ch === "r" || ch === "R") && !escaped) {
            state.stage = "br";
            if (sourceId !== state.firstSourceId) state.hasDifferentSources = true;
            continue;
          }
          this.brState = null;
        } else if (state.stage === "br") {
          if ((ch === " " || ch === "\t") && !escaped) {
            if (sourceId !== state.firstSourceId) state.hasDifferentSources = true;
            continue;
          }
          if (ch === "/" && !escaped) {
            state.stage = "slash";
            if (sourceId !== state.firstSourceId) state.hasDifferentSources = true;
            continue;
          }
          if (ch === ">" && !escaped) {
            if (state.hasDifferentSources || sourceId !== state.firstSourceId) {
              this.markEscape(state.ltChunkIdx, state.ltCharIdx);
            }
            this.brState = null;
            continue;
          }
          this.brState = null;
        } else if (state.stage === "slash") {
          if (ch === ">" && !escaped) {
            if (state.hasDifferentSources || sourceId !== state.firstSourceId) {
              this.markEscape(state.ltChunkIdx, state.ltCharIdx);
            }
            this.brState = null;
            continue;
          }
          this.brState = null;
        }
      }

      if (this.brState === null && ch === "<" && !escaped) {
        this.brState = {
          firstSourceId: sourceId,
          hasDifferentSources: false,
          ltCharIdx: i,
          ltChunkIdx: chunkIdx,
          stage: "lt",
        };
      }
    }
  }

  toString() {
    if (this.escapesByChunk) {
      for (const [chunkIdx, offsetSet] of this.escapesByChunk) {
        const chunk = this.chunks[chunkIdx]!;
        let rebuilt = "";
        let last = 0;
        for (let offset = 0; offset < chunk.length; offset++) {
          if (!offsetSet.has(offset)) continue;
          rebuilt += chunk.slice(last, offset);
          rebuilt += "\\";
          last = offset;
        }
        rebuilt += chunk.slice(last);
        this.chunks[chunkIdx] = rebuilt;
      }
    }
    return this.chunks.join("");
  }
}

export function orfRichTextMarkdownToPortableMarkdown(
  markdown: string,
  options: OrfRichTextPortableMarkdownOptions = {},
) {
  const attachmentText = options.attachmentText ?? ((reference: OrfAttachmentReference) => `[附件] ${reference.alt}`);
  const attachmentTokenText = (reference: OrfAttachmentReference) => {
    return typeof attachmentText === "function" ? attachmentText(reference) : attachmentText;
  };
  const normalized = normalizeOrfMarkdownLineEndings(markdown);
  const replacements = collectPortableMarkdownReplacements(normalized);
  if (replacements.length === 0) {
    return trimBlankEdgeLines(convertRawPortableCodeSegment(normalized, attachmentTokenText));
  }

  // Custom attachment text can introduce a pipe even in a code span. Table
  // cells are split before inline parsing. Preserve existing escapes and
  // only look up block context when the replacement actually contains a pipe.
  let protectedLines: ReturnType<typeof protectedOrfMarkdownLines> | undefined;
  let line = 0;
  let offset = 0;
  const protectCellPipes = (text: string, start: number) => {
    if (!text.includes("|")) return text;
    protectedLines ??= protectedOrfMarkdownLines(normalized.split("\n"));
    while (offset < start) {
      if (normalized[offset++] === "\n") line++;
    }
    if (protectedLines[line] !== "table") return text;
    return text.replace(/\|/g, (pipe, index) => isEscapedOrfMarkdownToken(text, index) ? pipe : "\\|");
  };

  const builder = new PortableMarkdownChunkBuilder();
  let cursor = 0;
  let currentRawSourceId = 0;
  let nextDegradedSourceId = 1;
  for (let idx = 0; idx < replacements.length; idx += 1) {
    const item = replacements[idx]!;
    if (item.start < cursor) continue;
    builder.push(convertRawPortableCodeSegment(normalized.slice(cursor, item.start), attachmentTokenText), currentRawSourceId);

    if (item.kind === "fence" || item.kind === "code" || item.kind === "literalLink") {
      const raw = normalized.slice(item.start, item.end);
      const projected = item.kind === "literalLink"
        ? escapeOrfMarkdownPortableText(replaceCodeTokens(item.text, attachmentTokenText))
        : projectPortableCode(raw, item.kind === "fence" ? item.closed : undefined, attachmentTokenText);
      if (projected) {
        builder.push(item.kind === "code" ? protectCellPipes(projected, item.start) : projected, currentRawSourceId);
      } else {
        builder.markEmptyTokenBoundary();
        currentRawSourceId -= 1;
      }
      cursor = item.end;
      continue;
    }
    if (item.kind === "autolink") {
      builder.push(formatOrfAutolinkAsLiteralMarkdownLink(item.text) ?? item.text, currentRawSourceId);
      cursor = item.end;
      continue;
    }

    const replacement = item.kind === "mention"
      ? `@${escapeOrfMarkdownPortableText(item.reference.label)}`
      : attachmentTokenText({
        ...item.reference,
        alt: escapeOrfMarkdownPortableText(item.reference.alt),
      });
    const rawText = containsOrfBusinessTokens(replacement)
      ? escapeOrfMarkdownPortableText(replacement)
      : protectCellPipes(replacement, item.start);
    const sourceId = nextDegradedSourceId;
    nextDegradedSourceId += 1;
    // Advance raw segment ID across every business token replacement (including empty-string attachment
    // degradation) so raw fragments brought together by token deletion always form a cross-source boundary.
    currentRawSourceId -= 1;

    if (!rawText) {
      builder.markEmptyTokenBoundary();
    } else {
      if (item.needSpaceBeforeIfAsciiStart && isAsciiWordChar(rawText[0])) builder.push(" ", sourceId);
      builder.push(rawText, sourceId);
      if (item.needSpaceAfterIfAsciiEnd && isAsciiWordChar(rawText[rawText.length - 1])) {
        builder.push(" ", sourceId);
      }
    }
    cursor = item.end;
  }
  builder.push(convertRawPortableCodeSegment(normalized.slice(cursor), attachmentTokenText), currentRawSourceId);
  return trimBlankEdgeLines(builder.toString());
}

export function orfRichTextHasMeaningfulContent(markdown: string) {
  return Boolean(replaceOrfAttachmentMarkdownTokens(markdown, () => " attachment ").trim());
}

export function extractOrfMentionReferences(markdown: string): OrfMentionReference[] {
  return matchOrfMentionMarkdownTokens(markdown).map((match) => match.reference);
}
