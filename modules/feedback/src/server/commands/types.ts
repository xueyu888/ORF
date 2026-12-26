import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  FeedbackActorSnapshot,
  FeedbackCommandResult,
  FeedbackImpact,
  FeedbackPriority,
  FeedbackRelationType,
  FeedbackResolution,
  FeedbackStage,
  FeedbackTransitionInput,
} from "../../contracts";
import type { FeedbackNotificationDispatchDraft } from "../outbox/protocol";

export type FeedbackWriteClient = Pick<NodePgDatabase<any>, "delete" | "insert" | "select" | "update">;
export type FeedbackWriteDatabase = Pick<NodePgDatabase<any>, "transaction">;

export type FeedbackTargetTitleSync = (
  database: FeedbackWriteClient,
  input: {
    readonly feedbackId: string;
    readonly teamId: string;
    readonly title: string;
    readonly updatedAt: string;
  },
) => Promise<void>;

export type FeedbackWriteActor = Readonly<FeedbackActorSnapshot>;

export type FeedbackCreateDraft = {
  readonly id: string;
  readonly createdAt: string;
};

export type FeedbackCreateReportAttachmentInput = {
  readonly id: string;
  readonly objectKey: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly fileSize: number;
  readonly width?: number | null;
  readonly height?: number | null;
  readonly sourceCommentAttachmentId?: string | null;
};

export type CreateFeedbackIssueWriteInput = {
  readonly assigneeUserId?: string | null;
  readonly causeCategories: readonly string[];
  readonly description: string;
  readonly draft: FeedbackCreateDraft;
  readonly impact: FeedbackImpact;
  readonly notificationDispatch?: FeedbackNotificationDispatchDraft | null;
  readonly priority?: FeedbackPriority | null;
  readonly projectId?: string | null;
  readonly reportAttachments?: readonly FeedbackCreateReportAttachmentInput[];
  readonly title: string;
};

export type CreateFeedbackIssueWriteResult =
  | { status: "ok"; feedbackId: string }
  | { status: "notFound" }
  | { status: "forbidden" }
  | { status: "invalidAssignee" }
  | { status: "invalid" };

export type FeedbackCommandFailure = Exclude<FeedbackCommandResult, { status: "ok" }>;

export type UpdateFeedbackMetadataWriteInput = {
  readonly causeCategories?: readonly string[];
  readonly expectedVersion: number;
  readonly feedbackId: string;
  readonly impact?: FeedbackImpact;
  readonly priority?: FeedbackPriority | null;
  readonly projectId?: string | null;
  readonly title?: string;
};

export type UpdateFeedbackReportWriteInput = {
  readonly description: string;
  readonly expectedVersion: number;
  readonly feedbackId: string;
};

export type UpdateFeedbackAssigneeWriteInput = {
  readonly assigneeUserId?: string | null;
  readonly expectedVersion: number;
  readonly feedbackId: string;
  readonly notificationDispatch?: FeedbackNotificationDispatchDraft | null;
};

export type UpdateFeedbackAssigneeWriteResult =
  | FeedbackCommandFailure
  | { status: "ok"; changed: false }
  | { status: "ok"; changed: true };

export type CommitFeedbackFollowUpWriteInput = {
  readonly assigneeUserId?: string | null;
  readonly comment?: {
    readonly messageId: string;
    readonly threadId: string;
  };
  readonly expectedVersion: number;
  readonly feedbackId: string;
  readonly notificationDispatch?: (context: {
    readonly assigneeUserId: string | null;
    readonly verificationUserIds?: readonly string[];
    readonly commentMessageId?: string;
    readonly commentThreadId?: string;
    readonly resolution: FeedbackResolution | null;
    readonly stage: FeedbackStage;
  }) => FeedbackNotificationDispatchDraft | null;
  readonly transition?: FeedbackTransitionInput;
};

export type AddFeedbackRelationWriteInput = {
  readonly expectedVersion: number;
  readonly feedbackId: string;
  readonly targetFeedbackId: string;
  readonly type: FeedbackRelationType;
};

export type RemoveFeedbackRelationWriteInput = {
  readonly expectedVersion: number;
  readonly feedbackId: string;
  readonly relationId: string;
};

export type FeedbackWriteHost = {
  readonly syncFeedbackTargetTitle?: FeedbackTargetTitleSync;
};
