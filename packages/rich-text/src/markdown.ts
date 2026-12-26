import {
  type OrfAttachmentReference,
  type OrfMentionReference,
  matchOrfAttachmentMarkdownTokens,
  matchOrfMentionMarkdownTokens,
  orfMentionMarkdownTokensToPlainText,
  replaceOrfAttachmentMarkdownTokens,
} from "./tokens";
import {
  type OrfMarkdownBlock,
  type OrfMarkdownList,
  parseOrfMarkdownBlocks,
} from "./blocks";
import {
  type OrfInlineMarkdownNode,
  collectPortableMarkdownReplacements,
  escapeOrfMarkdownPortableText,
  formatOrfAutolinkAsLiteralMarkdownLink,
  parseOrfInlineMarkdown,
} from "./inlineMarkdown";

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

function replaceOrfTokensForCodePlainText(
  value: string,
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
) {
  return replaceOrfAttachmentMarkdownTokens(
    orfMentionMarkdownTokensToPlainText(value),
    (reference) => attachmentTokenText(reference),
  );
}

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
        output += redactCodeTokens ? replaceOrfTokensForCodePlainText(node.text, attachmentTokenText) : node.text;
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
      return replaceOrfTokensForCodePlainText(block.content, attachmentTokenText);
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

  let end = lines.length - 1;
  while (end > start && lines[end]!.trim().length === 0) end -= 1;

  const sliced = lines.slice(start, end + 1);
  sliced[sliced.length - 1] = trimTrailingHorizontalWhitespace(sliced[sliced.length - 1]!);
  return sliced.join("\n");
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

function convertRawPortableCodeSegment(
  segment: string,
  attachmentTokenText: (reference: OrfAttachmentReference) => string,
) {
  if (!segment.includes("@[") && !segment.includes("![")) return segment;
  // Replace only original business tokens in a single sorted pass so removing/degrading one token
  // inside code cannot synthesize or double-rewrite an outer `![@...](orf-attachment:...)` or `@[...](orf-user:...)`.
  const originalTokens = [
    ...matchOrfMentionMarkdownTokens(segment).map((m) => ({
      end: m.index + m.token.length,
      replacement: `@${m.reference.label}`,
      start: m.index,
    })),
    ...matchOrfAttachmentMarkdownTokens(segment).map((m) => ({
      end: m.index + m.token.length,
      replacement: attachmentTokenText(m.reference),
      start: m.index,
    })),
  ].sort((a, b) => a.start - b.start || a.end - b.end);
  if (originalTokens.length === 0) return segment;

  let output = "";
  let cursor = 0;
  for (const tok of originalTokens) {
    if (tok.start < cursor) continue;
    output += segment.slice(cursor, tok.start);
    output += tok.replacement;
    cursor = tok.end;
  }
  output += segment.slice(cursor);

  // If replacing an inner token brought a surrounding `![...]`/`@[...]` and `(orf-...)` together inside code,
  // break any newly synthesized `](` so business token extractors see zero active references in portable output.
  if (matchOrfMentionMarkdownTokens(output).length > 0 || matchOrfAttachmentMarkdownTokens(output).length > 0) {
    const synthetic = [
      ...matchOrfMentionMarkdownTokens(output),
      ...matchOrfAttachmentMarkdownTokens(output),
    ].sort((a, b) => a.index - b.index);
    let safe = "";
    let pos = 0;
    for (const item of synthetic) {
      if (item.index < pos) continue;
      const closeBracket = item.token.indexOf("](");
      if (closeBracket < 0) continue;
      const splitAt = item.index + closeBracket + 1;
      safe += output.slice(pos, splitAt);
      safe += " ";
      pos = splitAt;
    }
    output = safe + output.slice(pos);
  }
  return output;
}

function isAsciiWordBoundaryChar(ch: string | undefined) {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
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
      if (isAsciiWordBoundaryChar(prevCh) || (forbidSlashBefore && prevCh === "/")) {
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
          this.openTokenPrefixSourceId = sourceId;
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
        const offsets = [...offsetSet].sort((a, b) => a - b);
        let rebuilt = "";
        let last = 0;
        for (const offset of offsets) {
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
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const replacements = collectPortableMarkdownReplacements(normalized);
  if (replacements.length === 0) {
    return trimBlankEdgeLines(convertRawPortableCodeSegment(normalized, attachmentTokenText));
  }

  const builder = new PortableMarkdownChunkBuilder();
  let cursor = 0;
  let currentRawSourceId = 0;
  let nextDegradedSourceId = 1;
  for (let idx = 0; idx < replacements.length; idx += 1) {
    const item = replacements[idx]!;
    if (item.start < cursor) continue;
    builder.push(convertRawPortableCodeSegment(normalized.slice(cursor, item.start), attachmentTokenText), currentRawSourceId);

    if (item.kind === "autolink") {
      builder.push(formatOrfAutolinkAsLiteralMarkdownLink(item.text) ?? item.text, currentRawSourceId);
      cursor = item.end;
      continue;
    }

    const rawText = item.kind === "mention"
      ? `@${escapeOrfMarkdownPortableText(item.reference.label)}`
      : attachmentTokenText({
        ...item.reference,
        alt: escapeOrfMarkdownPortableText(item.reference.alt),
      });
    const sourceId = nextDegradedSourceId;
    nextDegradedSourceId += 1;
    // Advance raw segment ID across every business token replacement (including empty-string attachment
    // degradation) so raw fragments brought together by token deletion always form a cross-source boundary.
    currentRawSourceId -= 1;

    if (!rawText) {
      builder.markEmptyTokenBoundary();
    } else {
      if (item.needSpaceBeforeIfAsciiStart && isAsciiWordBoundaryChar(rawText[0])) builder.push(" ", sourceId);
      builder.push(rawText, sourceId);
      if (item.needSpaceAfterIfAsciiEnd && isAsciiWordBoundaryChar(rawText[rawText.length - 1])) {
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
