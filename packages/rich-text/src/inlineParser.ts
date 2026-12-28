import { type OrfMarkdownInlineSlot } from "./blocks";
import {
  findRawAutolinkContinuationEnd,
  scanAutolinkAt,
  splitAutolinkTrailingText,
  validAutolinkUrlPattern,
} from "./inlineAutolink";
import {
  type DelimiterChar,
  type DelimiterEntry,
  type EmphasisKind,
  type WrapRecord,
  LineDelimiterResolver,
  classifyDelimiterRun,
  isAsciiWordChar,
  isDelimiterChar,
  isEligibleDelimiterRun,
  isWhitespaceChar,
} from "./inlineDelimiters";
import {
  BacktickRunIndex,
  buildHrefCloseParenMap,
  hrefForOrfAutolink,
  normalizeSafeOrfRichTextHref,
  orfWhitespaceEntityPattern,
  scanMarkdownLinkAt,
  skipBacktickRun,
} from "./inlineHref";
import {
  type OrfAttachmentReference,
  type OrfMentionReference,
  createOrfTokenScanWatermark,
  isEscapedOrfMarkdownToken,
  isOrfMarkdownEscapableChar,
  normalizeOrfMarkdownLineEndings,
  tryMatchOrfAttachmentTokenAtWithWatermark,
  tryMatchOrfMentionTokenAtWithWatermark,
  unescapeOrfMarkdownPlainText,
} from "./tokens";

export type OrfInlineMarkdownNode =
  | { kind: "attachment"; reference: OrfAttachmentReference; token: string }
  | { kind: "autolink"; text: string }
  | { kind: "bold"; children: OrfInlineMarkdownNode[] }
  | { kind: "code"; text: string }
  | { kind: "externalImage"; alt: string; children: OrfInlineMarkdownNode[]; href: string; raw: string }
  | { kind: "hardBreak" }
  | { kind: "italic"; children: OrfInlineMarkdownNode[] }
  | { kind: "link"; children: OrfInlineMarkdownNode[]; href: string }
  | { kind: "mention"; reference: OrfMentionReference; token: string }
  | { kind: "strike"; children: OrfInlineMarkdownNode[] }
  | { kind: "text"; text: string };

export type InlineSpanEvent =
  | { end: number; href: string; kind: "autolink" | "externalImage" | "link"; start: number; text?: string }
  | { end: number; kind: "attachment"; reference: OrfAttachmentReference; start: number }
  | { end: number; kind: "code" | "literalLink"; start: number }
  | { end: number; kind: "emphasisClose" | "emphasisOpen"; start: number }
  | { closeEnd: number; closeStart: number; emphasisKind: EmphasisKind; kind: "emphasisPair"; openEnd: number; openStart: number }
  | { end: number; kind: "hardBreak"; start: number }
  | { end: number; kind: "mention"; reference: OrfMentionReference; start: number };

type InlineToken =
  | { kind: "node"; node: OrfInlineMarkdownNode; end?: number; start?: number }
  | { kind: "autolinkCandidate"; cjkTail: string; delimCount: number; prefix: string; start: number }
  | { kind: "autolinkTail"; text: string }
  | { kind: "pendingLink"; end: number; href: string; labelRaw: string; start: number }
  | { kind: "pendingExternalImage"; end: number; href: string; labelRaw: string; raw: string; start: number }
  | { kind: "delimiter"; entry: DelimiterEntry };

const MAX_INLINE_NESTING_DEPTH = 8;

const inlineMarkdownTriggerPattern = /[\\*_~`[\]!@<&hHwW/]/;
const emptyOpenWraps: ReadonlyMap<number, WrapRecord[]> = new Map();
const emptyCloseCounts: ReadonlyMap<number, number> = new Map();

const whitespaceEntity = new RegExp(orfWhitespaceEntityPattern.source, "y");
const explicitHardBreakStickyPattern = /<[bB][rR][ \t]*\/?>/y;
const globDotStarStickyPattern = /\*\*?\.\*/y;

const nonAsciiPathCharPattern = /[^A-Za-z0-9_./-]/;

export function hardBreakLengthAt(input: string, index: number) {
  explicitHardBreakStickyPattern.lastIndex = index;
  return explicitHardBreakStickyPattern.exec(input)?.[0].length ?? 0;
}

function pushTextNode(nodes: OrfInlineMarkdownNode[], text: string) {
  if (!text) return;
  const last = nodes[nodes.length - 1];
  if (last?.kind === "text") {
    last.text += text;
    return;
  }
  nodes.push({ kind: "text", text });
}

export function mapSlotRangeToDoc(slot: OrfMarkdownInlineSlot, start: number, end: number): { docEnd: number; docStart: number } {
  if (slot.charStarts && slot.charEnds && start < slot.charStarts.length && end > start && end - 1 < slot.charEnds.length) {
    return {
      docEnd: slot.charEnds[end - 1]!,
      docStart: slot.charStarts[start]!,
    };
  }
  return {
    docEnd: slot.docStart + end,
    docStart: slot.docStart + start,
  };
}

type SlotSemanticTransform = {
  linkTransform?: {
    docEnd: number;
    docStart: number;
    mode: "remove" | "unwrap";
    onRemovedChildren?: (children: OrfInlineMarkdownNode[]) => void;
  };
  slot: OrfMarkdownInlineSlot;
  unwrapAutolinkDocRange?: { docEnd: number; docStart: number };
};

type ActiveFrame =
  | { kind: EmphasisKind; literal: false; openEnd: number; openStart: number }
  | { char: DelimiterChar; literal: true; useDelims: 1 | 2 };

function buildNodesFromTokens(
  tokens: readonly InlineToken[],
  openWraps: ReadonlyMap<number, WrapRecord[]>,
  closeCounts: ReadonlyMap<number, number>,
  baseDepth: number,
  onSpan?: (event: InlineSpanEvent) => void,
  semanticTransform?: SlotSemanticTransform,
): OrfInlineMarkdownNode[] {
  const rootChildren: OrfInlineMarkdownNode[] = [];
  const childrenStack: OrfInlineMarkdownNode[][] = [rootChildren];
  const frames: ActiveFrame[] = [];
  let realDepth = baseDepth;

  const appendNode = (node: OrfInlineMarkdownNode) => {
    const current = childrenStack[childrenStack.length - 1]!;
    if (node.kind === "text") {
      pushTextNode(current, node.text);
      return;
    }
    current.push(node);
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "node") {
      if (onSpan && token.start !== undefined && token.end !== undefined) {
        if (token.node.kind === "text") {
          onSpan({ end: token.end, kind: "literalLink", start: token.start });
        } else if (token.node.kind === "mention") {
          onSpan({ end: token.end, kind: "mention", reference: token.node.reference, start: token.start });
        } else if (token.node.kind === "attachment") {
          onSpan({ end: token.end, kind: "attachment", reference: token.node.reference, start: token.start });
        } else if (token.node.kind === "autolink") {
          onSpan({
            end: token.end,
            href: hrefForOrfAutolink(token.node.text) ?? token.node.text,
            kind: "autolink",
            start: token.start,
            text: token.node.text,
          });
        } else if (token.node.kind === "code") {
          onSpan({ end: token.end, kind: "code", start: token.start });
        } else if (token.node.kind === "hardBreak") {
          onSpan({ end: token.end, kind: "hardBreak", start: token.start });
        }
      }
      if (
        semanticTransform?.unwrapAutolinkDocRange
        && token.node.kind === "autolink"
        && token.start !== undefined
        && token.end !== undefined
      ) {
        const mapped = mapSlotRangeToDoc(semanticTransform.slot, token.start, token.end);
        const range = semanticTransform.unwrapAutolinkDocRange;
        if (mapped.docStart >= range.docStart && mapped.docEnd <= range.docEnd) {
          appendNode({ kind: "text", text: token.node.text });
          continue;
        }
      }
      appendNode(token.node);
      continue;
    }

    if (token.kind === "autolinkCandidate") {
      let mergedUrl = token.prefix;
      let consumedThrough = index;
      for (let offset = 1; offset <= token.delimCount; offset += 1) {
        const delimIndex = index + offset;
        const delimToken = tokens[delimIndex];
        if (
          !delimToken
          || delimToken.kind !== "delimiter"
          || (closeCounts.get(delimIndex) ?? 0) > 0
        ) {
          break;
        }
        mergedUrl += delimToken.entry.char.repeat(delimToken.entry.length);
        consumedThrough = delimIndex;
      }

      const allDelimsUntouched = consumedThrough === index + token.delimCount;
      if (allDelimsUntouched && token.cjkTail) {
        mergedUrl += token.cjkTail;
        consumedThrough += 1;
      }

      const { trailingText, url } = splitAutolinkTrailingText(mergedUrl);
      const finalUrl = url && validAutolinkUrlPattern.test(url) && hrefForOrfAutolink(url) ? url : mergedUrl;
      const finalTrailing = finalUrl === url ? trailingText : "";
      if (onSpan) {
        onSpan({
          end: token.start + finalUrl.length,
          href: hrefForOrfAutolink(finalUrl) ?? finalUrl,
          kind: "autolink",
          start: token.start,
          text: finalUrl,
        });
      }
      let emitAsText = false;
      if (semanticTransform?.unwrapAutolinkDocRange) {
        const mapped = mapSlotRangeToDoc(semanticTransform.slot, token.start, token.start + finalUrl.length);
        const range = semanticTransform.unwrapAutolinkDocRange;
        if (mapped.docStart >= range.docStart && mapped.docEnd <= range.docEnd) {
          emitAsText = true;
        }
      }
      appendNode(emitAsText ? { kind: "text", text: finalUrl } : { kind: "autolink", text: finalUrl });
      if (finalTrailing) appendNode({ kind: "text", text: finalTrailing });
      index = consumedThrough;
      continue;
    }

    if (token.kind === "autolinkTail") {
      appendNode({ kind: "text", text: token.text });
      continue;
    }

    if (token.kind === "pendingLink") {
      if (onSpan) {
        onSpan({ end: token.end, href: token.href, kind: "link", start: token.start });
      }
      const children = parseInlineInternal(token.labelRaw, {
        allowLinks: false,
        baseDepth: realDepth + 1,
      });
      if (semanticTransform?.linkTransform) {
        const mapped = mapSlotRangeToDoc(semanticTransform.slot, token.start, token.end);
        const lt = semanticTransform.linkTransform;
        if (mapped.docStart === lt.docStart && mapped.docEnd === lt.docEnd) {
          if (lt.mode === "unwrap") {
            for (const child of children) appendNode(child);
          } else {
            lt.onRemovedChildren?.(children);
          }
          continue;
        }
      }
      appendNode({ kind: "link", href: token.href, children });
      continue;
    }

    if (token.kind === "pendingExternalImage") {
      const alt = unescapeOrfMarkdownPlainText(token.labelRaw);
      const children = token.labelRaw
        ? parseInlineInternal(token.labelRaw, {
          allowLinks: false,
          baseDepth: realDepth + 1,
        })
        : [];
      if (onSpan && children.length > 0) {
        onSpan({ end: token.end, href: token.href, kind: "externalImage", start: token.start });
      }
      appendNode({
        alt,
        children,
        href: token.href,
        kind: "externalImage",
        raw: token.raw,
      });
      continue;
    }

    const closeCount = closeCounts.get(index) ?? 0;
    let closedRealEmphasis = false;
    for (let closeIdx = 0; closeIdx < closeCount; closeIdx += 1) {
      const frame = frames.pop();
      if (!frame) continue;
      if (frame.literal) {
        appendNode({ kind: "text", text: frame.char.repeat(frame.useDelims) });
      } else {
        const children = childrenStack.pop()!;
        realDepth -= 1;
        closedRealEmphasis = true;
        if (onSpan) {
          onSpan({
            closeEnd: token.entry.sourceEnd,
            closeStart: token.entry.sourceStart,
            emphasisKind: frame.kind,
            kind: "emphasisPair",
            openEnd: frame.openEnd,
            openStart: frame.openStart,
          });
        }
        appendNode({ kind: frame.kind, children });
      }
    }
    if (onSpan && closedRealEmphasis) {
      onSpan({ end: token.entry.sourceEnd, kind: "emphasisClose", start: token.entry.sourceStart });
    }

    if (token.entry.length > 0) {
      appendNode({ kind: "text", text: token.entry.char.repeat(token.entry.length) });
    }

    const opens = openWraps.get(index);
    if (opens) {
      let openedRealEmphasis = false;
      for (let openIdx = opens.length - 1; openIdx >= 0; openIdx -= 1) {
        const wrap = opens[openIdx]!;
        if (realDepth < MAX_INLINE_NESTING_DEPTH) {
          realDepth += 1;
          openedRealEmphasis = true;
          const nextChildren: OrfInlineMarkdownNode[] = [];
          frames.push({
            kind: wrap.kind,
            literal: false,
            openEnd: token.entry.sourceEnd,
            openStart: token.entry.sourceStart,
          });
          childrenStack.push(nextChildren);
        } else {
          appendNode({ kind: "text", text: wrap.char.repeat(wrap.useDelims) });
          frames.push({ char: wrap.char, literal: true, useDelims: wrap.useDelims });
        }
      }
      if (onSpan && openedRealEmphasis) {
        onSpan({ end: token.entry.sourceEnd, kind: "emphasisOpen", start: token.entry.sourceStart });
      }
    }
  }

  return rootChildren;
}

export function parseInlineInternal(
  rawInput: string,
  options: {
    allowLinks: boolean;
    baseDepth: number;
    onSpan?: (event: InlineSpanEvent) => void;
    semanticTransform?: SlotSemanticTransform;
  },
): OrfInlineMarkdownNode[] {
  if (!rawInput) return [];
  const input = normalizeOrfMarkdownLineEndings(rawInput);
  if (!inlineMarkdownTriggerPattern.test(input)) {
    return [{ kind: "text", text: input }];
  }

  const tokens: InlineToken[] = [];
  let openWraps: Map<number, WrapRecord[]> | null = null;
  let closeCounts: Map<number, number> | null = null;
  let resolver: LineDelimiterResolver | undefined;
  let closeParenMap: Map<number, number> | null = null;
  let backtickIndex: BacktickRunIndex | null = null;

  const getCloseParenMap = () => {
    closeParenMap ??= buildHrefCloseParenMap(input);
    return closeParenMap;
  };

  const getBacktickIndex = () => {
    backtickIndex ??= new BacktickRunIndex(input);
    return backtickIndex;
  };

  type MidUrlBreakRecord = {
    breakSourceStart: number;
    delimCount: number;
    delimKeys: string[];
    delimStartTokenIndex: number;
    isFeedbackPath: boolean;
    urlStart: number;
  };

  // Every line lex attempt runs against completely isolated buffers, counters, and monotonic scan watermarks,
  // committing into `tokens` only after the line settles (preventing stale watermarks and cross-line text mutation).
  const lexLineRange = (
    lineStart: number,
    lineEnd: number,
    currentLine: number,
    tokenBase: number,
    rejectedUrlCharKeys: ReadonlyMap<number, ReadonlySet<string>> | null,
  ): { lineDelims: DelimiterEntry[]; lineTokens: InlineToken[]; midUrlBreakRecords: MidUrlBreakRecord[] } => {
    const lineTokens: InlineToken[] = [];
    const lineDelims: DelimiterEntry[] = [];
    const midUrlBreakRecords: MidUrlBreakRecord[] = [];
    const lineWatermark = createOrfTokenScanWatermark();
    const hasLineOpenerByChar: Record<DelimiterChar, boolean> = { "*": false, _: false, "~": false };
    let lineEscapedLinkFailedUntil = -1;
    let meaningfulCount = 0;
    let nonPathBreakCount = 0;
    let whitespaceCount = 0;
    let nonWhitespaceRunCount = 0;
    let inNonWhitespaceRun = false;
    let index = lineStart;

    const markNonWhitespaceRun = () => {
      if (!inNonWhitespaceRun) {
        inNonWhitespaceRun = true;
        nonWhitespaceRunCount += 1;
      }
    };

    const pushLineText = (text: string, literalLinkStart?: number) => {
      if (!text) return;
      let hasNonWs = false;
      let hasWs = false;
      for (let i = 0; i < text.length; i += 1) {
        if (/\s/.test(text[i]!)) {
          hasWs = true;
          inNonWhitespaceRun = false;
        } else {
          hasNonWs = true;
          if (!inNonWhitespaceRun) {
            inNonWhitespaceRun = true;
            nonWhitespaceRunCount += 1;
          }
        }
      }
      if (hasNonWs) meaningfulCount += 1;
      if (hasWs) whitespaceCount += 1;
      if (nonAsciiPathCharPattern.test(text)) nonPathBreakCount += 1;
      const last = lineTokens[lineTokens.length - 1];
      if (literalLinkStart !== undefined) {
        lineTokens.push({ kind: "node", node: { kind: "text", text }, start: literalLinkStart, end: literalLinkStart + text.length });
        return;
      }
      if (last?.kind === "node" && last.node.kind === "text" && last.start === undefined) {
        last.node.text += text;
        return;
      }
      lineTokens.push({ kind: "node", node: { kind: "text", text } });
    };

    const pushLineNode = (node: OrfInlineMarkdownNode, start?: number, end?: number) => {
      meaningfulCount += 1;
      nonPathBreakCount += 1;
      markNonWhitespaceRun();
      lineTokens.push({ end, kind: "node", node, start });
    };

    while (index < lineEnd) {
      const char = input[index] ?? "";

      // Preserve whitespace trimmed by headings, list markers and table columns.
      if (char === "&" || (char === "\\" && input[index + 1] === "&")) {
        const start = char === "&" ? index : index + 1;
        whitespaceEntity.lastIndex = start;
        const entity = whitespaceEntity.exec(input);
        if (entity) {
          pushLineText(char === "\\" ? entity[0] : String.fromCharCode(Number(entity[1])));
          if (char === "&") meaningfulCount++;
          index = whitespaceEntity.lastIndex;
          continue;
        }
      }

      if (char === "\\" && index + 1 < lineEnd) {
        const next = input[index + 1];
        if (next === "!") {
          const escapedAttachment = tryMatchOrfAttachmentTokenAtWithWatermark(input, index + 1, lineWatermark);
          if (escapedAttachment) {
            pushLineText(escapedAttachment.token);
            index += 1 + escapedAttachment.token.length;
            continue;
          }
          if (index + 2 >= lineEscapedLinkFailedUntil && input[index + 2] === "[") {
            const { link: escapedImage, scannedTo } = scanMarkdownLinkAt(input, index + 2, currentLine, getCloseParenMap, getBacktickIndex);
            if (escapedImage) {
              pushLineText(input.slice(index + 1, escapedImage.nextIndex));
              index = escapedImage.nextIndex;
              continue;
            }
            lineEscapedLinkFailedUntil = scannedTo;
          }
        }
        if (next === "@") {
          const escapedMention = tryMatchOrfMentionTokenAtWithWatermark(input, index + 1, lineWatermark);
          if (escapedMention) {
            pushLineText(`\\${escapedMention.token}`);
            index += 1 + escapedMention.token.length;
            continue;
          }
        }
        if (next === "[" && index + 1 >= lineEscapedLinkFailedUntil) {
          const { link: escapedLink, scannedTo } = scanMarkdownLinkAt(input, index + 1, currentLine, getCloseParenMap, getBacktickIndex);
          if (escapedLink) {
            pushLineText(input.slice(index + 1, escapedLink.nextIndex));
            index = escapedLink.nextIndex;
            continue;
          }
          lineEscapedLinkFailedUntil = scannedTo;
        }
        if (isOrfMarkdownEscapableChar(next)) {
          pushLineText(next ?? "");
          index += 2;
          continue;
        }
      }

      const escaped = isEscapedOrfMarkdownToken(input, index);

      // ORF attachment token or external Markdown image
      if (char === "!" && !escaped) {
        const attachmentMatch = tryMatchOrfAttachmentTokenAtWithWatermark(input, index, lineWatermark);
        if (attachmentMatch) {
          pushLineNode(
            { kind: "attachment", reference: attachmentMatch.reference, token: attachmentMatch.token },
            index,
            index + attachmentMatch.token.length,
          );
          index += attachmentMatch.token.length;
          continue;
        }

        if (options.allowLinks && input[index + 1] === "[") {
          const { link: scannedImage } = scanMarkdownLinkAt(input, index + 1, currentLine, getCloseParenMap, getBacktickIndex);
          if (scannedImage) {
            const safeHref = normalizeSafeOrfRichTextHref(scannedImage.href);
            if (safeHref) {
              meaningfulCount += 1;
              nonPathBreakCount += 1;
              markNonWhitespaceRun();
              lineTokens.push({
                end: scannedImage.nextIndex,
                href: safeHref,
                kind: "pendingExternalImage",
                labelRaw: scannedImage.labelRaw,
                raw: input.slice(index, scannedImage.nextIndex),
                start: index,
              });
            } else {
              pushLineText(input.slice(index, scannedImage.nextIndex), index);
            }
            index = scannedImage.nextIndex;
            continue;
          }
        }
      }

      // ORF mention token
      if (char === "@" && !escaped) {
        const mentionMatch = tryMatchOrfMentionTokenAtWithWatermark(input, index, lineWatermark);
        if (mentionMatch) {
          pushLineNode(
            { kind: "mention", reference: mentionMatch.reference, token: mentionMatch.token },
            index,
            index + mentionMatch.token.length,
          );
          index += mentionMatch.token.length;
          continue;
        }
      }

      // Markdown link [label](href)
      if (char === "[" && !escaped && options.allowLinks) {
        const { link: scannedLink } = scanMarkdownLinkAt(input, index, currentLine, getCloseParenMap, getBacktickIndex);
        if (scannedLink) {
          const safeHref = scannedLink.labelRaw.trim() ? normalizeSafeOrfRichTextHref(scannedLink.href) : null;
          if (safeHref) {
            meaningfulCount += 1;
            nonPathBreakCount += 1;
            markNonWhitespaceRun();
            lineTokens.push({
              end: scannedLink.nextIndex,
              href: safeHref,
              kind: "pendingLink",
              labelRaw: scannedLink.labelRaw,
              start: index,
            });
          } else {
            pushLineText(input.slice(index, scannedLink.nextIndex), index);
          }
          index = scannedLink.nextIndex;
          continue;
        }
      }

      // Autolinks (http(s)://, www., /feedback/)
      if (options.allowLinks && !escaped && (char === "h" || char === "H" || char === "w" || char === "W" || char === "/")) {
        const prevChar = index > 0 ? input[index - 1] : undefined;
        const validAutolinkStart = !isAsciiWordChar(prevChar) && (char !== "/" || prevChar !== "/");
        if (validAutolinkStart) {
          const scanned = scanAutolinkAt(input, index, hasLineOpenerByChar, lineWatermark, rejectedUrlCharKeys);
          if (scanned) {
            if (scanned.delimRuns.length === 0) {
              pushLineNode({ kind: "autolink", text: scanned.url }, index, index + scanned.url.length);
            } else {
              meaningfulCount += 1;
              nonPathBreakCount += 1;
              markNonWhitespaceRun();
              lineTokens.push({
                cjkTail: scanned.cjkTail,
                delimCount: scanned.delimRuns.length,
                kind: "autolinkCandidate",
                prefix: scanned.prefix,
                start: index,
              });
              const delimStartTokenIndex = tokenBase + lineTokens.length;
              const rejectedForThisUrl = rejectedUrlCharKeys?.get(index);
              let delimOffset = index + scanned.prefix.length;
              for (const run of scanned.delimRuns) {
                const isRejectedRun = Boolean(rejectedForThisUrl?.has(`${run.char}:${run.length}`));
                const meaningfulCountBefore = meaningfulCount;
                meaningfulCount += 1;
                const entry: DelimiterEntry = {
                  canClose: !isRejectedRun,
                  canOpen: false,
                  char: run.char,
                  globRole: "none",
                  isMidUrlBreak: scanned.midUrlBreakStart !== undefined,
                  isSlashPrefix: false,
                  isSpacedDoubleStarPrefix: false,
                  isUrlTrailingCloser: true,
                  length: run.length,
                  meaningfulCountAtToken: meaningfulCount,
                  meaningfulCountBefore,
                  nonPathBreakCountAtToken: nonPathBreakCount,
                  nonWhitespaceRunCountAtToken: nonWhitespaceRunCount,
                  originalLength: run.length,
                  requiresDoubleMatch: false,
                  sourceEnd: delimOffset + run.length,
                  sourceStart: delimOffset,
                  spanId: 0,
                  tokenIndex: tokenBase + lineTokens.length,
                  whitespaceCountAtToken: whitespaceCount,
                };
                delimOffset += run.length;
                lineTokens.push({ kind: "delimiter", entry });
                if (!isRejectedRun) lineDelims.push(entry);
              }
              if (scanned.midUrlBreakStart !== undefined) {
                midUrlBreakRecords.push({
                  breakSourceStart: scanned.midUrlBreakStart,
                  delimCount: scanned.delimRuns.length,
                  delimKeys: scanned.delimRuns.map((run) => `${run.char}:${run.length}`),
                  delimStartTokenIndex,
                  isFeedbackPath: char === "/",
                  urlStart: index,
                });
              }
              if (scanned.cjkTail) {
                meaningfulCount += 1;
                nonPathBreakCount += 1;
                markNonWhitespaceRun();
                lineTokens.push({ kind: "autolinkTail", text: scanned.cjkTail });
              }
            }
            index += scanned.rawAdvanceLength;
            continue;
          }
        }
      }

      // Inline code span
      if (char === "`" && !escaped) {
        const codeSpan = getBacktickIndex().matchSpan(input, index, currentLine);
        if (codeSpan) {
          pushLineNode({ kind: "code", text: codeSpan.content }, index, codeSpan.nextIndex);
          index = codeSpan.nextIndex;
          continue;
        }
        const runEnd = skipBacktickRun(input, index);
        pushLineText(input.slice(index, runEnd));
        index = runEnd;
        continue;
      }

      // Explicit <br> hard break (horizontal whitespace only so `<br\n>` never bridges lines)
      if (char === "<" && !escaped) {
        const length = hardBreakLengthAt(input, index);
        if (length) {
          pushLineNode({ kind: "hardBreak" }, index, index + length);
          index += length;
          continue;
        }
      }

      // Emphasis / strikethrough delimiter runs (*, _, ~)
      if (isDelimiterChar(char) && !escaped) {
        let runEnd = index + 1;
        while (runEnd < lineEnd && input[runEnd] === char) runEnd += 1;
        const runLength = runEnd - index;

        if (!isEligibleDelimiterRun(char, runLength)) {
          pushLineText(input.slice(index, runEnd));
          index = runEnd;
          continue;
        }

        if (char === "*" && runLength <= 2) {
          globDotStarStickyPattern.lastIndex = index;
          const dotStar = globDotStarStickyPattern.exec(input);
          if (dotStar) {
            const dotStarEnd = index + dotStar[0].length;
            const afterDotStar = input[dotStarEnd];
            if (!isAsciiWordChar(afterDotStar) && afterDotStar !== "*") {
              pushLineText(dotStar[0]);
              index = dotStarEnd;
              continue;
            }
          }
        }

        const prevToken = lineTokens[lineTokens.length - 1];
        const prevWasAutolink =
          prevToken?.kind === "autolinkCandidate"
          || (prevToken?.kind === "node" && prevToken.node.kind === "autolink");
        const classified = classifyDelimiterRun(input, index, runEnd, char, prevWasAutolink);

        if (!classified.canOpen && !classified.canClose) {
          pushLineText(input.slice(index, runEnd));
        } else {
          const meaningfulCountBefore = meaningfulCount;
          meaningfulCount += 1;
          markNonWhitespaceRun();
          const tokenIndex = tokenBase + lineTokens.length;
          let isSpacedDoubleStarPrefix = false;
          if (classified.globRole === "prefix" && !classified.isSlashPrefix && char === "*" && runLength === 2) {
            let probe = runEnd;
            while (probe < lineEnd && /[A-Za-z0-9._-]/.test(input[probe]!)) probe += 1;
            isSpacedDoubleStarPrefix = probe > runEnd && probe < lineEnd && isWhitespaceChar(input[probe]);
          }
          const entry: DelimiterEntry = {
            ...classified,
            char,
            isMidUrlBreak: false,
            isSpacedDoubleStarPrefix,
            isUrlTrailingCloser: prevWasAutolink,
            length: runLength,
            meaningfulCountAtToken: meaningfulCount,
            meaningfulCountBefore,
            nonPathBreakCountAtToken: nonPathBreakCount,
            nonWhitespaceRunCountAtToken: nonWhitespaceRunCount,
            originalLength: runLength,
            sourceEnd: runEnd,
            sourceStart: index,
            spanId: 0,
            tokenIndex,
            whitespaceCountAtToken: whitespaceCount,
          };
          lineTokens.push({ kind: "delimiter", entry });
          lineDelims.push(entry);
          if (entry.canOpen) hasLineOpenerByChar[char] = true;
        }
        index = runEnd;
        continue;
      }

      pushLineText(char);
      index += 1;
    }

    return { lineDelims, lineTokens, midUrlBreakRecords };
  };

  // Rejected mid-URL breaks invalidate `(urlStart, char:len)` for the whole URL (at most 6 distinct eligible
  // `(char, len)` keys exist) and propagate dependent cascades using monotonic cached continuation cursors => strict O(n).
  const MAX_MID_URL_ATTEMPTS = 7;
  let lineStart = 0;
  let currentLine = 0;
  while (lineStart <= input.length) {
    let lineEnd = input.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = input.length;

    const tokenBase = tokens.length;
    let rejectedUrlCharKeys: Map<number, Set<string>> | null = null;
    let committedLineTokens: InlineToken[] = [];

    for (let attempt = 0; attempt < MAX_MID_URL_ATTEMPTS; attempt += 1) {
      const { lineDelims, lineTokens, midUrlBreakRecords } = lexLineRange(
        lineStart,
        lineEnd,
        currentLine,
        tokenBase,
        rejectedUrlCharKeys,
      );
      const closerMatchedOpeners = midUrlBreakRecords.length > 0 && attempt + 1 < MAX_MID_URL_ATTEMPTS
        ? new Map<number, number[]>()
        : undefined;

      if (lineDelims.length >= 2) {
        openWraps ??= new Map();
        closeCounts ??= new Map();
        resolver ??= new LineDelimiterResolver();
        resolver.resolve(lineDelims, openWraps, closeCounts, closerMatchedOpeners);
      }

      if (!closerMatchedOpeners) {
        committedLineTokens = lineTokens;
        break;
      }

      const failedIndices: number[] = [];
      for (let r = 0; r < midUrlBreakRecords.length; r += 1) {
        const rec = midUrlBreakRecords[r]!;
        let anyClosed = false;
        for (let offset = 0; offset < rec.delimCount; offset += 1) {
          if ((closeCounts?.get(rec.delimStartTokenIndex + offset) ?? 0) > 0) {
            anyClosed = true;
            break;
          }
        }
        if (!anyClosed) failedIndices.push(r);
      }
      if (failedIndices.length === 0) {
        committedLineTokens = lineTokens;
        break;
      }

      rejectedUrlCharKeys ??= new Map();
      // O(n) left-to-right cascade propagation with monotonic cached continuation cursors and fresh watermarks:
      // each failed URL rejects all unclosed `(char, len)` keys across that entire URL in one retry.
      const invalidatedOpenerTokens = new Set<number>();
      let delimCursor = 0;
      let maxAbsorbedEnd = -1;
      let cachedNonFeedbackEnd = -1;
      let cachedFeedbackEnd = -1;
      const nonFeedbackWatermark = createOrfTokenScanWatermark();
      const feedbackWatermark = createOrfTokenScanWatermark();
      const failedSet = new Set<number>(failedIndices);

      const getUnbrokenEnd = (fromIdx: number, isFeedbackPath: boolean) => {
        if (isFeedbackPath) {
          if (fromIdx < cachedFeedbackEnd) return cachedFeedbackEnd;
          cachedFeedbackEnd = findRawAutolinkContinuationEnd(input, fromIdx, lineEnd, true, feedbackWatermark);
          return cachedFeedbackEnd;
        }
        if (fromIdx < cachedNonFeedbackEnd) return cachedNonFeedbackEnd;
        cachedNonFeedbackEnd = findRawAutolinkContinuationEnd(input, fromIdx, lineEnd, false, nonFeedbackWatermark);
        return cachedNonFeedbackEnd;
      };

      const absorbRecord = (rec: MidUrlBreakRecord) => {
        let keySet = rejectedUrlCharKeys!.get(rec.urlStart);
        if (!keySet) {
          keySet = new Set();
          rejectedUrlCharKeys!.set(rec.urlStart, keySet);
        }
        for (const key of rec.delimKeys) keySet.add(key);

        const unbrokenEnd = getUnbrokenEnd(rec.breakSourceStart, rec.isFeedbackPath);
        if (unbrokenEnd > maxAbsorbedEnd) maxAbsorbedEnd = unbrokenEnd;
        while (delimCursor < lineDelims.length && lineDelims[delimCursor]!.sourceStart < maxAbsorbedEnd) {
          const delim = lineDelims[delimCursor]!;
          if (delim.sourceStart >= rec.breakSourceStart) {
            invalidatedOpenerTokens.add(delim.tokenIndex);
          }
          delimCursor += 1;
        }
      };

      for (let r = 0; r < midUrlBreakRecords.length; r += 1) {
        const rec = midUrlBreakRecords[r]!;
        if (failedSet.has(r)) {
          absorbRecord(rec);
          continue;
        }
        let hasValidOpener = false;
        for (let offset = 0; offset < rec.delimCount; offset += 1) {
          const openers = closerMatchedOpeners.get(rec.delimStartTokenIndex + offset);
          if (openers?.some((openerToken) => !invalidatedOpenerTokens.has(openerToken))) {
            hasValidOpener = true;
            break;
          }
        }
        if (!hasValidOpener) {
          absorbRecord(rec);
        }
      }

      // Clear any wraps/closes written during this aborted line pass before retrying.
      for (const delim of lineDelims) {
        openWraps?.delete(delim.tokenIndex);
        closeCounts?.delete(delim.tokenIndex);
      }
    }

    for (const token of committedLineTokens) {
      tokens.push(token);
    }

    if (lineEnd >= input.length) break;
    tokens.push({ kind: "node", node: { kind: "text", text: "\n" } });
    currentLine += 1;
    lineStart = lineEnd + 1;
  }

  return buildNodesFromTokens(
    tokens,
    openWraps ?? emptyOpenWraps,
    closeCounts ?? emptyCloseCounts,
    options.baseDepth,
    options.onSpan,
    options.semanticTransform,
  );
}

export function parseOrfInlineMarkdown(input: string): OrfInlineMarkdownNode[] {
  return parseInlineInternal(input, { allowLinks: true, baseDepth: 0 });
}
