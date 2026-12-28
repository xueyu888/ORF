import { normalizePastedOrfRichText } from "@orf/rich-text/clipboard";
import { decodeOrfMarkdownToDocument, orfSchema } from "@orf/rich-text/document";
import { normalizeSafeOrfRichTextHref, orfAttachmentMarkdown, orfMentionMarkdown } from "@orf/rich-text/markdown";
import { Fragment, Slice, type Node } from "prosemirror-model";
import { Plugin, type SelectionBookmark } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { replaceWithAttachments } from "./assets";

const sessionType = "application/x-orf-clipboard";

function plainText(slice: Slice) {
  return slice.content.textBetween(0, slice.content.size, "\n", node =>
    node.type === orfSchema.nodes.mention ? "@" + node.attrs.label :
      node.type === orfSchema.nodes.hardBreak ? "\n" : node.attrs.alt ?? "");
}

// A copied inline selection carries its open paragraph, list or cell wrappers.
function attachmentSelection(slice: Slice) {
  let { content } = slice;
  const open = Math.min(slice.openStart, slice.openEnd);
  for (let i = 0; i < open && content.childCount === 1; i++) content = content.firstChild!.content;
  const { attachmentBlock, attachmentInline } = orfSchema.nodes;
  if (content.childCount && content.content.every(node =>
    !node.marks.length && (node.type === attachmentBlock || node.type === attachmentInline))) {
    return content.content.map(node => node.attrs);
  }
}

// Only an in-memory slice copied from this editor can carry business identities.
function externalText(node: Node): Node {
  const { userId, label, kind, id, alt } = node.attrs;
  switch (node.type) {
    case orfSchema.nodes.mention:
      return orfSchema.text(orfMentionMarkdown({ userId, label }), node.marks);
    case orfSchema.nodes.attachmentInline:
    case orfSchema.nodes.attachmentBlock: {
      const token = orfAttachmentMarkdown(kind === "attached"
        ? { kind, attachmentId: id, alt }
        : { kind, pendingAttachmentId: id, alt });
      const text = orfSchema.text(token, node.marks);
      return node.isInline ? text : orfSchema.nodes.paragraph.create(null, text);
    }
    default:
      return node.isLeaf ? node : node.copy(Fragment.fromArray(node.children.map(externalText)));
  }
}

function importMarkdown(text: string) {
  const normalized = normalizePastedOrfRichText(text);
  return documentSlice(externalText(decodeOrfMarkdownToDocument(normalized)));
}

// Only ordinary paragraphs can join the receiving text block. Opening a
// heading, list, or table slice would discard the template's outer structure.
export function documentSlice(doc: Node) {
  const open = (node: Node | null) => Number(node?.type === orfSchema.nodes.paragraph);
  return new Slice(doc.content, open(doc.firstChild), open(doc.lastChild));
}

function importHTML(html: string) {
  // ProseMirror reads data-pm-slice before applying schema parse rules.
  const doc = document.implementation.createHTMLDocument();
  doc.body.innerHTML = html;
  doc.body.querySelectorAll("[data-pm-slice]").forEach(node => node.removeAttribute("data-pm-slice"));
  doc.body.querySelectorAll("script,style,link,iframe,object,embed").forEach(node => node.remove());
  for (const image of Array.from(doc.images)) image.replaceWith(image.alt || "图片");
  for (const table of doc.body.querySelectorAll("table")) {
    const width = table.rows[0]?.cells.length ?? 0;
    if (width < 2 || table.querySelector("table, ul, ol, pre, blockquote, hr")) {
      throw new RangeError("仅支持至少两列、单元格内无嵌套块的简单表格");
    }
    for (const block of table.querySelectorAll("p, div, h1, h2, h3, h4, h5, h6")) {
      if (block.nextElementSibling) block.append(doc.createElement("br"));
      block.replaceWith(...block.childNodes);
    }
    const alignments = Array.from(table.rows[0].cells, cell => cell.align || cell.style.textAlign);
    for (const row of table.rows) {
      if (row.cells.length !== width) throw new RangeError("表格每行的列数必须相同");
      Array.from(row.cells).forEach((cell, index) => {
        if (cell.colSpan !== 1 || cell.rowSpan !== 1) throw new RangeError("不支持合并单元格");
        const clean = doc.createElement(row === table.rows[0] ? "th" : "td");
        if (alignments[index]) clean.setAttribute("align", alignments[index]);
        clean.append(...cell.childNodes);
        cell.replaceWith(clean);
      });
    }
  }
  return doc.body.innerHTML;
}

export function clipboardPlugin(
  onFiles: (files: File[], pos?: number) => void,
  onHint: (message: string) => void,
  applyLink: (view: EditorView, bookmark: SelectionBookmark, href: string) => boolean,
) {
  let copied: { key: string; slice: Slice } | undefined;

  function copy(view: EditorView, event: ClipboardEvent) {
    const data = event.clipboardData;
    const { selection } = view.state;
    if (!data || selection.empty || (event.type === "cut" && !view.editable)) return false;
    const { dom, text, slice } = view.serializeForClipboard(selection.content());
    copied = { key: crypto.getRandomValues(new Uint32Array(4)).join("."), slice };
    event.preventDefault();
    data.clearData();
    data.setData("text/plain", text);
    data.setData("text/html", dom.innerHTML);
    data.setData(sessionType, copied.key);
    if (event.type === "cut") view.dispatch(view.state.tr.deleteSelection().setMeta("uiEvent", "cut"));
    return true;
  }

  return new Plugin({
    props: {
      handleDOMEvents: { copy, cut: copy },
      clipboardTextSerializer: plainText,
      transformPastedHTML(html) {
        try {
          return importHTML(html);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          onHint(error.message);
          return "";
        }
      },
      clipboardTextParser(text, _context, plain) {
        if (plain) return null;
        try {
          return importMarkdown(text);
        } catch (error) {
          if (!(error instanceof RangeError)) throw error;
          onHint(error.message);
          return Slice.empty;
        }
      },
      handlePaste(view, event, slice, plain) {
        const data = event.clipboardData;
        const { selection } = view.state;
        if (data?.files.length) {
          onFiles(Array.from(data.files));
          return true;
        }
        if (selection.$from.parent.type.spec.code) {
          const text = plainText(slice);
          if (text) view.dispatch(view.state.tr.insertText(text).setMeta("uiEvent", "paste").scrollIntoView());
          return true;
        }
        if (!plain && copied && data?.getData(sessionType) === copied.key) {
          const attachments = attachmentSelection(copied.slice);
          const tr = attachments
            ? replaceWithAttachments(view.state.tr, attachments)
            : view.state.tr.replaceSelection(copied.slice);
          view.dispatch(tr.setMeta("uiEvent", "paste").scrollIntoView());
          return true;
        }
        if (!slice.size) return true;
        if (!selection.empty) {
          const text = data?.getData("text/plain") ?? slice.content.textBetween(0, slice.content.size, "\n");
          const href = normalizeSafeOrfRichTextHref(text);
          if (href) {
            if (!applyLink(view, selection.getBookmark(), href)) onHint("请在同一段文字中添加链接");
            return true;
          }
        }
        return false;
      },
      handleDrop(view, event, slice) {
        if (view.dragging) return false;
        if (!event.dataTransfer?.files.length) return !slice.size;
        const point = view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (point) onFiles(Array.from(event.dataTransfer.files), point.pos);
        return true;
      },
    },
  });
}
