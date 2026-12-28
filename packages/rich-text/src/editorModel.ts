import { parseListItem, protectedOrfMarkdownLines } from "./blocks";
import { normalizeOrfMarkdownLineEndings } from "./tokens";

export type OrfRichTextTextRange = {
  from: number;
  to: number;
};

export type OrfRichTextLineMarkdownKind = "bullet" | "heading" | "ordered" | "quote";

export type OrfRichTextBlockKind = OrfRichTextLineMarkdownKind | "mixed" | "paragraph";

export type OrfRichTextBlockState = {
  kind: OrfRichTextBlockKind;
  label: string;
};

// Disjoint, source-ordered replacements in the original textarea coordinates.
export type OrfTextChange = OrfRichTextTextRange & { insertedLength: number };

export function inferOrfTextChange(previousText: string, nextText: string, caret = nextText.length): OrfTextChange {
  // The post-input caret disambiguates deleting one of two identical labels.
  const prefixLimit = Math.min(previousText.length, caret, caret + previousText.length - nextText.length);
  let prefixLength = 0;
  while (prefixLength < prefixLimit && previousText[prefixLength] === nextText[prefixLength]) prefixLength++;
  let previousSuffix = previousText.length;
  let nextSuffix = nextText.length;
  while (previousSuffix > prefixLength && nextSuffix > prefixLength && previousText[previousSuffix - 1] === nextText[nextSuffix - 1]) {
    previousSuffix--;
    nextSuffix--;
  }
  return { from: prefixLength, to: previousSuffix, insertedLength: nextSuffix - prefixLength };
}

export type OrfRichTextEditResult = {
  changes: OrfTextChange[];
  markdown: string;
  selection: OrfRichTextTextRange;
};

export const ORF_RICH_TEXT_BLOCK_LABELS: Record<OrfRichTextBlockKind, string> = {
  bullet: "无序列表",
  heading: "标题",
  mixed: "混合格式",
  ordered: "有序列表",
  paragraph: "Markdown",
  quote: "引用",
};

function normalizeRange(range: OrfRichTextTextRange): OrfRichTextTextRange {
  return range.from <= range.to ? range : { from: range.to, to: range.from };
}

function lineContext(markdown: string, selection: OrfRichTextTextRange) {
  const { from, to } = normalizeRange(selection);
  const lines = normalizeOrfMarkdownLineEndings(markdown).split("\n");
  const starts = [0];
  let first = 0;
  let last = 0;
  for (let index = 1; index < lines.length; index++) {
    const end = starts[index - 1]! + lines[index - 1]!.length;
    const start = end + (markdown.startsWith("\r\n", end) ? 2 : 1);
    starts.push(start);
    if (start <= from) first = index;
    if (start < to) last = index;
  }
  last = Math.max(first, last);
  const range = { from: starts[first]!, to: starts[last]! + lines[last]!.length };
  return { first, last, lines, range, starts };
}

export function selectedOrfMarkdownLineRange(markdown: string, selection: OrfRichTextTextRange) {
  return lineContext(markdown, selection).range;
}

export function isOrfMarkdownCodePosition(markdown: string, start: number) {
  const { first, lines } = lineContext(markdown, { from: start, to: start });
  return protectedOrfMarkdownLines(lines)[first] === "code";
}

export function replaceOrfMarkdownRange(markdown: string, range: OrfRichTextTextRange, value: string) {
  const normalizedRange = normalizeRange(range);
  return `${markdown.slice(0, normalizedRange.from)}${value}${markdown.slice(normalizedRange.to)}`;
}

function markerForKind(kind: OrfRichTextLineMarkdownKind, orderedIndex = 1) {
  if (kind === "heading") return "### ";
  if (kind === "ordered") return String(orderedIndex) + ". ";
  if (kind === "quote") return "> ";
  return "- ";
}

const headingMarker = /^\s{0,3}#{1,6}\s+/;
const quoteMarker = /^\s*>\s?/;

function lineMatchesKind(line: string, kind: OrfRichTextLineMarkdownKind) {
  if (kind === "heading") return headingMarker.test(line);
  if (kind === "quote") return quoteMarker.test(line);
  return parseListItem(line, true)?.ordered === (kind === "ordered");
}

function classifyLine(line: string): OrfRichTextBlockKind {
  if (!line.trim()) return "paragraph";
  if (lineMatchesKind(line, "heading")) return "heading";
  if (lineMatchesKind(line, "quote")) return "quote";
  if (lineMatchesKind(line, "bullet")) return "bullet";
  if (lineMatchesKind(line, "ordered")) return "ordered";
  return "paragraph";
}

export function getOrfRichTextBlockState(markdown: string, selection: OrfRichTextTextRange): OrfRichTextBlockState {
  const { first, last, lines } = lineContext(markdown, selection);
  const protectedLines = protectedOrfMarkdownLines(lines);
  const kinds: OrfRichTextBlockKind[] = [];
  for (let i = first; i <= last; i++) {
    const line = lines[i];
    if (line?.trim() && !protectedLines[i]) kinds.push(classifyLine(line));
  }

  if (kinds.length === 0) return { kind: "paragraph", label: ORF_RICH_TEXT_BLOCK_LABELS.paragraph };
  const firstKind = kinds[0] ?? "paragraph";
  const kind = kinds.every((item) => item === firstKind) ? firstKind : "mixed";
  return { kind, label: ORF_RICH_TEXT_BLOCK_LABELS[kind] };
}

export function applyOrfLineMarkdown(
  markdown: string,
  selection: OrfRichTextTextRange,
  kind: OrfRichTextLineMarkdownKind,
): OrfRichTextEditResult {
  const selectedRange = normalizeRange(selection);
  const { first, last, lines: allLines, range: lineRange, starts } = lineContext(markdown, selectedRange);
  const protectedLines = protectedOrfMarkdownLines(allLines);
  const lines = allLines.slice(first, last + 1);
  const editable = (line: string, index: number) => !protectedLines[first + index] && line.trim();
  const actionable = lines.filter(editable);

  if (actionable.length === 0) {
    if (lines.some((_, i) => protectedLines[first + i])) return { changes: [], markdown, selection };
    const marker = markerForKind(kind);
    return {
      changes: [{ ...selectedRange, insertedLength: marker.length }],
      markdown: replaceOrfMarkdownRange(markdown, selectedRange, marker),
      selection: { from: selectedRange.from + marker.length, to: selectedRange.from + marker.length },
    };
  }

  const allSelectedLinesAlreadyMatch = actionable.every((line) => lineMatchesKind(line, kind));
  let orderedIndex = 1;
  const changes: OrfTextChange[] = [];
  const parts: string[] = [];
  for (const [i, line] of lines.entries()) {
    const offset = starts[first + i]!;
    if (!editable(line, i)) {
      parts.push(line);
    } else {
      const indent = line.length - line.trimStart().length;
      const start = kind === "heading" ? Math.min(indent, 3) : indent;
      let end = indent;
      const marker = allSelectedLinesAlreadyMatch ? "" : markerForKind(kind, orderedIndex++);
      if (kind === "heading") {
        end = headingMarker.exec(line)?.[0].length ?? start;
      } else if (kind === "quote") {
        if (allSelectedLinesAlreadyMatch) end = quoteMarker.exec(line)![0].length;
      } else {
        // markerEnd excludes both the task checkbox and the visible content.
        end = parseListItem(line, true)?.markerEnd ?? indent;
      }
      if (line.slice(start, end) !== marker) {
        changes.push({ from: offset + start, to: offset + end, insertedLength: marker.length });
      }
      parts.push(line.slice(0, start), marker, line.slice(end));
    }
    if (i + 1 < lines.length) parts.push(markdown.slice(offset + line.length, starts[first + i + 1]));
  }
  const nextBlock = parts.join("");
  return {
    changes,
    markdown: replaceOrfMarkdownRange(markdown, lineRange, nextBlock),
    selection: { from: lineRange.from, to: lineRange.from + nextBlock.length },
  };
}

export function continueOrfMarkdownListOnEnter(markdown: string, selection: OrfRichTextTextRange): OrfRichTextEditResult | null {
  const range = normalizeRange(selection);
  if (range.from !== range.to) return null;
  const { first, lines, starts, range: lineRange } = lineContext(markdown, range);
  const protectedLines = protectedOrfMarkdownLines(lines);
  if (protectedLines[first]) return null;
  const line = lines[first]!;
  const item = parseListItem(line, true);
  if (!item || range.from - lineRange.from < item.textStart) return null;

  const indent = line.slice(0, line.length - line.trimStart().length);
  if (!item.text.trim()) {
    const cursor = lineRange.from + indent.length;
    return {
      changes: [{ ...lineRange, insertedLength: indent.length }],
      markdown: replaceOrfMarkdownRange(markdown, lineRange, indent),
      selection: { from: cursor, to: cursor },
    };
  }

  const marker = line.slice(indent.length, item.markerEnd).trimEnd();
  let nextNumber = (item.start ?? 0) + 1;
  const nextMarker = marker.replace(/\d+/, String(nextNumber));
  const lineBreak = markdown.includes("\r\n") ? "\r\n" : "\n";
  const insert = lineBreak + indent + nextMarker + " ";
  const changes: OrfTextChange[] = [{ ...range, insertedLength: insert.length }];
  const parts = [markdown.slice(0, range.from), insert];
  let cursor = range.from;
  if (item.ordered) {
    for (let i = first + 1; i < lines.length; i++) {
      const following = lines[i]!;
      const sibling = parseListItem(following, true);
      if (!sibling?.ordered || sibling.indent !== item.indent || protectedLines[i]) break;
      const number = /\d+/.exec(following)!;
      const from = starts[i]! + number.index;
      const to = from + number[0].length;
      const prefix = String(++nextNumber);
      parts.push(markdown.slice(cursor, from), prefix);
      changes.push({ from, to, insertedLength: prefix.length });
      cursor = to;
    }
  }
  parts.push(markdown.slice(cursor));
  const position = range.from + insert.length;
  return { changes, markdown: parts.join(""), selection: { from: position, to: position } };
}

export type OrfTextReferenceRange = {
  end: number;
  start: number;
};

export function reconcileDraftRanges<TReference extends OrfTextReferenceRange>(
  nextText: string,
  references: TReference[],
  textForReference: (reference: TReference) => string,
  changes: readonly OrfTextChange[],
) {
  // References and changes are both in source order. Consume each change once.
  let delta = 0;
  let index = 0;
  const kept: TReference[] = [];
  for (const reference of references) {
    while (index < changes.length && changes[index]!.to <= reference.start) {
      const change = changes[index++]!;
      delta += change.insertedLength - (change.to - change.from);
    }
    if (index < changes.length && changes[index]!.from < reference.end) continue;
    const start = reference.start + delta;
    const end = reference.end + delta;
    if (nextText.slice(start, end) === textForReference(reference)) {
      kept.push(delta ? { ...reference, start, end } : reference);
    }
  }
  return kept;
}
