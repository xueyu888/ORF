import { type OrfMarkdownFenceRange, parseOrfMarkdownDocumentStructure } from "./blocks";
import { cjkOrFullwidthUrlStopPattern } from "./inlineDelimiters";
import { containsOrfBusinessTokens } from "./inlineHref";
import { type InlineSpanEvent, mapSlotRangeToDoc, parseInlineInternal } from "./inlineParser";
import { type OrfAttachmentReference, type OrfMentionReference } from "./tokens";

export {
  type DocumentLinkEditResult,
  removeOrfMarkdownLink,
  applyOrfMarkdownLinkInDocument,
  removeOrfMarkdownLinkInDocument,
} from "./documentLinks";
export { splitAutolinkTrailingText } from "./inlineAutolink";
export {
  type ParsedOrfMarkdownLinkToken,
  type ApplyOrfMarkdownLinkResult,
  normalizeSafeOrfRichTextHref,
  isSafeOrfRichTextHref,
  hrefForOrfAutolink,
  parseOrfMarkdownLinkToken,
  escapeOrfMarkdownLiteralText,
  escapeOrfMarkdownPortableText,
  type ResolvedOrfMarkdownLinkSelection,
  resolveOrfMarkdownLinkSelection,
  applyOrfMarkdownLink,
  formatOrfAutolinkAsLiteralMarkdownLink,
  formatOrfMarkdownLinkToken,
} from "./inlineHref";
export { type OrfInlineMarkdownNode, parseOrfInlineMarkdown } from "./inlineParser";

export type PortableMarkdownReplacement =
  | (OrfMarkdownFenceRange & { kind: "fence" })
  | { end: number; kind: "code"; start: number }
  | { end: number; kind: "literalLink"; start: number; text: string }
  | { end: number; kind: "autolink"; start: number; text: string }
  | {
    end: number;
    kind: "attachment";
    needSpaceAfterIfAsciiEnd: boolean;
    needSpaceBeforeIfAsciiStart: boolean;
    reference: OrfAttachmentReference;
    start: number;
  }
  | {
    end: number;
    kind: "mention";
    needSpaceAfterIfAsciiEnd: boolean;
    needSpaceBeforeIfAsciiStart: boolean;
    reference: OrfMentionReference;
    start: number;
  };

// Single source-range projection collector for portable Markdown / clipboard HTML:
// identifies non-code business tokens (for literal escaping + emphasis-boundary protection)
// and bare autolinks adjacent to business tokens on either side (even across closing delimiters/punctuation).
export function collectPortableMarkdownReplacements(normalizedMarkdown: string): PortableMarkdownReplacement[] {
  if (!normalizedMarkdown.includes("@[") && !normalizedMarkdown.includes("![")) return [];

  const structure = parseOrfMarkdownDocumentStructure(normalizedMarkdown);
  const replacements: PortableMarkdownReplacement[] = [];
  let fenceIndex = 0;
  const appendFencesBefore = (offset: number) => {
    while (fenceIndex < structure.fences.length && structure.fences[fenceIndex]!.start < offset) {
      replacements.push({ ...structure.fences[fenceIndex++]!, kind: "fence" });
    }
  };

  for (const slot of structure.slots) {
    if (!slot.text.includes("@[") && !slot.text.includes("![")) continue;
    appendFencesBefore(slot.docStart);
    const events: InlineSpanEvent[] = [];
    parseInlineInternal(slot.text, {
      allowLinks: true,
      baseDepth: 0,
      onSpan: (event) => {
        if (event.kind !== "emphasisPair" && event.kind !== "hardBreak") {
          events.push(event);
        }
      },
    });

    for (let i = 0; i < events.length; i += 1) {
      const current = events[i]!;
      if (current.kind === "literalLink" || current.kind === "code") {
        const text = slot.text.slice(current.start, current.end);
        if (containsOrfBusinessTokens(text)) {
          const { docEnd, docStart } = mapSlotRangeToDoc(slot, current.start, current.end);
          replacements.push(current.kind === "code"
            ? { end: docEnd, kind: "code", start: docStart }
            : { end: docEnd, kind: "literalLink", start: docStart, text });
        }
        continue;
      }
      if (current.kind === "mention" || current.kind === "attachment") {
        const prev = i > 0 ? events[i - 1] : undefined;
        const next = i + 1 < events.length ? events[i + 1] : undefined;
        const needSpaceBeforeIfAsciiStart =
          prev !== undefined && prev.kind === "emphasisClose" && prev.end === current.start;
        const needSpaceAfterIfAsciiEnd =
          next !== undefined && next.kind === "emphasisOpen" && current.end === next.start;
        const { docEnd, docStart } = mapSlotRangeToDoc(slot, current.start, current.end);
        if (current.kind === "mention") {
          replacements.push({
            end: docEnd,
            kind: "mention",
            needSpaceAfterIfAsciiEnd,
            needSpaceBeforeIfAsciiStart,
            reference: current.reference,
            start: docStart,
          });
        } else {
          replacements.push({
            end: docEnd,
            kind: "attachment",
            needSpaceAfterIfAsciiEnd,
            needSpaceBeforeIfAsciiStart,
            reference: current.reference,
            start: docStart,
          });
        }
        continue;
      }

      if (current.kind === "autolink" && current.text) {
        const prev = i > 0 ? events[i - 1] : undefined;
        // Skip over any closing emphasis delimiters immediately following the autolink to check
        // whether a right-side business token sits without a hard URL stop (`**https://a/**@[张](...)`).
        let nextIdx = i + 1;
        while (nextIdx < events.length && events[nextIdx]!.kind === "emphasisClose") {
          nextIdx += 1;
        }
        const next = nextIdx < events.length ? events[nextIdx] : undefined;
        const adjacentLeft =
          prev !== undefined
          && (prev.kind === "mention" || prev.kind === "attachment")
          && prev.end === current.start;
        const rightGap =
          next !== undefined && (next.kind === "mention" || next.kind === "attachment") && next.start >= current.end
            ? slot.text.slice(current.end, next.start)
            : null;
        const adjacentRight =
          rightGap !== null
          && !/[\s<>]/.test(rightGap)
          && !cjkOrFullwidthUrlStopPattern.test(rightGap);
        if (adjacentLeft || adjacentRight) {
          const { docEnd, docStart } = mapSlotRangeToDoc(slot, current.start, current.end);
          replacements.push({ end: docEnd, kind: "autolink", start: docStart, text: current.text });
        }
      }
    }
  }

  appendFencesBefore(normalizedMarkdown.length);
  return replacements;
}
