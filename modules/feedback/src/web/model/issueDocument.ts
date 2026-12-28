import { decodeOrfMarkdownToDocument, encodeOrfDocumentToMarkdown, toggleTaskItemInDocument } from "@orf/rich-text/document";
import type { RichTextEditorProps } from "@orf/rich-text/editor";

export type IssueDocument =
  | { doc: RichTextEditorProps["initialDocument"]; body: string; error?: never }
  | { doc: null; body: string; error: string };

/** Validate round-trip safety before a historical body becomes editable. */
export function readIssueDocument(markdown: string, taskIndex?: number): IssueDocument {
  try {
    const original = decodeOrfMarkdownToDocument(markdown);
    const doc = taskIndex === undefined ? original : toggleTaskItemInDocument(original, taskIndex);
    return { doc, body: encodeOrfDocumentToMarkdown(doc) };
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { doc: null, body: markdown, error: error.message };
  }
}
