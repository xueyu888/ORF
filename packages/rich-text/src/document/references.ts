import { parseOrfMarkdownDocumentStructure } from "../blocks";
import { mapSlotRangeToDoc, parseInlineInternal } from "../inlineParser";
import {
  normalizeOrfMarkdownLineEndings,
  parseOrfAttachmentMarkdownToken,
  type OrfAttachmentReference,
  type OrfMentionReference,
  type OrfRichTextTokenMatch,
} from "../tokens";

/** Offsets refer to the returned Markdown, whose line endings are normalized. */
export function collectEffectiveOrfReferences(markdown: string, options?: { includeAttachmentLinks?: boolean }) {
  const source = normalizeOrfMarkdownLineEndings(markdown);
  const mentions: OrfMentionReference[] = [];
  const attachments: OrfRichTextTokenMatch<OrfAttachmentReference>[] = [];
  // GitLab also exchanges non-image file links with the private attachment scheme.
  const candidate = (text: string) => text.includes("@[") || text.includes("![") ||
    (options?.includeAttachmentLinks && text.includes("](orf-attachment:"));
  if (!candidate(source)) return { source, mentions, attachments };

  // Block slots exclude code blocks. Inline spans exclude code, escapes and literal links.
  for (const slot of parseOrfMarkdownDocumentStructure(source).slots) {
    if (!candidate(slot.text)) continue;
    parseInlineInternal(slot.text, {
      allowLinks: true,
      baseDepth: 0,
      onSpan(event) {
        if (event.kind === "mention") mentions.push(event.reference);
        if (event.kind !== "attachment" && !(options?.includeAttachmentLinks && event.kind === "literalLink")) return;
        const reference = event.kind === "attachment" ? event.reference
          : parseOrfAttachmentMarkdownToken("!" + slot.text.slice(event.start, event.end));
        if (reference) {
          const { docStart, docEnd } = mapSlotRangeToDoc(slot, event.start, event.end);
          attachments.push({ index: docStart, reference, token: source.slice(docStart, docEnd) });
        }
      },
    });
  }
  return { source, mentions, attachments };
}

export function extractEffectiveOrfMentionReferences(markdown: string) {
  return collectEffectiveOrfReferences(markdown).mentions;
}

export function extractEffectiveOrfAttachmentReferences(markdown: string) {
  return collectEffectiveOrfReferences(markdown).attachments.map(({ reference }) => reference);
}

export function effectiveOrfAttachmentIds(markdown: string) {
  return new Set(extractEffectiveOrfAttachmentReferences(markdown)
    .flatMap(ref => ref.kind === "attached" ? [ref.attachmentId] : []));
}

export function replaceEffectiveOrfAttachmentReferences(
  markdown: string,
  replacement: (reference: OrfAttachmentReference, token: string) => string,
) {
  const { source, attachments } = collectEffectiveOrfReferences(markdown);
  let output = "";
  let offset = 0;
  for (const { index, reference, token } of attachments) {
    output += source.slice(offset, index) + replacement(reference, token);
    offset = index + token.length;
  }
  return output + source.slice(offset);
}
