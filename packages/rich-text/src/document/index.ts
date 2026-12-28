import type { Node } from "prosemirror-model";
import { Transform } from "prosemirror-transform";
import { orfSchema } from "./schema";

export { MAX_LIST_NESTING_DEPTH, MAX_QUOTE_NESTING_DEPTH } from "../blocks";
export { serializeMarkdownLinkHref } from "../inlineHref";
export { orfSchema } from "./schema";
export { decodeOrfMarkdownToDocument, encodeOrfDocumentToMarkdown } from "./markdownCodec";
export { isOrfWordBoundary, normalizeOrfDocument, orfDocumentNormalizationPlugin } from "./normalization";

export function documentsSemanticallyEqual(left: Node, right: Node) {
  return left.eq(right);
}

export function isDocumentEmpty(doc: Node) {
  let empty = true;
  doc.descendants(node => {
    if (node.isText ? node.text!.trim() : node.isLeaf && node.type !== orfSchema.nodes.hardBreak) empty = false;
    return empty;
  });
  return empty;
}

export function toggleTaskItemInDocument(doc: Node, taskIndex: number): Node {
  let index = 0;
  let result: Node | undefined;
  doc.descendants((node, pos) => {
    if (result) return false;
    if (node.type === orfSchema.nodes.listItem && node.attrs.checked !== null && index++ === taskIndex) {
      result = new Transform(doc).setNodeMarkup(pos, null, { checked: !node.attrs.checked }).doc;
    }
  });
  if (!result) throw new RangeError("任务不存在");
  return result;
}
