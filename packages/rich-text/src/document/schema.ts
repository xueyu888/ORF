import { Schema, type AttributeSpec, type NodeSpec } from "prosemirror-model";
import { normalizeSafeOrfRichTextHref, serializeMarkdownLinkHref } from "../inlineHref";

const prefix = "orf-rich-text-markdown-";

function constrained(accept: (value: unknown) => boolean): AttributeSpec {
  return {
    validate(value) {
      if (!accept(value)) throw new RangeError("无效的富文本节点属性");
    },
  };
}

const attachmentAttrs = {
  kind: constrained(value => value === "pending" || value === "attached"),
  id: constrained(value => typeof value === "string" && /^[a-zA-Z0-9_-]+$/.test(value)),
  alt: { validate: "string" },
};

function cell(tag: "td" | "th"): NodeSpec {
  return {
    tableRole: tag === "td" ? "cell" : "header_cell",
    content: "inline*",
    isolating: true,
    attrs: {
      align: { default: null, ...constrained(value => value === null || value === "left" || value === "center" || value === "right") },
      colspan: { default: 1, ...constrained(value => value === 1) },
      rowspan: { default: 1, ...constrained(value => value === 1) },
      colwidth: { default: null, ...constrained(value => value === null) },
    },
    parseDOM: [{
      tag,
      getAttrs(dom) {
        const align = dom.getAttribute("align") || dom.style.textAlign;
        return { align: ["left", "center", "right"].includes(align) ? align : null };
      },
    }],
    toDOM: node => [tag, { style: node.attrs.align ? "text-align: " + node.attrs.align : null }, 0],
  };
}

export const orfSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: {
      group: "block",
      content: "inline*",
      parseDOM: [{ tag: "p" }],
      toDOM: () => ["p", { class: prefix + "paragraph" }, 0],
    },
    heading: {
      group: "block",
      content: "inline*",
      defining: true,
      attrs: { level: { default: 1, ...constrained(value => typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 6) } },
      parseDOM: [1, 2, 3, 4, 5, 6].map(level => ({ tag: "h" + level, attrs: { level } })),
      toDOM: node => ["h" + node.attrs.level, { class: prefix + "heading " + prefix + "heading-" + node.attrs.level }, 0],
    },
    bulletList: {
      group: "block",
      content: "listItem+",
      parseDOM: [{ tag: "ul" }],
      toDOM: () => ["ul", { class: prefix + "list" }, 0],
    },
    orderedList: {
      group: "block",
      content: "listItem+",
      attrs: { start: { default: 1, ...constrained(value => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 999999999) } },
      parseDOM: [{ tag: "ol", getAttrs: dom => ({ start: (dom as HTMLOListElement).start }) }],
      toDOM: node => ["ol", { class: prefix + "list", start: node.attrs.start }, 0],
    },
    listItem: {
      content: "paragraph (paragraph | bulletList | orderedList)*",
      defining: true,
      attrs: { checked: { default: null, validate: "boolean|null" } },
      parseDOM: [{
        tag: "li",
        getAttrs: dom => ({ checked: dom.querySelector<HTMLInputElement>(':scope > input[type=checkbox]')?.checked ?? null }),
      }],
      toDOM: node => node.attrs.checked === null ? ["li", 0] : [
        "li", { class: prefix + "task-item" },
        ["input", { type: "checkbox", checked: node.attrs.checked ? "" : null, "data-orf-task": "", contenteditable: "false" }],
        ["div", 0],
      ],
    },
    blockquote: {
      group: "block",
      content: "block+",
      defining: true,
      parseDOM: [{ tag: "blockquote" }],
      toDOM: () => ["blockquote", { class: prefix + "quote" }, 0],
    },
    codeBlock: {
      group: "block",
      content: "text*",
      marks: "",
      code: true,
      defining: true,
      attrs: { language: { default: null, ...constrained(value => value === null || (typeof value === "string" && /^[^\s`]{1,24}$/.test(value))) } },
      parseDOM: [{ tag: "pre", preserveWhitespace: "full" }],
      toDOM: node => ["pre", { class: prefix + "code-block", "data-language": node.attrs.language }, ["code", 0]],
    },
    horizontalRule: {
      group: "block",
      parseDOM: [{ tag: "hr" }],
      toDOM: () => ["hr", { class: prefix + "divider" }],
    },
    table: {
      group: "block",
      content: "tableRow+",
      tableRole: "table",
      isolating: true,
      parseDOM: [{ tag: "table" }],
      toDOM: () => ["div", { class: prefix + "table-wrap" }, ["table", { class: prefix + "table" }, ["tbody", 0]]],
    },
    tableRow: {
      content: "tableHeader{2,} | tableCell{2,}",
      tableRole: "row",
      parseDOM: [{ tag: "tr" }],
      toDOM: () => ["tr", 0],
    },
    tableHeader: cell("th"),
    tableCell: cell("td"),
    attachmentBlock: {
      group: "block",
      attrs: attachmentAttrs,
      atom: true,
      draggable: true,
      toDOM: node => ["div", node.attrs.alt],
    },
    attachmentInline: {
      group: "inline",
      inline: true,
      attrs: attachmentAttrs,
      atom: true,
      toDOM: node => ["span", node.attrs.alt],
    },
    mention: {
      group: "inline",
      inline: true,
      atom: true,
      attrs: { userId: constrained(value => typeof value === "string" && value.length > 0), label: { validate: "string" } },
      toDOM: node => ["span", { class: "orf-rich-text-viewer-mention" }, "@" + node.attrs.label],
    },
    hardBreak: {
      group: "inline",
      inline: true,
      selectable: false,
      linebreakReplacement: true,
      parseDOM: [{ tag: "br" }],
      toDOM: () => ["br"],
    },
    text: { group: "inline" },
  },
  marks: {
    link: {
      inclusive: false,
      attrs: { href: constrained(value => typeof value === "string" && normalizeSafeOrfRichTextHref(value) === value) },
      parseDOM: [{
        tag: "a[href]",
        getAttrs(dom) {
          const href = serializeMarkdownLinkHref(dom.getAttribute("href")!);
          return href ? { href } : false;
        },
      }],
      toDOM: mark => ["a", { href: normalizeSafeOrfRichTextHref(mark.attrs.href), rel: "noopener noreferrer" }, 0],
    },
    strong: {
      parseDOM: [{ tag: "strong" }, { tag: "b" }, { style: "font-weight", getAttrs: value => /^(bold(er)?|[5-9]00)$/.test(value) ? {} : false }],
      toDOM: () => ["strong", 0],
    },
    em: {
      parseDOM: [{ tag: "em" }, { tag: "i" }, { style: "font-style=italic" }],
      toDOM: () => ["em", 0],
    },
    strike: {
      parseDOM: [{ tag: "del" }, { tag: "s" }, { tag: "strike" }, { style: "text-decoration=line-through" }],
      toDOM: () => ["del", 0],
    },
    code: {
      code: true,
      parseDOM: [{ tag: "code" }],
      toDOM: () => ["code", 0],
    },
  },
});
