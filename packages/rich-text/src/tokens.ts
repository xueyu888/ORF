export type OrfAttachmentReference =
  | { alt: string; attachmentId: string; kind: "attached" }
  | { alt: string; kind: "pending"; pendingAttachmentId: string };

export type OrfMentionReference = {
  label: string;
  userId: string;
};

export type OrfRichTextTokenMatch<TReference> = {
  index: number;
  reference: TReference;
  token: string;
};

export type OrfTokenScanWatermark = {
  attachmentIdFailedUntil: number;
  attachmentLabelFailedUntil: number;
  mentionIdFailedUntil: number;
  mentionLabelFailedUntil: number;
};

const orfMarkdownEscapableChars = "\\`*_[]()!|~#>+-.:/<";

export function createOrfTokenScanWatermark(): OrfTokenScanWatermark {
  return {
    attachmentIdFailedUntil: -1,
    attachmentLabelFailedUntil: -1,
    mentionIdFailedUntil: -1,
    mentionLabelFailedUntil: -1,
  };
}

export function normalizeOrfMarkdownLineEndings(value: string) {
  return value.replace(/\r\n?|[\u2028\u2029]/g, "\n");
}

export function decodeOrfRichTextUserId(rawUserId: string) {
  try {
    return decodeURIComponent(rawUserId);
  } catch {
    return rawUserId;
  }
}

export function isOrfMarkdownEscapableChar(character: string | undefined) {
  return character !== undefined && character.length === 1 && orfMarkdownEscapableChars.includes(character);
}

export function isEscapedOrfMarkdownToken(value: string, index: number) {
  let backslashCount = 0;
  for (let cursor = index - 1; cursor >= 0 && value[cursor] === "\\"; cursor -= 1) {
    backslashCount += 1;
  }
  return backslashCount % 2 === 1;
}

export function unescapeOrfMarkdownPlainText(value: string) {
  if (!value.includes("\\")) return value;
  let output = "";
  for (let index = 0; index < value.length; index += 1) {
    const next = value[index + 1];
    if (value[index] === "\\" && isOrfMarkdownEscapableChar(next)) {
      output += next;
      index += 1;
      continue;
    }
    output += value[index];
  }
  return output;
}

export function orfRichTextMentionLabel(label: string) {
  return label.replace(/[\]\r\n\u2028\u2029]/g, " ").trim() || "成员";
}

export function orfRichTextImageAlt(alt: string) {
  return alt.replace(/[\]\r\n\u2028\u2029]/g, " ").trim() || "附件";
}

export function orfMentionMarkdown(reference: OrfMentionReference) {
  return `@[${orfRichTextMentionLabel(reference.label)}](orf-user:${encodeURIComponent(reference.userId).replace(/\(/g, "%28").replace(/\)/g, "%29")})`;
}

export function orfAttachmentMarkdown(reference: OrfAttachmentReference) {
  const alt = orfRichTextImageAlt(reference.alt);
  if (reference.kind === "pending") {
    return `![${alt}](orf-pending-attachment:${reference.pendingAttachmentId})`;
  }
  return `![${alt}](orf-attachment:${reference.attachmentId})`;
}

function isAttachmentIdChar(character: string | undefined) {
  if (!character) return false;
  const code = character.charCodeAt(0);
  return (
    (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 45
  );
}

function findNextCharOrNewline(value: string, fromIndex: number, target: string) {
  for (let index = fromIndex; index < value.length; index += 1) {
    const ch = value[index];
    if (ch === target || ch === "\n" || ch === "\r" || ch === "\u2028" || ch === "\u2029") return index;
  }
  return value.length;
}

// Single-pass provably O(n) matcher shared by global scanners and inlineMarkdown.ts.
// Validates the fixed protocol prefix first, then scans only valid ID characters with monotonic
// label/id watermarks so malformed inputs like `"![x](orf-attachment:a!".repeat(n) + ")"` stay O(n).
export function tryMatchOrfAttachmentTokenAtWithWatermark(
  markdown: string,
  index: number,
  watermark: OrfTokenScanWatermark,
): OrfRichTextTokenMatch<OrfAttachmentReference> | null {
  if (markdown[index] !== "!" || markdown[index + 1] !== "[") return null;
  if (index < watermark.attachmentLabelFailedUntil) return null;

  const closeBracket = findNextCharOrNewline(markdown, index + 2, "]");
  if (markdown[closeBracket] !== "]") {
    watermark.attachmentLabelFailedUntil = closeBracket;
    return null;
  }

  const afterBracket = closeBracket + 1;
  let kind: "attached" | "pending";
  let idStart: number;
  if (markdown.startsWith("(orf-attachment:", afterBracket)) {
    kind = "attached";
    idStart = afterBracket + 16;
  } else if (markdown.startsWith("(orf-pending-attachment:", afterBracket)) {
    kind = "pending";
    idStart = afterBracket + 24;
  } else {
    watermark.attachmentLabelFailedUntil = closeBracket;
    return null;
  }

  if (idStart < watermark.attachmentIdFailedUntil) {
    watermark.attachmentLabelFailedUntil = closeBracket;
    return null;
  }

  let idEnd = idStart;
  while (idEnd < markdown.length && isAttachmentIdChar(markdown[idEnd])) idEnd += 1;
  if (idEnd === idStart || markdown[idEnd] !== ")") {
    watermark.attachmentLabelFailedUntil = closeBracket;
    if (markdown[idEnd] !== ")" && idEnd > watermark.attachmentIdFailedUntil) {
      watermark.attachmentIdFailedUntil = idEnd;
    }
    return null;
  }

  const alt = orfRichTextImageAlt(markdown.slice(index + 2, closeBracket));
  const id = markdown.slice(idStart, idEnd);
  return {
    index,
    reference: kind === "pending"
      ? { alt, kind: "pending", pendingAttachmentId: id }
      : { alt, attachmentId: id, kind: "attached" },
    token: markdown.slice(index, idEnd + 1),
  };
}

export function tryMatchOrfMentionTokenAtWithWatermark(
  markdown: string,
  index: number,
  watermark: OrfTokenScanWatermark,
): OrfRichTextTokenMatch<OrfMentionReference> | null {
  if (markdown[index] !== "@" || markdown[index + 1] !== "[") return null;
  if (index < watermark.mentionLabelFailedUntil) return null;

  const closeBracket = findNextCharOrNewline(markdown, index + 2, "]");
  if (markdown[closeBracket] !== "]") {
    watermark.mentionLabelFailedUntil = closeBracket;
    return null;
  }

  const afterBracket = closeBracket + 1;
  if (!markdown.startsWith("(orf-user:", afterBracket)) {
    watermark.mentionLabelFailedUntil = closeBracket;
    return null;
  }

  const idStart = afterBracket + 10;
  if (idStart < watermark.mentionIdFailedUntil) {
    watermark.mentionLabelFailedUntil = closeBracket;
    return null;
  }

  let idEnd = idStart;
  while (idEnd < markdown.length) {
    const ch = markdown[idEnd];
    if (ch === ")" || /\s/.test(ch!)) break;
    idEnd += 1;
  }
  if (idEnd === idStart || markdown[idEnd] !== ")") {
    watermark.mentionLabelFailedUntil = closeBracket;
    if (markdown[idEnd] !== ")" && idEnd > watermark.mentionIdFailedUntil) {
      watermark.mentionIdFailedUntil = idEnd;
    }
    return null;
  }

  return {
    index,
    reference: {
      label: orfRichTextMentionLabel(markdown.slice(index + 2, closeBracket) || "成员"),
      userId: decodeOrfRichTextUserId(markdown.slice(idStart, idEnd)),
    },
    token: markdown.slice(index, idEnd + 1),
  };
}

export function matchOrfAttachmentMarkdownTokenAt(
  markdown: string,
  index: number,
): OrfRichTextTokenMatch<OrfAttachmentReference> | null {
  return tryMatchOrfAttachmentTokenAtWithWatermark(markdown, index, createOrfTokenScanWatermark());
}

export function matchOrfMentionMarkdownTokenAt(
  markdown: string,
  index: number,
): OrfRichTextTokenMatch<OrfMentionReference> | null {
  return tryMatchOrfMentionTokenAtWithWatermark(markdown, index, createOrfTokenScanWatermark());
}

export function parseOrfAttachmentMarkdownToken(value: string): OrfAttachmentReference | null {
  const trimmed = value.trim();
  const match = matchOrfAttachmentMarkdownTokenAt(trimmed, 0);
  if (!match || match.token.length !== trimmed.length) return null;
  return match.reference;
}

export function parseOrfMentionMarkdownToken(value: string): OrfMentionReference | null {
  const trimmed = value.trim();
  const match = matchOrfMentionMarkdownTokenAt(trimmed, 0);
  if (!match || match.token.length !== trimmed.length) return null;
  return match.reference;
}

function scanOrfMarkdownTokens<TReference>(
  markdown: string,
  prefix: "![" | "@[",
  tryMatch: (input: string, index: number, watermark: OrfTokenScanWatermark) => OrfRichTextTokenMatch<TReference> | null,
): OrfRichTextTokenMatch<TReference>[] {
  const matches: OrfRichTextTokenMatch<TReference>[] = [];
  const watermark = createOrfTokenScanWatermark();
  let cursor = 0;

  while (cursor < markdown.length) {
    const found = markdown.indexOf(prefix, cursor);
    if (found === -1) break;
    if (isEscapedOrfMarkdownToken(markdown, found)) {
      cursor = found + 2;
      continue;
    }
    const match = tryMatch(markdown, found, watermark);
    if (match) {
      matches.push(match);
      cursor = found + match.token.length;
      continue;
    }
    cursor = found + 2;
  }

  return matches;
}

export function matchOrfAttachmentMarkdownTokens(markdown: string): OrfRichTextTokenMatch<OrfAttachmentReference>[] {
  return scanOrfMarkdownTokens(markdown, "![", tryMatchOrfAttachmentTokenAtWithWatermark);
}

export function matchOrfMentionMarkdownTokens(markdown: string): OrfRichTextTokenMatch<OrfMentionReference>[] {
  return scanOrfMarkdownTokens(markdown, "@[", tryMatchOrfMentionTokenAtWithWatermark);
}

export function orfMentionMarkdownTokensToPlainText(markdown: string) {
  let output = "";
  let index = 0;

  for (const match of matchOrfMentionMarkdownTokens(markdown)) {
    output += markdown.slice(index, match.index);
    output += `@${match.reference.label}`;
    index = match.index + match.token.length;
  }

  return output + markdown.slice(index);
}

export function replaceOrfAttachmentMarkdownTokens(
  markdown: string,
  replacement: (reference: OrfAttachmentReference, token: string) => string,
) {
  let output = "";
  let index = 0;

  for (const match of matchOrfAttachmentMarkdownTokens(markdown)) {
    output += markdown.slice(index, match.index);
    output += replacement(match.reference, match.token);
    index = match.index + match.token.length;
  }

  return output + markdown.slice(index);
}
