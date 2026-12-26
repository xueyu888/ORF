import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  FeedbackActivityType,
  FeedbackActorSnapshot,
  FeedbackCapabilities,
  FeedbackImpact,
  FeedbackIssueListCounts,
  FeedbackIssueListOption,
  FeedbackIssueListPageInfo,
  FeedbackPriority,
  FeedbackRelationType,
  FeedbackResolution,
  FeedbackStage,
  FeedbackWebIssue,
  FeedbackWebProject,
  FeedbackWebUser,
  feedbackReportAttachmentDto,
} from "../../contracts";
import type {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackRelations,
  feedbackReportAttachments,
} from "../../infrastructure/database/schema";

export type FeedbackReadModelDatabase = Pick<NodePgDatabase<any>, "select">;

export type FeedbackReadModelViewer = FeedbackActorSnapshot & {
  readonly members: readonly FeedbackActorSnapshot[];
};

export type FeedbackQueryDirectory = {
  readonly users: readonly FeedbackWebUser[];
  readonly projects: readonly FeedbackWebProject[];
};

export type FeedbackListViewer = {
  readonly id: string;
  readonly verificationIds: readonly string[];
};

export type FeedbackReportAttachmentObjectRef = {
  readonly feedbackId: string;
  readonly fileName: string;
  readonly fileSize: number;
  readonly id: string;
  readonly mimeType: string;
  readonly objectKey: string;
  readonly sortOrder: number;
};

export type FeedbackReadModelActivityItem = {
  readonly id: string;
  readonly actorUserId?: string | null;
  readonly activityType: FeedbackActivityType;
  readonly payload: Record<string, unknown>;
  readonly sequence: number;
  readonly at: string;
};

export type FeedbackReadModelRelation = {
  readonly id: string;
  readonly type: FeedbackRelationType;
  readonly sourceFeedbackId: string;
  readonly targetFeedbackId: string;
  readonly createdBy?: string | null;
  readonly createdAt: string;
};

export type FeedbackReadModelReportAttachment = ReturnType<typeof feedbackReportAttachmentDto>;

export type FeedbackReadModelIssue = Pick<FeedbackWebIssue,
  "milestoneId" | "sortOrder" | "externalLinks" | "gitlabSync" | "gitlabNotes" | "parentId" | "parentKey" | "subIssueStats" | "parent" | "subIssues"
> & {
  readonly id: string;
  readonly issueNumber: number;
  readonly issueKey: string;
  readonly dueDate: string | null;
  readonly teamAdopted: boolean;
  readonly selfCloseEligible: boolean;
  readonly sourceRef?: FeedbackWebIssue["sourceRef"];
  readonly capabilities: FeedbackCapabilities;
  readonly projectId?: string | null;
  readonly title: string;
  readonly description: string;
  readonly reportAttachments: FeedbackReadModelReportAttachment[];
  readonly causeCategories: string[];
  readonly impact: FeedbackImpact | null;
  readonly priority: FeedbackPriority | null;
  readonly stage: FeedbackStage;
  readonly resolution: FeedbackResolution | null;
  readonly assigneeUserId?: string | null;
  readonly createdBy: string;
  readonly updatedBy?: string | null;
  readonly version: number;
  readonly closedAt?: string | null;
  readonly closedByUserId?: string | null;
  readonly lastActivityByUserId?: string | null;
  readonly lastActivitySequence: number;
  readonly lastSeenSequence: number;
  readonly requiresAction: boolean;
  readonly unread: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly activity: FeedbackReadModelActivityItem[];
  readonly relations: FeedbackReadModelRelation[];
};

export type FeedbackReadModelListOptionFacts = {
  readonly assigneeUserIds: readonly string[];
  readonly authorUserIds: readonly string[];
  readonly labelOptions: readonly FeedbackIssueListOption[];
};

export type FeedbackReadModelListFacts = {
  readonly counts: FeedbackIssueListCounts;
  readonly matchedCount: number;
  readonly optionFacts: FeedbackReadModelListOptionFacts;
  readonly pageInfo: FeedbackIssueListPageInfo;
  readonly totalCount: number;
};

export type FeedbackReadModelListPage = {
  readonly facts: FeedbackReadModelListFacts;
  readonly issues: readonly FeedbackReadModelIssue[];
};

export type FeedbackRow = typeof feedback.$inferSelect & { verificationSubmittedBy: string | null };
export type FeedbackDashboardSummaryRow = Pick<
  FeedbackRow,
  "assigneeUserId" | "description" | "id" | "impact" | "resolution" | "stage" | "title" | "updatedAt"
>;
export type FeedbackCauseRow = typeof feedbackCauseCategories.$inferSelect;
export type FeedbackListOptionRow = Pick<FeedbackRow, "assigneeUserId" | "createdBy" | "id">;
export type FeedbackActivityRow = typeof feedbackActivityEvents.$inferSelect;
export type FeedbackActivitySummaryRow = Pick<FeedbackActivityRow, "payload" | "actorUserId" | "feedbackId" | "sequence">;
export type FeedbackRelationRow = typeof feedbackRelations.$inferSelect;
export type FeedbackReportAttachmentRow = typeof feedbackReportAttachments.$inferSelect;
export type FeedbackUserViewRow = {
  feedbackId: string;
  lastSeenSequence: number;
};
