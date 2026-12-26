import {
  type OrfRichTextEditResult,
  type OrfRichTextTextRange,
  replaceOrfMarkdownRange,
} from "@orf/rich-text/editor-model";
import type { OrfRichTextDraftRange } from "./orfRichTextDraft";
import {
  applyOrfMarkdownLinkInDocument,
  removeOrfMarkdownLinkInDocument,
  resolveOrfMarkdownLinkSelection,
} from "./orfRichTextMarkdown";

export * from "@orf/rich-text/editor-model";

export function replaceOrfEditorText(
  markdown: string,
  { from, to }: OrfRichTextTextRange,
  text: string,
): OrfRichTextEditResult {
  const cursor = from + text.length;
  return {
    changes: [{ from, to, insertedLength: text.length }],
    markdown: replaceOrfMarkdownRange(markdown, { from, to }, text),
    selection: { from: cursor, to: cursor },
  };
}

export function editOrfEditorLink(
  markdown: string,
  range: OrfRichTextTextRange,
  references: readonly OrfRichTextDraftRange[] | undefined,
  href: string | null,
): ({ ok: true } & OrfRichTextEditResult) | { ok: false; error: string } {
  const resolved = resolveOrfMarkdownLinkSelection(markdown, range);
  if (!resolved.ok) return resolved;
  const { from, to } = resolved;
  if (references?.some(({ start, end }) => from < end && to > start)) {
    return { ok: false, error: "不能在成员提及或附件内添加、修改或移除链接" };
  }
  const result = href === null
    ? removeOrfMarkdownLinkInDocument(markdown, resolved)
    : applyOrfMarkdownLinkInDocument(markdown, resolved, href);
  if (!result.ok) return result;
  // An insertion between paragraphs can include newlines outside the selected token.
  const insertedLength = result.markdown.length - markdown.length + to - from;
  return { ...result, changes: [{ from, to, insertedLength }] };
}
