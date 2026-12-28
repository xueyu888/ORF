import {
  type OrfAttachmentReference,
  isEscapedOrfMarkdownToken,
  normalizeOrfMarkdownLineEndings,
  parseOrfAttachmentMarkdownToken,
} from "./tokens";

export type OrfMarkdownListItemSegment =
  | { kind: "continuation"; lines: string[] }
  | { kind: "list"; list: OrfMarkdownList };

export type OrfMarkdownListItem = {
  checked: boolean | null;
  segments: OrfMarkdownListItemSegment[];
  text: string;
};

export type OrfMarkdownList = {
  items: OrfMarkdownListItem[];
  ordered: boolean;
  start?: number;
};

export type OrfMarkdownTableAlignment = "center" | "left" | "right" | null;

export type OrfMarkdownTable = {
  alignments: OrfMarkdownTableAlignment[];
  headers: string[];
  rows: string[][];
};

type OrfMarkdownBlockBase = {
  blankLineBefore: boolean;
  key: string;
};

export type OrfMarkdownBlock =
  | (OrfMarkdownBlockBase & { kind: "attachment"; reference: OrfAttachmentReference; token: string })
  | (OrfMarkdownBlockBase & { kind: "code"; content: string; language: string | null })
  | (OrfMarkdownBlockBase & { kind: "divider" })
  | (OrfMarkdownBlockBase & { kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string })
  | (OrfMarkdownBlockBase & { kind: "list"; list: OrfMarkdownList })
  | (OrfMarkdownBlockBase & { kind: "paragraph"; lines: string[] })
  | (OrfMarkdownBlockBase & { kind: "quote"; blocks: OrfMarkdownBlock[]; lines: string[] })
  | (OrfMarkdownBlockBase & { kind: "table"; table: OrfMarkdownTable });

export type OrfMarkdownInlineSlot = {
  charEnds?: number[];
  charStarts?: number[];
  docStart: number;
  slotKey: string;
  text: string;
};

export type OrfMarkdownFenceRange = {
  start: number;
  end: number;
  closed: boolean;
};

export type OrfMarkdownDocumentStructure = {
  fences: OrfMarkdownFenceRange[];
  blockShapes: string[];
  blocks: OrfMarkdownBlock[];
  slots: OrfMarkdownInlineSlot[];
};

type ParsedMarkdownListText = Pick<OrfMarkdownListItem, "checked" | "text"> & {
  textOffset: number;
};

type OffsetTrackingContext = {
  fences: OrfMarkdownFenceRange[];
  lineStarts: readonly number[];
  slots: OrfMarkdownInlineSlot[];
};

export const MAX_LIST_NESTING_DEPTH = 8;
export const MAX_QUOTE_NESTING_DEPTH = 4;

function parseFenceOpening(line: string, forEditing = false): { fenceLength: number; language: string | null } | null {
  let index = 0;
  let spaces = 0;
  while (index < line.length && line[index] === " " && spaces < 3) {
    index += 1;
    spaces += 1;
  }
  const tickStart = index;
  while (index < line.length && line[index] === "`") {
    index += 1;
  }
  const fenceLength = index - tickStart;
  if (fenceLength < 3) return null;
  const info = line.slice(index).trim();
  // CommonMark: backtick fence info string cannot contain backticks.
  if (info.includes("`")) return null;
  const language = info.split(/\s+/)[0]?.slice(0, 24);
  if (forEditing && language !== info) {
    throw new RangeError("代码块含有无法无损编辑的附加信息或超过 24 个字符的语言标识");
  }
  return {
    fenceLength,
    language: language || null,
  };
}

function isClosingFenceLine(line: string, minFenceLength: number) {
  let index = 0;
  let spaces = 0;
  while (index < line.length && line[index] === " " && spaces < 3) {
    index += 1;
    spaces += 1;
  }
  let ticks = 0;
  while (index < line.length && line[index] === "`") {
    index += 1;
    ticks += 1;
  }
  if (ticks < minFenceLength) return false;
  while (index < line.length) {
    const ch = line[index];
    if (ch !== " " && ch !== "\t") return false;
    index += 1;
  }
  return true;
}

export function isOrfMarkdownFenceLine(line: string) {
  return parseFenceOpening(line) !== null;
}

// Linear O(n) ATX heading parser: trims trailing horizontal spaces and strips closing `#`
// sequences only when separated by whitespace (so `# C#` stays `C#`).
function parseHeading(line: string) {
  const prefixMatch = /^ {0,3}(#{1,6})[ \t]+/.exec(line);
  if (!prefixMatch) return null;

  const contentStart = prefixMatch[0].length;
  let end = line.length;
  while (end > contentStart && (line[end - 1] === " " || line[end - 1] === "\t")) {
    end -= 1;
  }

  let hashStart = end;
  while (hashStart > contentStart && line[hashStart - 1] === "#") {
    hashStart -= 1;
  }

  if (
    hashStart < end
    && (hashStart === contentStart || line[hashStart - 1] === " " || line[hashStart - 1] === "\t")
  ) {
    end = hashStart;
    while (end > contentStart && (line[end - 1] === " " || line[end - 1] === "\t")) {
      end -= 1;
    }
  }

  const text = line.slice(contentStart, end);
  if (!text) return null;
  return {
    contentStart,
    level: prefixMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6,
    text,
  };
}

function isDividerLine(line: string) {
  let cursor = 0;
  let leadingSpaces = 0;
  while (cursor < line.length && line[cursor] === " " && leadingSpaces < 3) {
    cursor += 1;
    leadingSpaces += 1;
  }
  const marker = line[cursor];
  if (marker !== "-" && marker !== "*" && marker !== "_") return false;

  let count = 0;
  for (; cursor < line.length; cursor += 1) {
    const ch = line[cursor];
    if (ch === marker) {
      count += 1;
      continue;
    }
    if (ch === " " || ch === "\t") continue;
    return false;
  }
  return count >= 3;
}

function parseTaskListText(text: string): ParsedMarkdownListText {
  const prefixMatch = /^\[( |x|X)\][^\S\r\n\u2028\u2029]+/.exec(text);
  if (!prefixMatch || prefixMatch[0].length >= text.length) {
    return { checked: null, text, textOffset: 0 };
  }
  return {
    checked: (prefixMatch[1] ?? " ").toLowerCase() === "x",
    text: text.slice(prefixMatch[0].length),
    textOffset: prefixMatch[0].length,
  };
}

// Unified tab-stop (4-column) indentation calculation shared by list indentation and indented code detection.
export function leadingOrfMarkdownIndentColumns(line: string) {
  let columns = 0;
  for (const character of line) {
    if (character === " ") {
      columns += 1;
      continue;
    }
    if (character === "\t") {
      columns += 4 - (columns % 4);
      continue;
    }
    break;
  }
  return columns;
}

export function parseOrfIndentedCodeLine(line: string) {
  let columns = 0;
  let index = 0;
  while (index < line.length && columns < 4) {
    const ch = line[index];
    if (ch === " ") {
      columns += 1;
      index += 1;
    } else if (ch === "\t") {
      columns += 4 - (columns % 4);
      index += 1;
    } else {
      return null;
    }
  }
  return columns >= 4 ? line.slice(index) : null;
}

function stripContinuationIndentWithOffset(line: string, parentIndent: number) {
  const maxStrip = parentIndent + 4;
  let columns = 0;
  let index = 0;
  while (index < line.length && columns < maxStrip) {
    const ch = line[index];
    if (ch === " ") {
      columns += 1;
      index += 1;
    } else if (ch === "\t") {
      const nextColumns = columns + (4 - (columns % 4));
      if (nextColumns > maxStrip) break;
      columns = nextColumns;
      index += 1;
    } else {
      break;
    }
  }
  let end = line.length;
  while (end > index && (line[end - 1] === " " || line[end - 1] === "\t")) end -= 1;
  return { start: index, text: line.slice(index, end) };
}

// Linear O(n) list-item prefix scanner: matches horizontal indent + marker (including fullwidth `\u3000`
// and NBSP `\u00a0`, excluding line separators `\r`/`\n`/`\u2028`/`\u2029`) without `.+$` backtracking.
export function parseListItem(line: string, allowEmpty = false) {
  const indent = leadingOrfMarkdownIndentColumns(line);
  const unordered = /^[^\S\r\n\u2028\u2029]*[-*+][^\S\r\n\u2028\u2029]+/.exec(line);
  if (unordered && (allowEmpty || unordered[0].length < line.length)) {
    const parsed = parseTaskListText(line.slice(unordered[0].length));
    return {
      checked: parsed.checked,
      indent,
      ordered: false,
      start: undefined,
      text: parsed.text,
      markerEnd: unordered[0].length,
      textStart: unordered[0].length + parsed.textOffset,
    };
  }

  const parenthesized = /^[^\S\r\n\u2028\u2029]*[（(](\d{1,9})[）)][^\S\r\n\u2028\u2029]+/.exec(line);
  if (parenthesized && (allowEmpty || parenthesized[0].length < line.length)) {
    const parsed = parseTaskListText(line.slice(parenthesized[0].length));
    return {
      checked: parsed.checked,
      indent,
      ordered: true,
      start: Number(parenthesized[1]),
      text: parsed.text,
      markerEnd: parenthesized[0].length,
      textStart: parenthesized[0].length + parsed.textOffset,
    };
  }

  const ordered = /^[^\S\r\n\u2028\u2029]*(\d{1,9})[.)、．。][^\S\r\n\u2028\u2029]+/.exec(line);
  if (ordered && (allowEmpty || ordered[0].length < line.length)) {
    const parsed = parseTaskListText(line.slice(ordered[0].length));
    return {
      checked: parsed.checked,
      indent,
      ordered: true,
      start: Number(ordered[1]),
      text: parsed.text,
      markerEnd: ordered[0].length,
      textStart: ordered[0].length + parsed.textOffset,
    };
  }
  return null;
}

function pushListContinuationLine(segments: OrfMarkdownListItemSegment[], line: string) {
  const last = segments[segments.length - 1];
  if (last?.kind === "continuation") {
    last.lines.push(line);
    return;
  }
  segments.push({ kind: "continuation", lines: [line] });
}

function parseListBlock(
  lines: string[],
  startIndex: number,
  depth: number,
  listSlotKey: string,
  offsetCtx: OffsetTrackingContext | null,
): { list: OrfMarkdownList; nextIndex: number } | null {
  const first = parseListItem(lines[startIndex] ?? "");
  if (!first) return null;

  const indent = first.indent;
  const ordered = first.ordered;
  const items: OrfMarkdownListItem[] = [];
  let index = startIndex;

  while (index < lines.length) {
    const current = parseListItem(lines[index] ?? "");
    if (!current) break;
    // Always preserve same-indent ordered/unordered list splits (even at depth 8);
    // only flatten over-deep children (`current.indent > indent`) when `depth === MAX_LIST_NESTING_DEPTH`.
    if (current.indent < indent) break;
    if (current.indent === indent && current.ordered !== ordered) break;
    if (current.indent > indent && depth < MAX_LIST_NESTING_DEPTH) break;

    const itemIdx = items.length;
    const item: OrfMarkdownListItem = {
      checked: current.checked,
      segments: [],
      text: current.text,
    };
    if (offsetCtx) {
      offsetCtx.slots.push({
        docStart: offsetCtx.lineStarts[index]! + current.textStart,
        slotKey: `${listSlotKey}:i:${itemIdx}`,
        text: current.text,
      });
    }
    index += 1;

    while (index < lines.length) {
      const line = lines[index] ?? "";
      if (!line.trim()) break;

      const nested = parseListItem(line);
      if (nested) {
        if (nested.indent > indent && depth < MAX_LIST_NESTING_DEPTH) {
          const segIdx = item.segments.length;
          const nestedBlock = parseListBlock(lines, index, depth + 1, `${listSlotKey}:i:${itemIdx}:s:${segIdx}`, offsetCtx);
          if (!nestedBlock) break;
          item.segments.push({ kind: "list", list: nestedBlock.list });
          index = nestedBlock.nextIndex;
          continue;
        }
        break;
      }

      if (leadingOrfMarkdownIndentColumns(line) > indent) {
        const stripped = stripContinuationIndentWithOffset(line, indent);
        const last = item.segments[item.segments.length - 1];
        const segIdx = last?.kind === "continuation" ? item.segments.length - 1 : item.segments.length;
        const contLineIdx = last?.kind === "continuation" ? last.lines.length : 0;
        pushListContinuationLine(item.segments, stripped.text);
        if (offsetCtx) {
          offsetCtx.slots.push({
            docStart: offsetCtx.lineStarts[index]! + stripped.start,
            slotKey: `${listSlotKey}:i:${itemIdx}:s:${segIdx}:c:${contLineIdx}`,
            text: stripped.text,
          });
        }
        index += 1;
        continue;
      }

      break;
    }

    items.push(item);
  }

  return {
    list: {
      items,
      ordered,
      start: ordered ? first.start : undefined,
    },
    nextIndex: index,
  };
}

type SplitTableCell = {
  charEnds: number[];
  charStarts: number[];
  docStart: number;
  text: string;
};

function splitTableRowInternal(line: string, lineDocStart: number, trackOffsets: boolean): { cells: string[]; tracked?: SplitTableCell[] } {
  let rawStart = 0;
  let rawEnd = line.length;
  while (rawStart < rawEnd && /\s/.test(line[rawStart]!)) rawStart += 1;
  while (rawEnd > rawStart && /\s/.test(line[rawEnd - 1]!)) rawEnd -= 1;

  if (rawStart < rawEnd && line[rawStart] === "|") rawStart += 1;
  if (rawEnd > rawStart && line[rawEnd - 1] === "|" && !isEscapedOrfMarkdownToken(line.slice(rawStart, rawEnd), rawEnd - rawStart - 1)) {
    rawEnd -= 1;
  }

  const cells: string[] = [];
  const tracked: SplitTableCell[] | undefined = trackOffsets ? [] : undefined;

  let cellStart = rawStart;
  let cellChars = "";
  let cellStarts: number[] = [];
  let cellEnds: number[] = [];

  const flushCell = () => {
    let trimStart = 0;
    let trimEnd = cellChars.length;
    while (trimStart < trimEnd && /\s/.test(cellChars[trimStart]!)) trimStart += 1;
    while (trimEnd > trimStart && /\s/.test(cellChars[trimEnd - 1]!)) trimEnd -= 1;
    const trimmed = cellChars.slice(trimStart, trimEnd);
    cells.push(trimmed);
    if (tracked) {
      const slicedStarts = cellStarts.slice(trimStart, trimEnd);
      const slicedEnds = cellEnds.slice(trimStart, trimEnd);
      tracked.push({
        charEnds: slicedEnds,
        charStarts: slicedStarts,
        docStart: slicedStarts[0] ?? lineDocStart + cellStart + trimStart,
        text: trimmed,
      });
    }
    cellChars = "";
    cellStarts = [];
    cellEnds = [];
  };

  for (let pos = rawStart; pos < rawEnd; pos += 1) {
    const character = line[pos] ?? "";
    if (character === "\\" && pos + 1 < rawEnd) {
      const next = line[pos + 1] ?? "";
      if (next === "|") {
        cellChars += "|";
        if (tracked) {
          cellStarts.push(lineDocStart + pos);
          cellEnds.push(lineDocStart + pos + 2);
        }
        pos += 1;
        continue;
      }
      if (next === "\\") {
        cellChars += "\\\\";
        if (tracked) {
          cellStarts.push(lineDocStart + pos, lineDocStart + pos + 1);
          cellEnds.push(lineDocStart + pos + 1, lineDocStart + pos + 2);
        }
        pos += 1;
        continue;
      }
      cellChars += "\\";
      if (tracked) {
        cellStarts.push(lineDocStart + pos);
        cellEnds.push(lineDocStart + pos + 1);
      }
      continue;
    }
    if (character === "|") {
      flushCell();
      cellStart = pos + 1;
      continue;
    }
    cellChars += character;
    if (tracked) {
      cellStarts.push(lineDocStart + pos);
      cellEnds.push(lineDocStart + pos + 1);
    }
  }
  flushCell();
  return { cells, tracked };
}

export function splitOrfMarkdownTableRow(line: string) {
  return splitTableRowInternal(line, 0, false).cells;
}

function tableAlignmentForDelimiter(cell: string): OrfMarkdownTableAlignment | undefined {
  const delimiter = cell.trim();
  if (!/^:?-{3,}:?$/.test(delimiter)) return undefined;
  if (delimiter.startsWith(":") && delimiter.endsWith(":")) return "center";
  if (delimiter.endsWith(":")) return "right";
  if (delimiter.startsWith(":")) return "left";
  return null;
}

function parseMarkdownTable(
  lines: string[],
  startIndex: number,
  tableSlotKey: string,
  offsetCtx: OffsetTrackingContext | null,
  forEditing = false,
): { nextIndex: number; table: OrfMarkdownTable } | null {
  const headerLine = lines[startIndex] ?? "";
  const delimiterLine = lines[startIndex + 1] ?? "";
  if (!headerLine.includes("|") || !delimiterLine.includes("|")) return null;
  const headerSplit = splitTableRowInternal(headerLine, offsetCtx ? offsetCtx.lineStarts[startIndex]! : 0, offsetCtx !== null);
  const headers = headerSplit.cells;
  const delimiterCells = splitOrfMarkdownTableRow(delimiterLine);
  if (headers.length < 2 || delimiterCells.length !== headers.length) return null;
  const alignments = delimiterCells.map(tableAlignmentForDelimiter);
  if (alignments.some((alignment) => alignment === undefined)) return null;

  if (offsetCtx && headerSplit.tracked) {
    for (let col = 0; col < headerSplit.tracked.length; col += 1) {
      const cell = headerSplit.tracked[col]!;
      offsetCtx.slots.push({
        charEnds: cell.charEnds,
        charStarts: cell.charStarts,
        docStart: cell.docStart,
        slotKey: `${tableSlotKey}:h:${col}`,
        text: cell.text,
      });
    }
  }

  // Keep only actual cells parsed from each row to prevent quadratic memory/output amplification.
  const rows: string[][] = [];
  let index = startIndex + 2;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim() || !line.includes("|")) break;
    const rowSplit = splitTableRowInternal(line, offsetCtx ? offsetCtx.lineStarts[index]! : 0, offsetCtx !== null);
    const rowIdx = rows.length;
    if (forEditing && rowSplit.cells.length > headers.length) {
      throw new RangeError(`表格第 ${rowIdx + 2} 行与表头列数不同，无法无损编辑`);
    }
    const cells = rowSplit.cells.length > headers.length ? rowSplit.cells.slice(0, headers.length) : rowSplit.cells;
    rows.push(cells);
    if (offsetCtx && rowSplit.tracked) {
      const count = Math.min(rowSplit.tracked.length, headers.length);
      for (let col = 0; col < count; col += 1) {
        const cell = rowSplit.tracked[col]!;
        offsetCtx.slots.push({
          charEnds: cell.charEnds,
          charStarts: cell.charStarts,
          docStart: cell.docStart,
          slotKey: `${tableSlotKey}:r:${rowIdx}:c:${col}`,
          text: cell.text,
        });
      }
    }
    index += 1;
  }

  return {
    nextIndex: index,
    table: {
      alignments: alignments as OrfMarkdownTableAlignment[],
      headers,
      rows,
    },
  };
}

type ProtectedLine = "code" | "table";

export function protectedOrfMarkdownLines(lines: string[]) {
  const protectedLines = new Array<ProtectedLine | undefined>(lines.length);
  parseBlocksInternal(lines, "", 0, null, protectedLines);
  return protectedLines;
}

function parseBlocksInternal(
  lines: string[],
  keyPrefix: string,
  quoteDepth: number,
  offsetCtx: OffsetTrackingContext | null,
  protectedLines?: (ProtectedLine | undefined)[],
  firstLine = 0,
  forEditing = false,
): OrfMarkdownBlock[] {
  const blocks: OrfMarkdownBlock[] = [];
  let index = 0;
  let keyIndex = 0;
  let sawBlankLine = false;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      sawBlankLine = true;
      index += 1;
      continue;
    }

    const blockStart = firstLine + index;
    const blankLineBefore = blocks.length > 0 && sawBlankLine;
    sawBlankLine = false;

    // Top-level indented code (>= 4 columns, including space+tab) takes precedence over top-level lists and attachments.
    const indentedCodeLine = parseOrfIndentedCodeLine(line);
    if (indentedCodeLine !== null) {
      const content = [indentedCodeLine];
      index += 1;
      while (index < lines.length) {
        const nextCodeLine = parseOrfIndentedCodeLine(lines[index] ?? "");
        if (nextCodeLine === null) break;
        content.push(nextCodeLine);
        index += 1;
      }
      protectedLines?.fill("code", blockStart, firstLine + index);
      blocks.push({ blankLineBefore, kind: "code", content: content.join("\n"), key: `${keyPrefix}code:${keyIndex}`, language: null });
      keyIndex += 1;
      continue;
    }

    const attachment = parseOrfAttachmentMarkdownToken(line);
    if (attachment) {
      const token = line.trim();
      const key = `${keyPrefix}attachment:${keyIndex}`;
      if (offsetCtx) {
        let trimOffset = 0;
        while (trimOffset < line.length && /\s/.test(line[trimOffset]!)) trimOffset += 1;
        offsetCtx.slots.push({
          docStart: offsetCtx.lineStarts[index]! + trimOffset,
          slotKey: key,
          text: token,
        });
      }
      blocks.push({ blankLineBefore, kind: "attachment", key, reference: attachment, token });
      keyIndex += 1;
      index += 1;
      continue;
    }

    const heading = parseHeading(line);
    if (heading) {
      const key = `${keyPrefix}heading:${keyIndex}`;
      if (offsetCtx) {
        offsetCtx.slots.push({
          docStart: offsetCtx.lineStarts[index]! + heading.contentStart,
          slotKey: key,
          text: heading.text,
        });
      }
      blocks.push({ blankLineBefore, kind: "heading", key, level: heading.level, text: heading.text });
      keyIndex += 1;
      index += 1;
      continue;
    }

    if (isDividerLine(line)) {
      blocks.push({ blankLineBefore, kind: "divider", key: `${keyPrefix}divider:${keyIndex}` });
      keyIndex += 1;
      index += 1;
      continue;
    }

    const listKey = `${keyPrefix}list:${keyIndex}`;
    const list = parseListBlock(lines, index, 1, listKey, offsetCtx);
    if (list) {
      blocks.push({ blankLineBefore, kind: "list", key: listKey, list: list.list });
      keyIndex += 1;
      index = list.nextIndex;
      continue;
    }

    const fenceOpening = parseFenceOpening(line, forEditing);
    if (fenceOpening) {
      const opening = index;
      const content: string[] = [];
      index += 1;
      while (index < lines.length && !isClosingFenceLine(lines[index] ?? "", fenceOpening.fenceLength)) {
        content.push(lines[index] ?? "");
        index += 1;
      }
      const closed = index < lines.length;
      if (closed) index += 1;
      if (offsetCtx) {
        offsetCtx.fences.push({
          start: offsetCtx.lineStarts[opening]!,
          end: offsetCtx.lineStarts[index - 1]! + lines[index - 1]!.length,
          closed,
        });
      }
      protectedLines?.fill("code", blockStart, firstLine + index);
      blocks.push({
        blankLineBefore,
        kind: "code",
        content: content.join("\n"),
        key: `${keyPrefix}code:${keyIndex}`,
        language: fenceOpening.language,
      });
      keyIndex += 1;
      continue;
    }

    if (quoteDepth < MAX_QUOTE_NESTING_DEPTH && /^ {0,3}>/.test(line)) {
      const quoteLines: string[] = [];
      const quoteLineStarts: number[] = [];
      while (index < lines.length && /^ {0,3}>/.test(lines[index] ?? "")) {
        const rawQuoteLine = lines[index] ?? "";
        const strippedPrefix = /^ {0,3}> ?/.exec(rawQuoteLine);
        const prefixLen = strippedPrefix ? strippedPrefix[0].length : 0;
        quoteLines.push(rawQuoteLine.slice(prefixLen));
        if (offsetCtx) quoteLineStarts.push(offsetCtx.lineStarts[index]! + prefixLen);
        index += 1;
      }
      const quoteKey = `${keyPrefix}quote:${keyIndex}`;
      // Still parse all non-quote blocks (code, tables, lists, headings) inside the 4th blockquote;
      // only further nested `>` creation is gated by `quoteDepth < MAX_QUOTE_NESTING_DEPTH`.
      const nestedBlocks = parseBlocksInternal(
        quoteLines,
        `${quoteKey}:`,
        quoteDepth + 1,
        offsetCtx ? { ...offsetCtx, lineStarts: quoteLineStarts } : null,
        protectedLines,
        blockStart,
        forEditing,
      );
      blocks.push({ blankLineBefore, blocks: nestedBlocks, kind: "quote", key: quoteKey, lines: quoteLines });
      keyIndex += 1;
      continue;
    }

    const tableKey = `${keyPrefix}table:${keyIndex}`;
    const table = parseMarkdownTable(lines, index, tableKey, offsetCtx, forEditing);
    if (table) {
      blocks.push({ blankLineBefore, kind: "table", key: tableKey, table: table.table });
      keyIndex += 1;
      index = table.nextIndex;
      protectedLines?.fill("table", blockStart, firstLine + index);
      continue;
    }

    const paragraphKey = `${keyPrefix}paragraph:${keyIndex}`;
    const paragraphLines: string[] = [];
    while (index < lines.length) {
      const nextLine = lines[index] ?? "";
      if (
        !nextLine.trim()
        || parseOrfIndentedCodeLine(nextLine) !== null
        || parseOrfAttachmentMarkdownToken(nextLine)
        || parseFenceOpening(nextLine) !== null
        || (quoteDepth < MAX_QUOTE_NESTING_DEPTH && /^ {0,3}>/.test(nextLine))
        || parseListItem(nextLine)
        || parseHeading(nextLine)
        || isDividerLine(nextLine)
        || parseMarkdownTable(lines, index, "", null)
      ) {
        break;
      }
      if (offsetCtx) {
        offsetCtx.slots.push({
          docStart: offsetCtx.lineStarts[index]!,
          slotKey: `${paragraphKey}:l:${paragraphLines.length}`,
          text: nextLine,
        });
      }
      paragraphLines.push(nextLine);
      index += 1;
    }
    blocks.push({ blankLineBefore, kind: "paragraph", lines: paragraphLines, key: paragraphKey });
    keyIndex += 1;
  }

  return blocks;
}

function serializeListShape(list: OrfMarkdownList): string {
  const itemShapes = list.items.map((item) => {
    const segs = item.segments.map((seg) => (seg.kind === "continuation" ? "c" : serializeListShape(seg.list))).join(",");
    return `${item.checked === null ? "n" : item.checked ? "x" : "o"}[${segs}]`;
  });
  return `${list.ordered ? `ol(${list.start ?? 1})` : "ul"}(${itemShapes.join(";")})`;
}

function serializeSingleBlockShape(block: OrfMarkdownBlock): string {
  if (block.kind === "table") {
    return `table(${block.table.headers.length}:${block.table.rows.map((r) => r.length).join(",")})`;
  }
  if (block.kind === "list") return serializeListShape(block.list);
  if (block.kind === "quote") return `quote(${block.blocks.map(serializeSingleBlockShape).join("|")})`;
  if (block.kind === "heading") return `h${block.level}`;
  return block.kind;
}

export function parseOrfMarkdownBlocks(body: string, options: { forEditing?: boolean } = {}): OrfMarkdownBlock[] {
  const lines = normalizeOrfMarkdownLineEndings(body).split("\n");
  return parseBlocksInternal(lines, "", 0, null, undefined, 0, options.forEditing);
}

export function parseOrfMarkdownDocumentStructure(normalizedBody: string): OrfMarkdownDocumentStructure {
  const lines = normalizedBody.split("\n");
  const lineStarts: number[] = [];
  let offset = 0;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }
  const slots: OrfMarkdownInlineSlot[] = [];
  const fences: OrfMarkdownFenceRange[] = [];
  const blocks = parseBlocksInternal(lines, "", 0, { fences, lineStarts, slots });
  return {
    fences,
    blockShapes: blocks.map(serializeSingleBlockShape),
    blocks,
    slots,
  };
}
