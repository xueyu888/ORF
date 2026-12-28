import type { Mark, Node } from "prosemirror-model";
import { Plugin } from "prosemirror-state";
import { Transform } from "prosemirror-transform";
import { MAX_LIST_NESTING_DEPTH, MAX_QUOTE_NESTING_DEPTH } from "../blocks";
import { isAsciiWordChar } from "../inlineDelimiters";
import { orfSchema } from "./schema";

const { nodes, marks } = orfSchema;
const emphasis = [marks.strong, marks.em, marks.strike];

export function isOrfWordBoundary(doc: Node, pos: number, edge?: "start" | "end") {
  const { nodeBefore, nodeAfter } = doc.resolve(pos);
  const left = isAsciiWordChar(nodeBefore?.text?.at(-1));
  const right = isAsciiWordChar(nodeAfter?.text?.[0]);
  return edge === "start" ? !left : edge === "end" ? !right : !(left && right);
}

function checkTable(table: Node) {
  const header = table.firstChild;
  if (!header || header.childCount < 2) throw new RangeError("表格至少需要两列");
  table.forEach((row, _, index) => {
    if (row.childCount !== header.childCount) throw new RangeError("每行单元格数量必须与表头一致");
    row.forEach((cell, _, column) => {
      if (cell.type !== (index ? nodes.tableCell : nodes.tableHeader)) {
        throw new RangeError("表格第一行必须且仅能是表头");
      }
      if (cell.attrs.align !== header.child(column).attrs.align) {
        throw new RangeError("同一列的对齐方式必须一致");
      }
    });
  });
}

// A transaction reuses all unchanged ProseMirror subtrees. Skip them, including
// siblings whose positions shifted, and revisit moved content in its new context.
function normalizeChangedBlocks(transform: Transform, previous?: Node) {
  const visit = (parent: Node, old: Node | undefined, start: number, quoteDepth: number, listDepth: number) => {
    const existing = old && new Set(old.content.content);
    // Work backwards so promoting an attachment cannot invalidate earlier positions.
    let end = start + parent.content.size;
    for (let i = parent.childCount - 1; i >= 0; i--) {
      const child = parent.child(i);
      end -= child.nodeSize;
      const pos = end;
      if (existing?.has(child)) continue;
      const quotes = quoteDepth + Number(child.type === nodes.blockquote);
      const lists = listDepth + Number(child.type === nodes.bulletList || child.type === nodes.orderedList);
      if (quotes > MAX_QUOTE_NESTING_DEPTH) throw new RangeError(`引用最多嵌套 ${MAX_QUOTE_NESTING_DEPTH} 层`);
      if (lists > MAX_LIST_NESTING_DEPTH) throw new RangeError(`列表最多嵌套 ${MAX_LIST_NESTING_DEPTH} 层`);
      if (child.type === nodes.table) checkTable(child);
      if (child.isTextblock) {
        if (child.type === nodes.codeBlock) continue;
        normalizeEmphasis(transform, child, pos + 1);
        if (child.type === nodes.paragraph && parent.type !== nodes.listItem) promoteAttachments(transform, child, pos);
      } else if (!child.isLeaf) {
        const prior = old?.maybeChild(i);
        visit(child, prior?.type === child.type ? prior : undefined, pos + 1, quotes, lists);
      }
    }
  };
  visit(transform.doc, previous, 0, 0, 0);
}

// Deleting a space can leave an opening or closing delimiter inside an ASCII
// word. Extend each affected mark only to the nearest legal word boundary.
function normalizeEmphasis(tr: Transform, block: Node, start: number) {
  if (!block.content.content.some(node => node.marks.some(mark => emphasis.includes(mark.type)))) return;
  const text = block.textBetween(0, block.content.size, "", "\ufffc");
  const boundaries = new Set<number>();
  let previousLink: Mark | undefined;
  block.forEach((node, offset) => {
    const link = marks.link.isInSet(node.marks);
    if (link ? !previousLink?.eq(link) : previousLink) boundaries.add(offset);
    previousLink = link;
    if (marks.code.isInSet(node.marks)) {
      boundaries.add(offset);
      boundaries.add(offset + node.nodeSize);
    }
  });
  for (const type of emphasis) {
    const mark = type.create();
    let from: number | null = null;
    let last = 0;
    let extendedTo = 0;
    const extend = () => {
      if (from === null) return;
      let left = from, right = last;
      while (left > extendedTo && !boundaries.has(left) && isAsciiWordChar(text[left - 1])) left--;
      while (right >= extendedTo && !boundaries.has(right) && isAsciiWordChar(text[right])) right++;
      if (left < from) tr.addMark(start + left, start + from, mark);
      if (right > last) tr.addMark(start + last, start + right, mark);
      extendedTo = Math.max(extendedTo, right);
      from = null;
    };
    block.forEach((node, offset) => {
      if (type.isInSet(node.marks)) {
        from ??= offset;
        last = offset + node.nodeSize;
      } else extend();
    });
    extend();
  }
}

function promoteAttachments(tr: Transform, paragraph: Node, pos: number) {
  const children = paragraph.content.content;
  const blocks: Node[] = [];
  let start = 0;
  children.forEach((node, index) => {
    if (node.type !== nodes.attachmentInline || node.marks.length) return;
    if (index && children[index - 1]!.type !== nodes.hardBreak) return;
    if (index + 1 < children.length && children[index + 1]!.type !== nodes.hardBreak) return;
    if (index > start) blocks.push(nodes.paragraph.create(null, children.slice(start, index - 1)));
    blocks.push(nodes.attachmentBlock.create(node.attrs));
    start = index + 2;
  });
  if (!blocks.length) return;
  if (start <= children.length) blocks.push(nodes.paragraph.create(null, children.slice(start)));
  tr.replaceWith(pos, pos + paragraph.nodeSize, blocks);
}

export function normalizeOrfDocument(doc: Node): Node {
  const transform = new Transform(doc);
  normalizeChangedBlocks(transform);
  return transform.doc;
}

export function orfDocumentNormalizationPlugin() {
  return new Plugin({
    appendTransaction(_, before, after) {
      if (before.doc === after.doc) return null;
      const tr = after.tr;
      normalizeChangedBlocks(tr, before.doc);
      return tr.docChanged ? tr : null;
    },
  });
}
