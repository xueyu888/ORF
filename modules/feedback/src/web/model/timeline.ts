import type {
  FeedbackGitLabNoteRecord,
  FeedbackReportAttachmentPreviewKind,
  FeedbackWebActivityItem,
  FeedbackWebAttachment,
  FeedbackWebCommentMessage,
  FeedbackWebCommentThread,
} from "../../contracts";

export type FeedbackTimelineFilter = "all" | "internal" | "gitlab" | "activity";

export type FeedbackTimelineCommentEntry = {
  readonly message: FeedbackWebCommentMessage;
  readonly thread: FeedbackWebCommentThread;
};

type FeedbackTimelineEntry =
  | {
      readonly activities: readonly FeedbackWebActivityItem[];
      readonly kind: "activity";
    }
  | {
      readonly activities: readonly FeedbackWebActivityItem[];
      readonly comment: FeedbackTimelineCommentEntry;
      readonly kind: "comment";
    }
  | {
      readonly kind: "gitlabNote";
      readonly note: FeedbackGitLabNoteRecord;
    };

export function feedbackIssueTimelineEntries(
  activities: readonly FeedbackWebActivityItem[],
  comments: readonly FeedbackTimelineCommentEntry[],
  gitlabNotes: readonly FeedbackGitLabNoteRecord[] = [],
): FeedbackTimelineEntry[] {
  const commentIds = new Set(comments.map(({ message }) => message.id));
  const groupedActivities = new Map<string, FeedbackWebActivityItem[]>();
  const standaloneActivities: FeedbackWebActivityItem[] = [];

  for (const activity of activities) {
    if (activity.activityType === "feedback.created" || activity.activityType === "feedback.comment.created") continue;
    const followUpId = feedbackActivityFollowUpId(activity);
    if (!followUpId) {
      standaloneActivities.push(activity);
      continue;
    }
    const group = groupedActivities.get(followUpId) ?? [];
    group.push(activity);
    groupedActivities.set(followUpId, group);
  }

  const items: FeedbackTimelineEntry[] = [
    ...standaloneActivities.map((activity) => ({ activities: [activity], kind: "activity" as const })),
    ...[...groupedActivities.entries()]
      .filter(([followUpId]) => !commentIds.has(followUpId))
      .map(([, entries]) => ({ activities: entries, kind: "activity" as const })),
    ...comments.map((comment) => ({
      activities: groupedActivities.get(comment.message.id) ?? [],
      comment,
      kind: "comment" as const,
    })),
    ...gitlabNotes.map((note) => ({
      kind: "gitlabNote" as const,
      note,
    })),
  ];

  return items.sort((left, right) => {
    const leftAt = feedbackTimelineEntryAt(left);
    const rightAt = feedbackTimelineEntryAt(right);
    const byTime = Date.parse(leftAt) - Date.parse(rightAt) || 0;
    if (byTime !== 0) return byTime;
    if (left.kind === "activity" && right.kind === "activity") {
      return (left.activities[0]?.sequence ?? 0) - (right.activities[0]?.sequence ?? 0);
    }
    if (left.kind === "gitlabNote" && right.kind === "gitlabNote") {
      return left.note.id.localeCompare(right.note.id);
    }
    if (left.kind === "comment" && right.kind === "comment") {
      return left.comment.message.id.localeCompare(right.comment.message.id);
    }
    return timelineKindOrder(left.kind) - timelineKindOrder(right.kind);
  });
}

function timelineKindOrder(kind: FeedbackTimelineEntry["kind"]) {
  if (kind === "comment") return 0;
  if (kind === "gitlabNote") return 1;
  return 2;
}

function feedbackActivityFollowUpId(activity: FeedbackWebActivityItem) {
  const followUpId = activity.payload.followUpId;
  return typeof followUpId === "string" ? followUpId.trim() : "";
}

export type FeedbackTimelineRow = FeedbackTimelineEntry | {
  readonly kind: "reportChanges";
  readonly activities: readonly FeedbackWebActivityItem[];
};

function standaloneReportChange(entry: FeedbackTimelineEntry) {
  if (entry.kind !== "activity" || entry.activities.length !== 1) return;
  const [activity] = entry.activities;
  if (activity.activityType === "feedback.report.changed" && !feedbackActivityFollowUpId(activity)) return activity;
}

export function feedbackTimelineRows(entries: readonly FeedbackTimelineEntry[]): FeedbackTimelineRow[] {
  const rows: FeedbackTimelineRow[] = [];
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index++];
    const first = standaloneReportChange(entry);
    if (!first) {
      rows.push(entry);
      continue;
    }
    const changes = [first];
    while (index < entries.length) {
      const next = standaloneReportChange(entries[index]);
      if (!next || next.actorUserId !== first.actorUserId || next.payload.source !== first.payload.source) break;
      changes.push(next);
      index++;
    }
    rows.push(changes.length === 1 ? entry : { kind: "reportChanges", activities: changes });
  }
  return rows;
}

export function filterFeedbackTimelineRows(
  rows: readonly FeedbackTimelineRow[],
  filter: FeedbackTimelineFilter,
): FeedbackTimelineRow[] {
  if (filter === "all") return [...rows];
  if (filter === "internal") return rows.filter((row) => row.kind === "comment");
  if (filter === "gitlab") return rows.filter((row) => row.kind === "gitlabNote");
  return rows.filter((row) => row.kind === "activity" || row.kind === "reportChanges");
}

export function feedbackTimelineFilterCounts(rows: readonly FeedbackTimelineRow[]): Record<FeedbackTimelineFilter, number> {
  let internal = 0;
  let gitlab = 0;
  let activity = 0;
  for (const row of rows) {
    if (row.kind === "comment") internal += 1;
    else if (row.kind === "gitlabNote") gitlab += 1;
    else activity += 1;
  }
  return { all: rows.length, internal, gitlab, activity };
}

export function feedbackTransitionNote(activity: FeedbackWebActivityItem) {
  const command = activity.payload.command;
  return command && typeof command === "object" && "note" in command && typeof command.note === "string" ? command.note : "";
}

function feedbackTimelineEntryAt(entry: FeedbackTimelineEntry) {
  if (entry.kind === "comment") return entry.comment.message.createdAt;
  if (entry.kind === "gitlabNote") return entry.note.createdAt;
  return entry.activities[0]?.at ?? "";
}

const IMAGE_UPLOAD_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico"]);
const VIDEO_UPLOAD_EXTENSIONS = new Set(["mp4", "webm", "mov", "ogg", "ogv", "m4v"]);

function isSafeRelativeGitLabUploadPath(rawPath: string): boolean {
  if (!rawPath.startsWith("/uploads/")) return false;
  if (rawPath.length <= "/uploads/".length) return false;
  if (rawPath.includes("..") || rawPath.includes("\\") || /[\s?#<>\x00-\x1f\x7f]/.test(rawPath)) return false;
  return true;
}

function gitLabUploadProxyUrl(feedbackId: string, uploadPath: string): string {
  return `/api/issues/${encodeURIComponent(feedbackId)}/gitlab-uploads?path=${encodeURIComponent(uploadPath)}`;
}

function transformOutsideMarkdownCode(markdown: string, transformSegment: (segment: string) => string): string {
  const lines = markdown.split("\n");
  let activeFence: { char: string; length: number } | null = null;
  let plainBuffer: string[] = [];
  const output: string[] = [];

  const flushPlain = () => {
    if (plainBuffer.length === 0) return;
    output.push(transformOutsideInlineCode(plainBuffer.join("\n"), transformSegment));
    plainBuffer = [];
  };

  for (const line of lines) {
    const fenceMatch = /^[ ]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const char = marker[0]!;
      if (!activeFence) {
        flushPlain();
        activeFence = { char, length: marker.length };
        output.push(line);
        continue;
      }
      if (activeFence.char === char && marker.length >= activeFence.length && /^[ ]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)) {
        activeFence = null;
        output.push(line);
        continue;
      }
    }
    if (activeFence) output.push(line);
    else plainBuffer.push(line);
  }
  flushPlain();
  return output.join("\n");
}

function transformOutsideInlineCode(text: string, transformSegment: (segment: string) => string): string {
  if (!text.includes("`")) return transformSegment(text);
  let cursor = 0;
  let result = "";
  while (cursor < text.length) {
    const tickStart = text.indexOf("`", cursor);
    if (tickStart === -1) {
      result += transformSegment(text.slice(cursor));
      break;
    }
    let tickEnd = tickStart;
    while (tickEnd < text.length && text[tickEnd] === "`") tickEnd += 1;
    const ticks = text.slice(tickStart, tickEnd);
    const closing = text.indexOf(ticks, tickEnd);
    if (closing === -1) {
      result += transformSegment(text.slice(cursor));
      break;
    }
    result += transformSegment(text.slice(cursor, tickStart));
    result += text.slice(tickStart, closing + ticks.length);
    cursor = closing + ticks.length;
  }
  return result;
}

const MARKDOWN_UPLOAD_DEST_PATTERN = /\]\((<?)(\/uploads\/[^\s)<>?#\\]+)(>?)(\s+(?:"[^"]*"|'[^']*'))?\)/g;
const HTML_UPLOAD_SRC_PATTERN = /(\bsrc\s*=\s*)(["'])(\/uploads\/[^"'<>?#\\\s]+)\2/gi;

/**
 * Rewrites relative GitLab upload URLs (`/uploads/...`) in Markdown destinations and HTML `src`
 * attributes to ORF's authenticated issue upload proxy without touching external URLs or `orf-attachment:` tokens.
 */
export function rewriteGitLabRelativeUploads(markdown: string, feedbackId: string): string {
  if (!markdown || !feedbackId || !markdown.includes("/uploads/")) return markdown;
  return transformOutsideMarkdownCode(markdown, (segment) => {
    if (!segment.includes("/uploads/")) return segment;
    const withMarkdownLinks = segment.replace(
      MARKDOWN_UPLOAD_DEST_PATTERN,
      (full, openAngle: string, uploadPath: string, closeAngle: string, titleSuffix = "") => {
        if (!isSafeRelativeGitLabUploadPath(uploadPath)) return full;
        return `](${openAngle}${gitLabUploadProxyUrl(feedbackId, uploadPath)}${closeAngle}${titleSuffix})`;
      },
    );
    return withMarkdownLinks.replace(
      HTML_UPLOAD_SRC_PATTERN,
      (full, prefix: string, quote: string, uploadPath: string) => {
        if (!isSafeRelativeGitLabUploadPath(uploadPath)) return full;
        return `${prefix}${quote}${gitLabUploadProxyUrl(feedbackId, uploadPath)}${quote}`;
      },
    );
  });
}

const MARKDOWN_UPLOAD_NODE_PATTERN = /(!?)\[([^\]]*)\]\(<?(\/uploads\/[^\s)<>?#\\]+)>?(?:\s+(?:"[^"]*"|'[^']*'))?\)/g;
const HTML_IMG_UPLOAD_PATTERN = /<img\b[^>]*\bsrc\s*=\s*(["'])(\/uploads\/[^"'<>?#\\\s]+)\1[^>]*\/?>/gi;

function fileNameFromUploadPath(uploadPath: string): string {
  const raw = uploadPath.split("/").filter(Boolean).pop() ?? "attachment";
  try {
    return decodeURIComponent(raw) || raw;
  } catch {
    return raw;
  }
}

function uploadPreviewKind(fileName: string, isImageSyntax: boolean): FeedbackReportAttachmentPreviewKind {
  const ext = /\.([A-Za-z0-9]{1,16})$/.exec(fileName)?.[1]?.toLowerCase() ?? "";
  if (ext === "svg") return "download";
  if (VIDEO_UPLOAD_EXTENSIONS.has(ext)) return "video";
  if (IMAGE_UPLOAD_EXTENSIONS.has(ext)) return "image";
  if (isImageSyntax && !ext) return "image";
  return "download";
}

function sanitizeAttachmentAlt(label: string, fallback: string): string {
  const cleaned = label.replace(/[\]\r\n\u2028\u2029]/g, " ").trim();
  return cleaned || fallback;
}

function extractHtmlAltAttribute(tag: string): string {
  const match = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
  return match?.[1] ?? match?.[2] ?? "";
}

/**
 * Resolves relative GitLab `/uploads/...` images and file links into synthetic `FeedbackWebAttachment`
 * entries backed by `/api/issues/:feedbackId/gitlab-uploads`, so `CommentBodyText` renders screenshots
 * inline with lightbox preview and files as direct downloads (never mutating raw editable drafts).
 */
export function resolveGitLabUploadMarkdown(
  markdown: string,
  feedbackId: string,
  existingAttachments: readonly FeedbackWebAttachment[] = [],
): { body: string; attachments: FeedbackWebAttachment[] } {
  if (!markdown || !feedbackId || !markdown.includes("/uploads/")) {
    return { body: markdown, attachments: existingAttachments as FeedbackWebAttachment[] };
  }

  const usedIds = new Set(existingAttachments.map((item) => item.id));
  const syntheticByKey = new Map<string, FeedbackWebAttachment>();
  const syntheticList: FeedbackWebAttachment[] = [];
  let nextIndex = 0;

  const ensureSyntheticAttachment = (uploadPath: string, isImageSyntax: boolean): FeedbackWebAttachment => {
    const fileName = fileNameFromUploadPath(uploadPath);
    const previewKind = uploadPreviewKind(fileName, isImageSyntax);
    const dedupeKey = `${previewKind}:${uploadPath}`;
    const existing = syntheticByKey.get(dedupeKey);
    if (existing) return existing;

    let id = `gitlab_upload_${nextIndex++}`;
    while (usedIds.has(id)) id = `gitlab_upload_${nextIndex++}`;
    usedIds.add(id);

    const url = gitLabUploadProxyUrl(feedbackId, uploadPath);
    const record: FeedbackWebAttachment = {
      contentUrl: url,
      downloadUrl: url,
      fileName,
      fileSize: 0,
      id,
      mimeType: previewKind === "image" ? "image/*" : previewKind === "video" ? "video/*" : "GitLab 附件",
      previewKind,
    };
    syntheticByKey.set(dedupeKey, record);
    syntheticList.push(record);
    return record;
  };

  const rewritten = transformOutsideMarkdownCode(markdown, (segment) => {
    if (!segment.includes("/uploads/")) return segment;
    let next = segment.replace(
      HTML_IMG_UPLOAD_PATTERN,
      (full, _quote: string, uploadPath: string) => {
        if (!isSafeRelativeGitLabUploadPath(uploadPath)) return full;
        const attachment = ensureSyntheticAttachment(uploadPath, true);
        const alt = sanitizeAttachmentAlt(extractHtmlAltAttribute(full), attachment.fileName);
        return `![${alt}](orf-attachment:${attachment.id})`;
      },
    );
    next = next.replace(
      MARKDOWN_UPLOAD_NODE_PATTERN,
      (full, bang: string, label: string, uploadPath: string) => {
        if (!isSafeRelativeGitLabUploadPath(uploadPath)) return full;
        const attachment = ensureSyntheticAttachment(uploadPath, bang === "!");
        const alt = sanitizeAttachmentAlt(label, attachment.fileName);
        return `![${alt}](orf-attachment:${attachment.id})`;
      },
    );
    return rewriteGitLabRelativeUploads(next, feedbackId);
  });

  if (syntheticList.length === 0) {
    return { body: rewritten, attachments: existingAttachments as FeedbackWebAttachment[] };
  }
  return {
    body: rewritten,
    attachments: [...existingAttachments, ...syntheticList],
  };
}
