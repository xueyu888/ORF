import { type Mark, type Node } from "prosemirror-model";
import {
  parseOrfMarkdownBlocks,
  type OrfMarkdownBlock,
  type OrfMarkdownList,
  type OrfMarkdownTable,
} from "../blocks";
import { parseOrfInlineMarkdown, type OrfInlineMarkdownNode } from "../inlineParser";
import {
  escapeOrfMarkdownPortableText,
  encodeInlineCodeContent,
  hrefForOrfAutolink,
  serializeMarkdownLinkHref,
} from "../inlineHref";
import {
  orfAttachmentMarkdown,
  orfMentionMarkdown,
  type OrfAttachmentReference,
} from "../tokens";
import { orfSchema as schema } from "./schema";

const { nodes, marks } = schema;
// Only a complete non-table text block may be empty. A real line break always uses <br>.
const emptyBlock = "<br />";

function attachment(reference: OrfAttachmentReference, block: boolean, styles?: readonly Mark[]) {
  const id = reference.kind === "attached" ? reference.attachmentId : reference.pendingAttachmentId;
  return (block ? nodes.attachmentBlock : nodes.attachmentInline).create(
    { kind: reference.kind, id, alt: reference.alt }, null, styles,
  );
}

function appendInline(result: Node[], inline: OrfInlineMarkdownNode[], styles: readonly Mark[]) {
  for (const part of inline) {
    switch (part.kind) {
      case "text":
        if (part.text) result.push(schema.text(part.text, styles));
        break;
      case "hardBreak":
        result.push(nodes.hardBreak.create(null, null, styles));
        break;
      case "mention":
        result.push(nodes.mention.create(part.reference, null, styles));
        break;
      case "attachment":
        result.push(attachment(part.reference, false, styles));
        break;
      case "autolink": {
        const href = serializeMarkdownLinkHref(hrefForOrfAutolink(part.text) ?? "");
        result.push(schema.text(part.text, href ? marks.link.create({ href }).addToSet(styles) : styles));
        break;
      }
      case "externalImage":
        if (part.children.length === 0) {
          result.push(schema.text(part.raw, styles));
          break;
        }
        result.push(schema.text("!", styles));
        appendInline(result, part.children, marks.link.create({ href: serializeMarkdownLinkHref(part.href) }).addToSet(styles));
        break;
      case "link":
        appendInline(result, part.children, marks.link.create({ href: serializeMarkdownLinkHref(part.href) }).addToSet(styles));
        break;
      case "code":
        result.push(schema.text(part.text, marks.code.create().addToSet(styles)));
        break;
      case "bold":
      case "italic":
      case "strike": {
        const key = part.kind === "bold" ? "strong" : part.kind === "italic" ? "em" : "strike";
        appendInline(result, part.children, marks[key].create().addToSet(styles));
        break;
      }
    }
  }
}

function decodeLines(lines: string[], cell = false) {
  const content: Node[] = [];
  if (!cell && lines.length === 1 && lines[0] === emptyBlock) return content;
  lines.forEach((line, index) => {
    if (index) content.push(nodes.hardBreak.create());
    appendInline(content, parseOrfInlineMarkdown(line), []);
  });
  return content;
}

function decodeList(list: OrfMarkdownList): Node {
  const items = list.items.map(item => {
    const children = [nodes.paragraph.create(null, decodeLines([item.text]))];
    for (const segment of item.segments) {
      if (segment.kind === "list") children.push(decodeList(segment.list));
      else for (const line of segment.lines) children.push(nodes.paragraph.create(null, decodeLines([line])));
    }
    return nodes.listItem.create({ checked: item.checked }, children);
  });
  return list.ordered ? nodes.orderedList.create({ start: list.start }, items) : nodes.bulletList.create(null, items);
}

function decodeTable(table: OrfMarkdownTable) {
  // Padding sparse, wide rows must not turn a linear source into a quadratic document.
  const present = table.rows.reduce((count, row) => count + row.length, table.headers.length);
  if (table.headers.length * (table.rows.length + 1) > present * 2) {
    throw new RangeError("表格缺少过多单元格，无法安全编辑");
  }
  const rows = [table.headers, ...table.rows].map((row, rowIndex) => {
    const type = rowIndex ? nodes.tableCell : nodes.tableHeader;
    return nodes.tableRow.create(null, table.alignments.map((align, column) =>
      type.create({ align }, decodeLines([row[column] ?? ""], true))));
  });
  return nodes.table.create(null, rows);
}

function decodeBlocks(blocks: OrfMarkdownBlock[]): Node[] {
  if (!blocks.length) return [nodes.paragraph.create()];
  return blocks.map(block => {
    switch (block.kind) {
      case "paragraph": return nodes.paragraph.create(null, decodeLines(block.lines));
      case "heading": return nodes.heading.create({ level: block.level }, decodeLines([block.text]));
      case "code": return nodes.codeBlock.create({ language: block.language }, block.content ? schema.text(block.content) : null);
      case "quote": return nodes.blockquote.create(null, decodeBlocks(block.blocks));
      case "divider": return nodes.horizontalRule.create();
      case "attachment": return attachment(block.reference, true);
      case "list": return decodeList(block.list);
      case "table": return decodeTable(block.table);
    }
  });
}

export function decodeOrfMarkdownToDocument(markdown: string): Node {
  const blocks = parseOrfMarkdownBlocks(markdown, { forEditing: true });
  return nodes.doc.create(null, decodeBlocks(blocks));
}

function encodeAttachment(node: Node) {
  const { kind, id, alt } = node.attrs;
  return orfAttachmentMarkdown(kind === "attached"
    ? { kind, attachmentId: id, alt }
    : { kind, pendingAttachmentId: id, alt });
}

function delimiter(mark: Mark, closing: boolean, italic: string) {
  if (mark.type === marks.link) {
    if (!closing) return "[";
    const href = serializeMarkdownLinkHref(mark.attrs.href);
    if (!href) throw new RangeError("链接地址无效");
    return "](" + href + ")";
  }
  if (mark.type === marks.strong) return "**";
  if (mark.type === marks.em) return italic;
  return "~~";
}

function preserveSpace(space: string) {
  return "&#" + space.charCodeAt(0) + ";";
}

function encodeInline(block: Node, cell = false) {
  const chunks: string[] = [];
  // At adjacent or crossing emphasis boundaries, distinct delimiters keep
  // the end of one style from merging with the start of the next one.
  const italic = block.children.some((node, index) => {
    if (!index) return false;
    const previous = block.child(index - 1);
    return (marks.em.isInSet(previous.marks) && marks.strong.isInSet(node.marks))
      || (marks.strong.isInSet(previous.marks) && marks.em.isInSet(node.marks));
  }) ? "_" : "*";
  let open: readonly Mark[] = [];
  const changeMarks = (next: readonly Mark[]) => {
    let shared = 0;
    while (shared < open.length && shared < next.length && open[shared]!.eq(next[shared]!)) shared++;
    for (let i = open.length - 1; i >= shared; i--) chunks.push(delimiter(open[i]!, true, italic));
    for (let i = shared; i < next.length; i++) chunks.push(delimiter(next[i]!, false, italic));
    open = next;
  };

  block.forEach((node, _, index) => {
    const code = marks.code.isInSet(node.marks);
    changeMarks(code ? code.removeFromSet(node.marks) : node.marks);
    if (node.type === nodes.hardBreak) {
      chunks.push("<br>");
    } else if (node.type === nodes.mention) {
      chunks.push(orfMentionMarkdown({ userId: node.attrs.userId, label: node.attrs.label }));
    } else if (node.type === nodes.attachmentInline) {
      chunks.push(encodeAttachment(node));
    } else if (code) {
      chunks.push(encodeInlineCodeContent(node.text!));
    } else {
      // A leading/trailing space may be consumed by a block prefix, table trim
      // or emphasis delimiter. Escape just the boundary, not the entire run.
      let text = escapeOrfMarkdownPortableText(node.text!);
      if (index === 0 || node.marks.some(mark => !mark.isInSet(block.child(index - 1).marks))) {
        text = text.replace(/^[ \t\u00a0\u3000]/, preserveSpace);
      }
      if (index === block.childCount - 1 || node.marks.some(mark => !mark.isInSet(block.child(index + 1).marks))) {
        text = text.replace(/[ \t\u00a0\u3000]$/, preserveSpace);
      }
      if (marks.strong.isInSet(node.marks) || marks.em.isInSet(node.marks)) text = text.replace(/^\//, "\\/");
      chunks.push(text);
    }
  });
  changeMarks([]);
  let result = chunks.join("");
  if (cell) return result.replace(/(\\*)\|/g, (_, slashes: string) => slashes + (slashes.length % 2 ? "|" : "\\|"));
  if (!result) return emptyBlock;
  if (block.type === nodes.heading) return result.replace(/#$/, "\\#");
  // Escape literal text which would otherwise re-open a structural block.
  result = result.replace(/^[#>+-]/, "\\$&");
  return result.replace(/^([（(]?\d{1,9}[）).、．。])([ \t\u00a0\u3000])/, (_, marker, space) => marker + preserveSpace(space));
}

function encodeList(list: Node, depth: number): string {
  const indent = "  ".repeat(depth);
  const lines: string[] = [];
  list.forEach((item, _, index) => {
    const order = list.attrs.start + index;
    const marker = list.type === nodes.bulletList ? "-" : (order <= 999999999 ? order : list.attrs.start) + ".";
    const task = item.attrs.checked === null ? "" : item.attrs.checked ? "[x] " : "[ ] ";
    lines.push(indent + marker + " " + task + encodeInline(item.firstChild!));
    item.forEach((child, _, childIndex) => {
      if (!childIndex) return;
      lines.push(child.type === nodes.paragraph
        ? indent + "  " + encodeInline(child)
        : encodeList(child, depth + 1));
    });
  });
  return lines.join("\n");
}

function encodeTable(table: Node) {
  const row = (parts: string[]) => "| " + parts.join(" | ") + " |";
  const lines: string[] = [];
  table.forEach((current, _, index) => {
    const cells = current.content.content;
    lines.push(row(cells.map(cell => encodeInline(cell, true))));
    if (!index) {
      lines.push(row(cells.map(cell => {
        switch (cell.attrs.align) {
          case "left": return ":---";
          case "right": return "---:";
          case "center": return ":---:";
          default: return "---";
        }
      })));
    }
  });
  return lines.join("\n");
}

function encodeBlock(block: Node): string {
  switch (block.type) {
    case nodes.paragraph: return encodeInline(block);
    case nodes.heading: return "#".repeat(block.attrs.level) + " " + encodeInline(block);
    case nodes.codeBlock: {
      const text = block.textContent;
      let width = 3;
      for (const run of text.matchAll(/`+/g)) width = Math.max(width, run[0].length + 1);
      const fence = "`".repeat(width);
      return fence + (block.attrs.language ?? "") + "\n" + text + "\n" + fence;
    }
    case nodes.horizontalRule: return "---";
    case nodes.attachmentBlock: return encodeAttachment(block);
    case nodes.bulletList:
    case nodes.orderedList: return encodeList(block, 0);
    case nodes.blockquote: return block.content.content.map(encodeBlock).join("\n\n").replace(/^/gm, "> ");
    case nodes.table: return encodeTable(block);
    default: throw new RangeError("无法将此节点表示为 ORF Markdown");
  }
}

// Immutable top-level blocks are the units of serialization. A block that has
// not changed since the last edit needs neither re-encoding nor re-parsing.
const serialized = new WeakMap<Node, string>();

export function encodeOrfDocumentToMarkdown(doc: Node): string {
  if (doc.type !== nodes.doc || !doc.childCount) throw new RangeError("无效的 ORF 文档");
  if (doc.childCount === 1 && doc.firstChild!.type === nodes.paragraph && !doc.firstChild!.childCount) return "";
  return doc.content.content.map(block => {
    const cached = serialized.get(block);
    if (cached !== undefined) return cached;
    block.check();
    const markdown = encodeBlock(block);
    const decoded = decodeOrfMarkdownToDocument(markdown);
    if (decoded.childCount !== 1 || !decoded.firstChild!.eq(block)) {
      throw new RangeError("当前格式无法无损保存为 ORF Markdown，请调整格式");
    }
    serialized.set(block, markdown);
    return markdown;
  }).join("\n\n");
}
