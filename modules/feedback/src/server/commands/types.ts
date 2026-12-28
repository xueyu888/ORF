import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  FeedbackActorSnapshot,
  FeedbackEditResult,
  FeedbackLabelChange,
  FeedbackCreateInput,
  FeedbackUpdateMetadataInput,
  FeedbackRelationType,
  FeedbackResolution,
  FeedbackStage,
  FeedbackTransitionInput,
} from "../../contracts";
import type { FeedbackNotificationDispatchDraft } from "../outbox/protocol";

// Internal only. Wake the worker once the enclosing transaction has committed.
export type FeedbackEditWriteResult = FeedbackEditResult & { gitLabQueued?: true };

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
  readonly replayScope: "author" | "team";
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

export type CreateFeedbackIssueWriteInput = Omit<FeedbackCreateInput, "postBackToChannel"> & {
  readonly draft: FeedbackCreateDraft;
  readonly notificationDispatch?: (projectId: string | null) => FeedbackNotificationDispatchDraft | null;
  readonly reportAttachments?: readonly FeedbackCreateReportAttachmentInput[];
};

export type CreateFeedbackIssueWriteResult =
  | { status: "ok"; feedbackId: string; issueNumber: number; replayed?: true }
  | { status: "notFound" }
  | { status: "forbidden" }
  | { status: "invalidAssignee" }
  | { status: "invalid"; message?: string };

export type FeedbackMetadataEdit = FeedbackUpdateMetadataInput & { readonly labelChange?: FeedbackLabelChange };

export type UpdateFeedbackMetadataWriteInput = FeedbackMetadataEdit & {
  readonly feedbackId: string;
};

export type UpdateFeedbackReportWriteInput = {
  readonly reportAttachments?: readonly FeedbackCreateReportAttachmentInput[];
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
    readonly lifecycleChanged: boolean;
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
