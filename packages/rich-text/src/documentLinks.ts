import { type OrfMarkdownInlineSlot, parseOrfMarkdownDocumentStructure } from "./blocks";
import { splitAutolinkTrailingText, startsAutolinkSchemeAt } from "./inlineAutolink";
import {
  type EmphasisKind,
  cjkOrFullwidthUrlStopPattern,
  isAsciiWordChar,
  isWhitespaceChar,
} from "./inlineDelimiters";
import {
  BacktickRunIndex,
  buildOrfMarkdownLinkResult,
  containsOrfBusinessTokens,
  escapeOrfMarkdownLiteralText,
  orderedBusinessRefKeys,
  orderedBusinessTokens,
  parseOrfMarkdownLinkToken,
  resolveOrfMarkdownLinkSelection,
  sameStringSequence,
  skipBacktickRun,
  transformLinkLabelBrackets,
} from "./inlineHref";
import {
  type InlineSpanEvent,
  type OrfInlineMarkdownNode,
  hardBreakLengthAt,
  mapSlotRangeToDoc,
  parseInlineInternal,
  parseOrfInlineMarkdown,
} from "./inlineParser";
import {
  isEscapedOrfMarkdownToken,
  isOrfMarkdownEscapableChar,
  normalizeOrfMarkdownLineEndings,
} from "./tokens";

export type DocumentLinkEditResult =
  | { markdown: string; ok: true; selection: { from: number; to: number } }
  | { error: string; ok: false };

function selectionIntersectsBusinessToken(markdown: string, from: number, to: number) {
  for (const { index, token } of orderedBusinessTokens(markdown)) {
    if (from < index + token.length && to > index) return true;
  }
  return false;
}

function inlineNodesContainLinkOrImage(nodes: readonly OrfInlineMarkdownNode[]): boolean {
  for (const node of nodes) {
    if (node.kind === "link" || node.kind === "externalImage") return true;
    if ((node.kind === "bold" || node.kind === "italic" || node.kind === "strike") && inlineNodesContainLinkOrImage(node.children)) {
      return true;
    }
  }
  return false;
}

function isSinglePlainOrAutolink(value: string, autolinkOnly = false) {
  const nodes = parseOrfInlineMarkdown(value);
  if (nodes.length !== 1) return false;
  const node = nodes[0]!;
  if (node.kind === "autolink") return node.text === value;
  return !autolinkOnly && node.kind === "text" && node.text === value;
}

function restoreEscapedAutolinksInUnwrappedLabel(value: string, allowPipe: boolean) {
  if (!value.includes("\\")) return value;
  const backticks = value.includes("`") ? new BacktickRunIndex(value) : null;
  let output = "";
  let index = 0;

  while (index < value.length) {
    const ch = value[index]!;
    if (ch === "\\" && index + 1 < value.length) {
      output += value.slice(index, index + 2);
      index += 2;
      continue;
    }
    if (ch === "`" && backticks) {
      const codeSpan = backticks.matchSpan(value, index, 0);
      const runEnd = codeSpan ? codeSpan.nextIndex : skipBacktickRun(value, index);
      output += value.slice(index, runEnd);
      index = runEnd;
      continue;
    }

    const prevChar = index > 0 ? value[index - 1] : undefined;
    // `/feedback/` autolinks terminate at `\` in `scanAutolinkAt`, so any `\` after `/feedback/...`
    // is outside the autolink and must never be unescaped into it (`/feedback/42\/abc`, `/feedback/42\_x`).
    const validStart =
      ch !== "/"
      && startsAutolinkSchemeAt(value, index)
      && !isAsciiWordChar(prevChar)
      && !isEscapedOrfMarkdownToken(value, index);

    if (validStart) {
      let spanEnd = index;
      let hasBackslash = false;
      while (spanEnd < value.length) {
        const sc = value[spanEnd]!;
        if (sc === "\\" && spanEnd + 1 < value.length && isOrfMarkdownEscapableChar(value[spanEnd + 1])) {
          hasBackslash = true;
          spanEnd += 2;
          continue;
        }
        if (sc === "<" || sc === ">" || isWhitespaceChar(sc) || cjkOrFullwidthUrlStopPattern.test(sc)) {
          break;
        }
        spanEnd += 1;
      }

      if (hasBackslash) {
        const rawSpan = value.slice(index, spanEnd);
        let unescapedSpan = "";
        const origOffsets: number[] = [];
        for (let k = 0; k < rawSpan.length; ) {
          origOffsets.push(k);
          if (rawSpan[k] === "\\" && k + 1 < rawSpan.length && isOrfMarkdownEscapableChar(rawSpan[k + 1])) {
            const escapedChar = rawSpan[k + 1]!;
            if (!allowPipe && escapedChar === "|") {
              unescapedSpan += "\\|";
              origOffsets.push(k + 1);
            } else {
              unescapedSpan += escapedChar;
            }
            k += 2;
          } else {
            unescapedSpan += rawSpan[k]!;
            k += 1;
          }
        }
        origOffsets.push(rawSpan.length);

        const { url } = splitAutolinkTrailingText(unescapedSpan);
        const validationUrl = allowPipe ? url : url.replace(/\\\|/g, "|");
        if (
          url
          && (allowPipe || !url.includes("|") || !validationUrl.includes("\\"))
          && !containsOrfBusinessTokens(validationUrl)
          && isSinglePlainOrAutolink(validationUrl, true)
        ) {
          const origUrlEnd = origOffsets[url.length] ?? rawSpan.length;
          output += url;
          output += rawSpan.slice(origUrlEnd);
          index = spanEnd;
          continue;
        }
      }

      output += value.slice(index, spanEnd);
      index = spanEnd;
      continue;
    }

    output += ch;
    index += 1;
  }

  return output;
}

function removeOrfMarkdownLinkInternal(selected: string, allowPipe: boolean) {
  const existing = parseOrfMarkdownLinkToken(selected);
  if (!existing) return selected;
  // Unwrap auto-generated URL/plain links back to their clean text ONLY when the raw text re-parses
  // as a single literal text or autolink (so `/docs/报告_终版_定稿.pdf` retains `\_` escapes instead of becoming `<em>`).
  if (
    (allowPipe || !existing.label.includes("|"))
    && !containsOrfBusinessTokens(existing.label)
    && (
      (existing.label === existing.href && isSinglePlainOrAutolink(existing.label, false))
      || (
        !existing.label.startsWith("/feedback/")
        && existing.labelRaw === escapeOrfMarkdownLiteralText(existing.label)
        && isSinglePlainOrAutolink(existing.label, true)
      )
    )
  ) {
    return existing.label;
  }
  const bracketUnescaped = transformLinkLabelBrackets(existing.labelRaw, "unescape");
  const baseLabel =
    containsOrfBusinessTokens(bracketUnescaped) || inlineNodesContainLinkOrImage(parseOrfInlineMarkdown(bracketUnescaped))
      ? existing.labelRaw
      : bracketUnescaped;
  const restored = restoreEscapedAutolinksInUnwrappedLabel(baseLabel, allowPipe);
  if (containsOrfBusinessTokens(restored) || inlineNodesContainLinkOrImage(parseOrfInlineMarkdown(restored))) {
    return baseLabel;
  }
  return restored;
}

export function removeOrfMarkdownLink(selected: string) {
  return removeOrfMarkdownLinkInternal(selected, false);
}

type DocumentLinkEntry = {
  docEnd: number;
  docStart: number;
  href: string;
  kind: "autolink" | "externalImage" | "link";
  slotKey: string;
};

type DocumentRangeEntry = {
  docEnd: number;
  docStart: number;
  slotKey: string;
};

type DocumentEmphasisPairEntry = {
  closeEnd: number;
  closeStart: number;
  emphasisKind: EmphasisKind;
  openEnd: number;
  openStart: number;
  slotKey: string;
};

type DocumentLinkInventory = {
  blockShapes: string[];
  codes: DocumentRangeEntry[];
  emphasisPairs: DocumentEmphasisPairEntry[];
  hardBreaks: DocumentRangeEntry[];
  links: DocumentLinkEntry[];
  slots: OrfMarkdownInlineSlot[];
};

function getSlotDocEnd(slot: OrfMarkdownInlineSlot) {
  if (slot.charEnds && slot.charEnds.length > 0) {
    return slot.charEnds[slot.charEnds.length - 1]!;
  }
  return slot.docStart + slot.text.length;
}

function normalizeCrLfOffset(value: string, rawOffset: number) {
  let crCount = 0;
  for (let i = 0; i < rawOffset && i < value.length; i += 1) {
    if (value[i] === "\r" && value[i + 1] === "\n") crCount += 1;
  }
  return rawOffset - crCount;
}

function isBlankLineAtOffset(normalizedMarkdown: string, offset: number) {
  let lineStart = offset;
  while (lineStart > 0 && normalizedMarkdown[lineStart - 1] !== "\n") lineStart -= 1;
  let lineEnd = offset;
  while (lineEnd < normalizedMarkdown.length && normalizedMarkdown[lineEnd] !== "\n") lineEnd += 1;
  for (let i = lineStart; i < lineEnd; i += 1) {
    const ch = normalizedMarkdown[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

function isBlockShapePreserved(
  prevShapes: readonly string[],
  nextShapes: readonly string[],
  allowInsertedParagraph: boolean,
) {
  if (prevShapes.length === nextShapes.length) {
    for (let i = 0; i < prevShapes.length; i += 1) {
      if (prevShapes[i] !== nextShapes[i]) return false;
    }
    return true;
  }
  if (!allowInsertedParagraph || nextShapes.length !== prevShapes.length + 1) return false;
  // Allow exactly one new `paragraph` block inserted anywhere while every pre-existing block keeps its exact shape and order.
  let diffIndex = 0;
  while (diffIndex < prevShapes.length && prevShapes[diffIndex] === nextShapes[diffIndex]) {
    diffIndex += 1;
  }
  if (nextShapes[diffIndex] !== "paragraph") return false;
  for (let i = diffIndex; i < prevShapes.length; i += 1) {
    if (prevShapes[i] !== nextShapes[i + 1]) return false;
  }
  return true;
}

function collectDocumentLinkInventory(normalizedMarkdown: string): DocumentLinkInventory {
  const structure = parseOrfMarkdownDocumentStructure(normalizedMarkdown);
  const links: DocumentLinkEntry[] = [];
  const emphasisPairs: DocumentEmphasisPairEntry[] = [];
  const codes: DocumentRangeEntry[] = [];
  const hardBreaks: DocumentRangeEntry[] = [];
  for (const slot of structure.slots) {
    const events: InlineSpanEvent[] = [];
    parseInlineInternal(slot.text, { allowLinks: true, baseDepth: 0, onSpan: (event) => events.push(event) });
    for (const event of events) {
      if (event.kind === "link" || event.kind === "autolink" || event.kind === "externalImage") {
        const { docEnd, docStart } = mapSlotRangeToDoc(slot, event.start, event.end);
        links.push({
          docEnd,
          docStart,
          href: event.href,
          kind: event.kind,
          slotKey: slot.slotKey,
        });
      } else if (event.kind === "emphasisPair") {
        const openMapped = mapSlotRangeToDoc(slot, event.openStart, event.openEnd);
        const closeMapped = mapSlotRangeToDoc(slot, event.closeStart, event.closeEnd);
        emphasisPairs.push({
          closeEnd: closeMapped.docEnd,
          closeStart: closeMapped.docStart,
          emphasisKind: event.emphasisKind,
          openEnd: openMapped.docEnd,
          openStart: openMapped.docStart,
          slotKey: slot.slotKey,
        });
      } else if (event.kind === "code") {
        const { docEnd, docStart } = mapSlotRangeToDoc(slot, event.start, event.end);
        codes.push({ docEnd, docStart, slotKey: slot.slotKey });
      } else if (event.kind === "hardBreak") {
        const { docEnd, docStart } = mapSlotRangeToDoc(slot, event.start, event.end);
        hardBreaks.push({ docEnd, docStart, slotKey: slot.slotKey });
      }
    }
  }
  return { blockShapes: structure.blockShapes, codes, emphasisPairs, hardBreaks, links, slots: structure.slots };
}

function sameDocumentLinkEntry(
  left: DocumentLinkEntry,
  right: DocumentLinkEntry,
  shift: number,
  checkSlotKey: boolean,
) {
  return (
    (!checkSlotKey || left.slotKey === right.slotKey)
    && left.kind === right.kind
    && left.href === right.href
    && left.docStart + shift === right.docStart
    && left.docEnd + shift === right.docEnd
  );
}

function partitionLinksByRange(links: readonly DocumentLinkEntry[], start: number, end: number) {
  const before: DocumentLinkEntry[] = [];
  const inside: DocumentLinkEntry[] = [];
  const after: DocumentLinkEntry[] = [];
  const overlap: DocumentLinkEntry[] = [];
  for (const link of links) {
    if (link.docEnd <= start) before.push(link);
    else if (link.docStart >= end) after.push(link);
    else if (link.docStart >= start && link.docEnd <= end) inside.push(link);
    else overlap.push(link);
  }
  return { after, before, inside, overlap };
}

function deepEqualInlineNodes(left: readonly OrfInlineMarkdownNode[], right: readonly OrfInlineMarkdownNode[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.kind !== b.kind) return false;
    switch (a.kind) {
      case "text":
      case "autolink":
      case "code":
        if (a.text !== (b as typeof a).text) return false;
        break;
      case "hardBreak":
        break;
      case "mention":
      case "attachment":
        if (a.token !== (b as typeof a).token) return false;
        break;
      case "externalImage":
        if (
          a.href !== (b as typeof a).href
          || a.raw !== (b as typeof a).raw
          || !deepEqualInlineNodes(a.children, (b as typeof a).children)
        ) {
          return false;
        }
        break;
      case "link":
        if (a.href !== (b as typeof a).href || !deepEqualInlineNodes(a.children, (b as typeof a).children)) {
          return false;
        }
        break;
      case "bold":
      case "italic":
      case "strike":
        if (!deepEqualInlineNodes(a.children, (b as typeof a).children)) return false;
        break;
    }
  }
  return true;
}

function findSlotContainingRange(slots: readonly OrfMarkdownInlineSlot[], start: number, end: number) {
  return slots.find((slot) => slot.docStart <= start && end <= getSlotDocEnd(slot));
}

// Shared source-range document edit validator for BOTH `applyOrfMarkdownLinkInDocument` and `removeOrfMarkdownLinkInDocument`:
// guarantees block/table structure preservation, untouched neighbor links (with exact shifted offsets), and exact
// full-AST semantic equivalence (emphasis scope/nesting/depth cap, inline code, hard breaks, escapes, and visible text).
function validateDocumentLinkEdit(params: {
  allowInsertedParagraph: boolean;
  from: number;
  linkEndOffset?: number;
  linkStartOffset?: number;
  markdown: string;
  mode: { existing: boolean; expectedHref: string; isEmptySelection: boolean; kind: "apply" } | { kind: "remove" };
  nextMarkdown: string;
  prevInv: DocumentLinkInventory;
  replacementLength: number;
  to: number;
}): { error?: string; ok: boolean } {
  const { allowInsertedParagraph, from, linkEndOffset, linkStartOffset, markdown, mode, nextMarkdown, prevInv, replacementLength, to } = params;
  const hasCr = markdown.includes("\r");
  const normNext = normalizeOrfMarkdownLineEndings(nextMarkdown);
  const normFrom = hasCr ? normalizeCrLfOffset(markdown, from) : from;
  const normTo = hasCr ? normalizeCrLfOffset(markdown, to) : to;
  const normReplacementEnd = normFrom + replacementLength;
  const delta = replacementLength - (normTo - normFrom);

  const nextInv = collectDocumentLinkInventory(normNext);

  if (!isBlockShapePreserved(prevInv.blockShapes, nextInv.blockShapes, allowInsertedParagraph)) {
    return {
      error: mode.kind === "apply"
        ? "当前位置无法在不破坏块结构的情况下插入链接"
        : "移除链接不能改变原有块结构",
      ok: false,
    };
  }

  const prevParts = partitionLinksByRange(prevInv.links, normFrom, normTo);
  const nextParts = partitionLinksByRange(nextInv.links, normFrom, normReplacementEnd);

  if (prevParts.overlap.length > 0) {
    return {
      error: mode.kind === "apply"
        ? "不能在已有链接内部局部插入或修改链接"
        : "当前选区不是生效的 Markdown 链接",
      ok: false,
    };
  }
  if (nextParts.overlap.length > 0) {
    return {
      error: mode.kind === "apply"
        ? "当前位置插入链接会影响相邻链接"
        : "移除链接不能破坏相邻的链接或自动链接",
      ok: false,
    };
  }

  // Inserting at a blank line can legitimately shift subsequent block indices (new paragraph)
  // OR line indices within a paragraph (`\n[b](/b)` at 0..0: `l:0` -> `l:1`), while keeping
  // exact document-offset shift and block-shape invariants.
  const checkAfterSlotKey = !allowInsertedParagraph && prevInv.blockShapes.length === nextInv.blockShapes.length;
  if (prevParts.before.length !== nextParts.before.length || prevParts.after.length !== nextParts.after.length) {
    return {
      error: mode.kind === "apply"
        ? "当前位置插入链接会影响相邻链接"
        : "移除链接不能破坏相邻的链接或自动链接",
      ok: false,
    };
  }
  for (let i = 0; i < prevParts.before.length; i += 1) {
    if (!sameDocumentLinkEntry(prevParts.before[i]!, nextParts.before[i]!, 0, true)) {
      return {
        error: mode.kind === "apply"
          ? "当前位置插入链接会影响相邻链接"
          : "移除链接不能破坏相邻的链接或自动链接",
        ok: false,
      };
    }
  }
  for (let i = 0; i < prevParts.after.length; i += 1) {
    if (!sameDocumentLinkEntry(prevParts.after[i]!, nextParts.after[i]!, delta, checkAfterSlotKey)) {
      return {
        error: mode.kind === "apply"
          ? "当前位置插入链接会影响相邻链接"
          : "移除链接不能破坏相邻的链接或自动链接",
        ok: false,
      };
    }
  }

  if (mode.kind === "apply") {
    if (mode.existing) {
      if (
        prevParts.inside.length !== 1
        || prevParts.inside[0]!.kind !== "link"
        || prevParts.inside[0]!.docStart !== normFrom
        || prevParts.inside[0]!.docEnd !== normTo
      ) {
        return { error: "当前选区不是生效的 Markdown 链接", ok: false };
      }
    } else if (prevParts.inside.some((link) => link.kind === "link" || link.kind === "externalImage")) {
      return { error: "不能在已有链接外层嵌套链接", ok: false };
    }

    if (nextParts.inside.length !== 1) {
      return { error: "当前位置无法生成生效的 Markdown 链接", ok: false };
    }
    const inserted = nextParts.inside[0]!;
    const expectedLinkStart = linkStartOffset ?? normFrom;
    const expectedLinkEnd = linkEndOffset ?? normReplacementEnd;
    if (
      inserted.kind !== "link"
      || inserted.href !== mode.expectedHref
      || inserted.docStart !== expectedLinkStart
      || inserted.docEnd !== expectedLinkEnd
      || (mode.existing && inserted.slotKey !== prevParts.inside[0]!.slotKey)
    ) {
      return { error: "当前位置无法生成生效的 Markdown 链接", ok: false };
    }

    const prevSlot = findSlotContainingRange(prevInv.slots, normFrom, normTo);
    const nextSlot = findSlotContainingRange(nextInv.slots, expectedLinkStart, expectedLinkEnd);
    if (!nextSlot) {
      return { error: "当前位置无法生成生效的 Markdown 链接", ok: false };
    }

    if (mode.isEmptySelection) {
      let removedChildren: OrfInlineMarkdownNode[] | null = null;
      const nextSemantic = parseInlineInternal(nextSlot.text, {
        allowLinks: true,
        baseDepth: 0,
        semanticTransform: {
          linkTransform: {
            docEnd: expectedLinkEnd,
            docStart: expectedLinkStart,
            mode: "remove",
            onRemovedChildren: (children) => {
              removedChildren = children;
            },
          },
          slot: nextSlot,
        },
      });
      if (!removedChildren || !deepEqualInlineNodes(removedChildren, [{ kind: "text", text: mode.expectedHref }])) {
        return { error: "当前位置无法无损插入链接", ok: false };
      }
      if (prevSlot) {
        const prevSemantic = parseInlineInternal(prevSlot.text, { allowLinks: true, baseDepth: 0 });
        if (!deepEqualInlineNodes(prevSemantic, nextSemantic)) {
          return { error: "当前位置添加链接会改变原有格式或可见文本", ok: false };
        }
      } else if (nextSemantic.length > 0) {
        return { error: "当前位置无法无损插入链接", ok: false };
      }
      return { ok: true };
    }

    if (!prevSlot) {
      return { error: "当前位置无法生成生效的 Markdown 链接", ok: false };
    }
    const prevSemantic = parseInlineInternal(prevSlot.text, {
      allowLinks: true,
      baseDepth: 0,
      semanticTransform: mode.existing
        ? { linkTransform: { docEnd: normTo, docStart: normFrom, mode: "unwrap" }, slot: prevSlot }
        : { slot: prevSlot, unwrapAutolinkDocRange: { docEnd: normTo, docStart: normFrom } },
    });
    const nextSemantic = parseInlineInternal(nextSlot.text, {
      allowLinks: true,
      baseDepth: 0,
      semanticTransform: {
        linkTransform: { docEnd: expectedLinkEnd, docStart: expectedLinkStart, mode: "unwrap" },
        slot: nextSlot,
      },
    });
    if (!deepEqualInlineNodes(prevSemantic, nextSemantic)) {
      return { error: "当前选区无法在不改变原有格式、转义或可见文本的情况下添加链接", ok: false };
    }
    return { ok: true };
  }

  // `mode.kind === "remove"`: require the removed range to be one real link, and verify full slot AST equivalence
  // (allowing naturally restored autolinks strictly inside the unwrapped range, while forbidding neighbor emphasis,
  // escape, code, or link degradation).
  if (
    prevParts.inside.length !== 1
    || prevParts.inside[0]!.kind !== "link"
    || prevParts.inside[0]!.docStart !== normFrom
    || prevParts.inside[0]!.docEnd !== normTo
  ) {
    return { error: "当前选区不是生效的 Markdown 链接", ok: false };
  }
  if (nextParts.inside.some((link) => link.kind !== "autolink")) {
    return { error: "移除链接后选区内产生了意外的链接结构", ok: false };
  }
  const prevSlot = findSlotContainingRange(prevInv.slots, normFrom, normTo);
  const nextSlot = findSlotContainingRange(nextInv.slots, normFrom, normReplacementEnd);
  if (!prevSlot || !nextSlot) {
    return { error: "移除链接不能改变原有行内结构", ok: false };
  }
  const prevSemantic = parseInlineInternal(prevSlot.text, {
    allowLinks: true,
    baseDepth: 0,
    semanticTransform: {
      linkTransform: { docEnd: normTo, docStart: normFrom, mode: "unwrap" },
      slot: prevSlot,
    },
  });
  const nextSemantic = parseInlineInternal(nextSlot.text, {
    allowLinks: true,
    baseDepth: 0,
    semanticTransform: {
      slot: nextSlot,
      unwrapAutolinkDocRange: { docEnd: normReplacementEnd, docStart: normFrom },
    },
  });
  if (!deepEqualInlineNodes(prevSemantic, nextSemantic)) {
    return { error: "移除链接会改变相邻强调、转义或可见文本语义", ok: false };
  }
  return { ok: true };
}

function isSoleInterParagraphBlankLine(normalizedMarkdown: string, offset: number) {
  if (!isBlankLineAtOffset(normalizedMarkdown, offset)) return false;
  let lineStart = offset;
  while (lineStart > 0 && normalizedMarkdown[lineStart - 1] !== "\n") lineStart -= 1;
  let lineEnd = offset;
  while (lineEnd < normalizedMarkdown.length && normalizedMarkdown[lineEnd] !== "\n") lineEnd += 1;
  if (lineStart === 0 || lineEnd >= normalizedMarkdown.length) return false;

  // Check whether the line immediately before and immediately after this blank line are both non-blank.
  let prevStart = lineStart - 1;
  while (prevStart > 0 && normalizedMarkdown[prevStart - 1] !== "\n") prevStart -= 1;
  let nextEnd = lineEnd + 1;
  while (nextEnd < normalizedMarkdown.length && normalizedMarkdown[nextEnd] !== "\n") nextEnd += 1;
  return (
    normalizedMarkdown.slice(prevStart, lineStart - 1).trim().length > 0
    && normalizedMarkdown.slice(lineEnd + 1, nextEnd).trim().length > 0
  );
}

function escapePassiveInlineMarkdownInSelection(
  selected: string,
  normFrom: number,
  expectedPairs: readonly DocumentEmphasisPairEntry[],
  expectedCodes: readonly DocumentRangeEntry[],
  expectedHardBreaks: readonly DocumentRangeEntry[],
  expectedAutolinks: readonly DocumentLinkEntry[],
  isTableSlot: boolean,
) {
  const activeMask = new Uint8Array(selected.length);
  const autolinkMask = new Uint8Array(selected.length);
  const markRange = (mask: Uint8Array, docStart: number, docEnd: number) => {
    const start = Math.max(0, docStart - normFrom);
    const end = Math.min(selected.length, docEnd - normFrom);
    for (let i = start; i < end; i += 1) mask[i] = 1;
  };
  for (const pair of expectedPairs) {
    markRange(activeMask, pair.openStart, pair.openEnd);
    markRange(activeMask, pair.closeStart, pair.closeEnd);
  }
  for (const item of expectedCodes) markRange(activeMask, item.docStart, item.docEnd);
  for (const item of expectedHardBreaks) markRange(activeMask, item.docStart, item.docEnd);
  for (const item of expectedAutolinks) markRange(autolinkMask, item.docStart, item.docEnd);

  let output = "";
  for (let idx = 0; idx < selected.length; idx += 1) {
    if (activeMask[idx]) {
      output += selected[idx]!;
      continue;
    }
    const ch = selected[idx]!;
    if (ch === "\\") {
      if (autolinkMask[idx] && !(isTableSlot && selected[idx + 1] === "|")) {
        // Inside bare autolinks (`https://...`), `\` is literal text rather than an escape introducer,
        // except `\|` inside a table cell where `\|` is the cell-level pipe escape.
        output += "\\\\";
        continue;
      }
      if (idx + 1 < selected.length) {
        output += `${ch}${selected[idx + 1]}`;
        idx += 1;
        continue;
      }
    }
    if (ch === "*" || ch === "_" || ch === "~" || ch === "`" || ch === "[" || ch === "]") {
      output += `\\${ch}`;
      continue;
    }
    if (ch === "<" && hardBreakLengthAt(selected, idx)) {
      output += "\\<";
      continue;
    }
    output += ch;
  }
  return isEscapedOrfMarkdownToken(`${output}]`, output.length) ? `${output}\\` : output;
}

// Computes candidate protected label (using the ALREADY collected `prevInv` spans — zero duplicate parsing!)
// whenever the naive bracket-escaped label fails full-AST semantic equivalence (e.g. `sk*xxx*ddd` selecting `*xxx*`,
// `2*3和*重点*` selecting `*3和*重点*`, or wrapping a bare autolink containing `_`).
function buildProtectedDocumentLinkLabel(
  prevInv: DocumentLinkInventory,
  normFrom: number,
  normTo: number,
  selected: string,
): { error: string; ok: false } | { labelRaw?: string; ok: true } {
  const slot = findSlotContainingRange(prevInv.slots, normFrom, normTo);
  if (!slot) return { ok: true };

  const slotCodes = prevInv.codes.filter((item) => item.slotKey === slot.slotKey);
  const slotHardBreaks = prevInv.hardBreaks.filter((item) => item.slotKey === slot.slotKey);
  const slotPairs = prevInv.emphasisPairs.filter((item) => item.slotKey === slot.slotKey);

  for (const code of slotCodes) {
    if (code.docStart < normTo && code.docEnd > normFrom && !(code.docStart >= normFrom && code.docEnd <= normTo)) {
      return { error: "不能只选中行内代码的一部分添加链接", ok: false };
    }
  }
  for (const hb of slotHardBreaks) {
    if (hb.docStart < normTo && hb.docEnd > normFrom && !(hb.docStart >= normFrom && hb.docEnd <= normTo)) {
      return { error: "不能只选中换行标记的一部分添加链接", ok: false };
    }
  }
  for (const pair of slotPairs) {
    const openTouches = pair.openStart < normTo && pair.openEnd > normFrom;
    const closeTouches = pair.closeStart < normTo && pair.closeEnd > normFrom;
    const completelyInside = pair.openStart >= normFrom && pair.closeEnd <= normTo;
    if ((openTouches || closeTouches) && !completelyInside) {
      return { error: "不能只选中强调语法的一部分添加链接", ok: false };
    }
  }

  const exactAutolink = prevInv.links.some(
    (item) => item.kind === "autolink" && item.docStart === normFrom && item.docEnd === normTo,
  );
  if (exactAutolink) {
    return { labelRaw: escapeOrfMarkdownLiteralText(selected), ok: true };
  }

  const expectedPairs = slotPairs.filter((pair) => pair.openStart >= normFrom && pair.closeEnd <= normTo);
  const expectedCodes = slotCodes.filter((item) => item.docStart >= normFrom && item.docEnd <= normTo);
  const expectedHardBreaks = slotHardBreaks.filter((item) => item.docStart >= normFrom && item.docEnd <= normTo);
  const expectedAutolinks = prevInv.links.filter(
    (item) => item.slotKey === slot.slotKey && item.kind === "autolink" && item.docStart >= normFrom && item.docEnd <= normTo,
  );
  return {
    labelRaw: escapePassiveInlineMarkdownInSelection(
      selected,
      normFrom,
      expectedPairs,
      expectedCodes,
      expectedHardBreaks,
      expectedAutolinks,
      /(?:^|:)table:/.test(slot.slotKey),
    ),
    ok: true,
  };
}

export function applyOrfMarkdownLinkInDocument(
  markdown: string,
  range: { from: number; to: number },
  rawHref: string,
): DocumentLinkEditResult {
  const resolved = resolveOrfMarkdownLinkSelection(markdown, range);
  if (!resolved.ok) return resolved;
  const { existing, from, selected, to } = resolved;

  if (selectionIntersectsBusinessToken(markdown, from, to)) {
    return { error: "不能在成员提及或附件内添加、修改或移除链接", ok: false };
  }

  const hasCr = markdown.includes("\r");
  const normPrev = normalizeOrfMarkdownLineEndings(markdown);
  const normFrom = hasCr ? normalizeCrLfOffset(markdown, from) : from;
  const normTo = hasCr ? normalizeCrLfOffset(markdown, to) : to;
  const prevInv = collectDocumentLinkInventory(normPrev);

  const allowInsertedParagraph = from === to && isBlankLineAtOffset(normPrev, normFrom);
  // When inserting into the sole blank separator line between two paragraphs (`"甲\n\n乙"` at offset 2),
  // preserve both paragraph breaks by wrapping the inserted link in blank-line separators.
  const padParagraphSeparators = allowInsertedParagraph && isSoleInterParagraphBlankLine(normPrev, normFrom);
  const lineEnding = markdown.includes("\r\n") ? "\r\n" : "\n";

  const tryApplyCandidate = (labelRawOverride?: string): DocumentLinkEditResult => {
    const applied = buildOrfMarkdownLinkResult(selected, rawHref, labelRawOverride);
    if (!applied.ok) return applied;

    const reparsed = parseOrfMarkdownLinkToken(applied.token);
    if (!reparsed) {
      return { error: "当前选区无法生成合法的 Markdown 链接", ok: false };
    }

    const replacement = padParagraphSeparators ? `${lineEnding}${applied.token}${lineEnding}` : applied.token;
    const normReplacementLength = padParagraphSeparators ? applied.token.length + 2 : applied.token.length;
    const nextMarkdown = `${markdown.slice(0, from)}${replacement}${markdown.slice(to)}`;
    if (!sameStringSequence(orderedBusinessRefKeys(markdown), orderedBusinessRefKeys(nextMarkdown))) {
      return { error: "链接编辑不能改变正文中的成员提及或附件引用", ok: false };
    }

    const validation = validateDocumentLinkEdit({
      allowInsertedParagraph,
      from,
      linkEndOffset: padParagraphSeparators ? normFrom + 1 + applied.token.length : undefined,
      linkStartOffset: padParagraphSeparators ? normFrom + 1 : undefined,
      markdown,
      mode: {
        existing: existing !== null,
        expectedHref: reparsed.href,
        isEmptySelection: from === to,
        kind: "apply",
      },
      nextMarkdown,
      prevInv,
      replacementLength: normReplacementLength,
      to,
    });
    if (!validation.ok) {
      return { error: validation.error ?? "当前位置无法生成生效的 Markdown 链接", ok: false };
    }

    const linkSelectionFrom = padParagraphSeparators ? from + lineEnding.length : from;
    return {
      markdown: nextMarkdown,
      ok: true,
      selection: { from: linkSelectionFrom, to: linkSelectionFrom + applied.token.length },
    };
  };

  // First try the clean standard label; if full-AST semantic validation rejects it for a non-empty non-existing
  // selection (e.g. literal `*xxx*` inside `sk*xxx*ddd`, `2*3和*重点*`, or bare URL with `_`), retry once with
  // passive delimiters escaped from the already-parsed `prevInv` spans.
  const primary = tryApplyCandidate();
  if (primary.ok || existing || selected.length === 0) return primary;

  const protectedCandidate = buildProtectedDocumentLinkLabel(prevInv, normFrom, normTo, selected);
  if (!protectedCandidate.ok) return protectedCandidate;
  if (protectedCandidate.labelRaw === undefined) return primary;

  const fallback = tryApplyCandidate(protectedCandidate.labelRaw);
  return fallback.ok ? fallback : primary;
}

export function removeOrfMarkdownLinkInDocument(
  markdown: string,
  range: { from: number; to: number },
): DocumentLinkEditResult {
  const resolved = resolveOrfMarkdownLinkSelection(markdown, range);
  if (!resolved.ok) return resolved;
  const { existing, from, selected, to } = resolved;

  if (selectionIntersectsBusinessToken(markdown, from, to)) {
    return { error: "不能在成员提及或附件内添加、修改或移除链接", ok: false };
  }

  if (!existing) {
    return { error: "当前选区不是生效的 Markdown 链接", ok: false };
  }

  const hasCr = markdown.includes("\r");
  const normPrev = normalizeOrfMarkdownLineEndings(markdown);
  const normFrom = hasCr ? normalizeCrLfOffset(markdown, from) : from;
  const normTo = hasCr ? normalizeCrLfOffset(markdown, to) : to;
  const prevInv = collectDocumentLinkInventory(normPrev);
  const prevSlot = findSlotContainingRange(prevInv.slots, normFrom, normTo);
  const isTableSlot = prevSlot !== undefined && /(?:^|:)table:/.test(prevSlot.slotKey);

  const unwrapped = removeOrfMarkdownLinkInternal(selected, !isTableSlot);
  const nextMarkdown = `${markdown.slice(0, from)}${unwrapped}${markdown.slice(to)}`;
  if (!sameStringSequence(orderedBusinessRefKeys(markdown), orderedBusinessRefKeys(nextMarkdown))) {
    return { error: "移除链接不能改变正文中的成员提及或附件引用", ok: false };
  }
  const validation = validateDocumentLinkEdit({
    allowInsertedParagraph: false,
    from,
    markdown,
    mode: { kind: "remove" },
    nextMarkdown,
    prevInv,
    replacementLength: unwrapped.length,
    to,
  });
  if (!validation.ok) {
    return { error: validation.error ?? "当前选区不是生效的 Markdown 链接", ok: false };
  }

  return {
    markdown: nextMarkdown,
    ok: true,
    selection: { from, to: from + unwrapped.length },
  };
}
