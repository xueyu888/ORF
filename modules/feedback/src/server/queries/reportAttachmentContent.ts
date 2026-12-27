import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  canPreviewFeedbackReportAttachment,
  feedbackReportAttachmentNativeVideoContentType,
  feedbackReportAttachmentPreviewKind,
  type FeedbackReportAttachmentPreviewKind,
} from "../../contracts";
import { feedbackReportAttachments } from "../../infrastructure/database/schema";

export type FeedbackReportAttachmentContentDatabase = Pick<NodePgDatabase<any>, "select">;

type FeedbackReportAttachmentContentDisposition = "attachment" | "inline";

type FeedbackReportAttachmentContentFacts = {
  readonly canPreview: boolean;
  readonly contentDisposition: FeedbackReportAttachmentContentDisposition;
  readonly fileName: string;
  readonly fileSize: number;
  readonly mimeType: string;
  readonly objectKey: string;
  readonly previewKind: FeedbackReportAttachmentPreviewKind;
};

type FeedbackReportAttachmentContentFactsOutcome =
  | { status: "ok"; facts: FeedbackReportAttachmentContentFacts }
  | { status: "notFound" }
  | { status: "forbidden" };

export async function getFeedbackReportAttachmentContentFacts(
  database: FeedbackReportAttachmentContentDatabase,
  input: {
    readonly actorStatus: "active" | "inactive";
    readonly attachmentId: string;
    readonly disposition?: FeedbackReportAttachmentContentDisposition;
    readonly teamId: string;
  },
): Promise<FeedbackReportAttachmentContentFactsOutcome> {
  const teamId = input.teamId.trim();
  if (!teamId) return { status: "notFound" };

  const [attachment] = await database
    .select()
    .from(feedbackReportAttachments)
    .where(eq(feedbackReportAttachments.id, input.attachmentId))
    .limit(1);
  if (!attachment || attachment.teamId !== teamId) {
    return { status: "notFound" };
  }
  if (input.actorStatus !== "active") {
    return { status: "forbidden" };
  }

  const canPreview = canPreviewFeedbackReportAttachment(attachment);
  return {
    status: "ok",
    facts: {
      canPreview,
      contentDisposition: input.disposition === "attachment" ? "attachment" : canPreview ? "inline" : "attachment",
      fileName: attachment.fileName,
      fileSize: attachment.fileSize,
      mimeType: attachment.mimeType,
      objectKey: attachment.objectKey,
      previewKind: feedbackReportAttachmentPreviewKind(attachment),
    },
  };
}

export function feedbackReportAttachmentResponseContentType(
  facts: FeedbackReportAttachmentContentFacts,
  input: { readonly storedContentType?: string | null } = {},
) {
  if (facts.contentDisposition === "inline") {
    return facts.previewKind === "markdown" || facts.previewKind === "text"
      ? "text/plain; charset=utf-8"
      : facts.previewKind === "video"
        ? feedbackReportAttachmentNativeVideoContentType(facts) ?? facts.mimeType
        : facts.mimeType;
  }

  return facts.canPreview
    ? (input.storedContentType ?? facts.mimeType)
    : "application/octet-stream";
}
