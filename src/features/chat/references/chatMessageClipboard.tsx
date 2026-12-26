import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChatMessage } from "../../../types/orf";
import { OrfRichTextMarkdownViewer } from "../../rich-text/OrfRichTextMarkdownViewer";
import { escapeOrfMarkdownPortableText, orfRichTextMarkdownToPortableMarkdown } from "../../rich-text/orfRichTextMarkdown";

export type ChatMessageClipboardPayload = {
  html: string;
  text: string;
};

type ClipboardWriter = {
  write?: (items: ClipboardItem[]) => Promise<void>;
  writeText: (text: string) => Promise<void>;
};

type ClipboardItemFactory = new (items: Record<string, Blob>) => ClipboardItem;

export function chatMessageClipboardPayload(
  message: Pick<ChatMessage, "attachments" | "body">,
): ChatMessageClipboardPayload {
  const body = orfRichTextMarkdownToPortableMarkdown(message.body, {
    attachmentText: (reference) => `[图片] ${reference.alt}`,
  });
  const attachments = message.attachments.map(({ fileName }) =>
    "[附件] " + escapeOrfMarkdownPortableText(fileName.replace(/[\r\n\u2028\u2029]+/g, " ")),
  );
  const text = [body, ...attachments].filter(Boolean).join("\n\n");
  const html = renderToStaticMarkup(createElement(OrfRichTextMarkdownViewer, { body: text }));
  return {
    html: `<div data-orf-chat-message-copy="true">${html}</div>`,
    text,
  };
}

export async function writeChatMessageClipboard(
  payload: ChatMessageClipboardPayload,
  clipboard: ClipboardWriter = navigator.clipboard,
  ClipboardItemClass: ClipboardItemFactory | undefined = globalThis.ClipboardItem,
) {
  if (clipboard.write && ClipboardItemClass) {
    try {
      await clipboard.write([
        new ClipboardItemClass({
          "text/html": new Blob([payload.html], { type: "text/html" }),
          "text/plain": new Blob([payload.text], { type: "text/plain" }),
        }),
      ]);
      return;
    } catch {
      // Some WebViews expose ClipboardItem but reject rich MIME writes.
      // The same portable Markdown remains the single fallback projection.
    }
  }
  await clipboard.writeText(payload.text);
}
