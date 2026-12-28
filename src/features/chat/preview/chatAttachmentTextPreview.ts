import type { ChatAttachment } from "../../../types/orf";

export const chatAttachmentTextPreviewKiB = 512;
const byteLimit = chatAttachmentTextPreviewKiB * 1024;

export type ChatAttachmentTextPreview = {
  text: string;
  truncated: boolean;
};

export async function fetchChatAttachmentTextPreview(
  { contentUrl, fileSize }: Pick<ChatAttachment, "contentUrl" | "fileSize">,
  signal: AbortSignal,
): Promise<ChatAttachmentTextPreview> {
  const response = await fetch(contentUrl, {
    cache: "no-store",
    credentials: "include",
    headers: { Range: `bytes=0-${byteLimit - 1}` },
    signal,
  });
  if (!response.ok || !response.body) throw new Error(`Chat attachment preview failed with ${response.status}`);

  // A proxy may ignore Range. Never decode more than the preview limit.
  const range = /^bytes 0-\d+\/(\d+)$/i.exec(response.headers.get("Content-Range") ?? "");
  const totalBytes = Math.max(fileSize, Number(range?.[1] ?? response.headers.get("Content-Length")) || 0);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, byteLimit - bytes);
      text += decoder.decode(chunk, { stream: true });
      bytes += chunk.byteLength;
      if (bytes === byteLimit) {
        // At an exact chunk boundary the length metadata may not tell us whether we're at EOF.
        if (chunk.byteLength === value.byteLength && totalBytes <= bytes) {
          const next = await reader.read();
          if (next.done || next.value.byteLength === 0) break;
        }
        await reader.cancel();
        // Skip the decoder flush so an incomplete final code point is dropped.
        return { text, truncated: true };
      }
    }
    return { text: text + decoder.decode(), truncated: false };
  } finally {
    reader.releaseLock();
  }
}
