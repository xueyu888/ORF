import { MAX_LIST_NESTING_DEPTH, leadingOrfMarkdownIndentColumns, parseListItem, protectedOrfMarkdownLines } from "./blocks";
import { normalizeOrfMarkdownLineEndings } from "./tokens";

const unorderedClipboardMarkers = new Set(["•", "·", "●", "○", "▪", "▫", "–", "—"]);
const markdownBlockStarterPattern = /^\s*(#{1,6}\s+|>|```|[-*_](?:\s*[-*_]){2,}\s*$|\|)/;

function normalizeIndent(rawIndent: string) {
  return " ".repeat(leadingOrfMarkdownIndentColumns(rawIndent));
}

function normalizeOrderedClipboardLine(indent: string, content: string) {
  const parenthesized = content.match(/^[（(](\d{1,6})[）)]\s*(.+)$/);
  if (parenthesized) {
    return `${indent}${parenthesized[1]}. ${(parenthesized[2] ?? "").trimStart()}`;
  }

  const delimited = content.match(/^(\d{1,6})([.)、．。])(?:\s+|(?=[^\d\s]))(.+)$/);
  if (!delimited) return null;
  return `${indent}${delimited[1]}. ${(delimited[3] ?? "").trimStart()}`;
}

function normalizeUnorderedClipboardLine(indent: string, content: string) {
  const marker = content[0] ?? "";
  if (!unorderedClipboardMarkers.has(marker)) return null;
  const rest = content.slice(1).trimStart();
  return rest ? `${indent}- ${rest}` : null;
}

export function normalizeOrfRichTextClipboardLine(line: string) {
  let end = line.length;
  while (end > 0 && (line[end - 1] === " " || line[end - 1] === "\t")) end -= 1;
  const withoutTrailingSpace = line.slice(0, end);
  const match = withoutTrailingSpace.match(/^([ \t]*)(.*)$/);
  const indent = normalizeIndent(match?.[1] ?? "");
  const content = match?.[2] ?? "";
  return normalizeOrderedClipboardLine(indent, content)
    ?? normalizeUnorderedClipboardLine(indent, content)
    ?? `${indent}${content}`;
}

export function normalizePastedOrfRichText(text: string) {
  const lines = normalizeOrfMarkdownLineEndings(text).split("\n");
  const protectedLines = protectedOrfMarkdownLines(lines);
  // Preserve explicit parent continuations after a child. Do not multiply an
  // arbitrarily wide pasted indent by the number of subsequent short lines.
  const indents: number[] = [];
  return lines.map((raw, index) => {
    if (protectedLines[index]) {
      indents.length = 0;
      return raw;
    }
    const line = normalizeOrfRichTextClipboardLine(raw);
    const item = parseListItem(line);
    if (item) {
      while (indents.length && indents[indents.length - 1]! >= item.indent) indents.pop();
      indents.push(item.indent);
    } else if (!line.trim() || markdownBlockStarterPattern.test(line)) {
      indents.length = 0;
    } else if (indents.length) {
      const indent = leadingOrfMarkdownIndentColumns(line);
      while (indents.length > 1 && indent > indents[0]! && indent <= indents[indents.length - 1]!) indents.pop();
      const active = indents[indents.length - 1]!;
      if (indent <= active) {
        const inherited = Math.min(active, indent + 4 * MAX_LIST_NESTING_DEPTH);
        return " ".repeat(inherited + 4) + line.trimStart();
      }
    }
    return line;
  }).join("\n");
}
