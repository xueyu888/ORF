import type { Readable } from "node:stream";
import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  FeedbackActorSnapshot,
  FeedbackCommandResult,
  FeedbackChatSourceRef,
  FeedbackIssueListCommentSummary,
  FeedbackIssueListFilters,
  FeedbackIssueListPagination,
  FeedbackReferenceSummary,
  FeedbackReferenceScope,
  FeedbackWebCommentThread,
  FeedbackWebProject,
  FeedbackWebUser,
} from "../contracts";
import type { FeedbackWriteClient, FeedbackWriteDatabase } from "./commands/types";
import type { FeedbackActivityDatabase } from "./commands/activity";
import type { FeedbackReferenceDatabase } from "./queries/references";
import type { FeedbackReadModelDatabase } from "./queries/types";
import type { FeedbackSubscriptionDatabase } from "./outbox/subscriptions";
import type { FeedbackReportAttachmentContentDatabase } from "./queries/reportAttachmentContent";
import type { FeedbackNotificationDispatchDatabase } from "./outbox/dispatchStore";
import type { FeedbackDailyDigestRuntime } from "./outbox/dailyDigestScheduler";

export type FeedbackApplicationDatabase =
  & NodePgDatabase<any>
  & FeedbackWriteDatabase
  & FeedbackReferenceDatabase
  & FeedbackReadModelDatabase
  & FeedbackActivityDatabase
  & FeedbackSubscriptionDatabase
  & FeedbackReportAttachmentContentDatabase
  & FeedbackNotificationDispatchDatabase
  & FeedbackDailyDigestRuntime["database"];

export type FeedbackScope = FeedbackReferenceScope;

export type FeedbackAuthenticatedUser = Readonly<Pick<FeedbackWebUser, "id" | "name" | "role" | "status">> & {
  readonly authLinked: boolean;
};

export type FeedbackRequestContext = {
  readonly scope: FeedbackScope;
  readonly user: FeedbackAuthenticatedUser;
};

type FeedbackActorPort = {
  requireUserScopeContext(request: unknown, reply: unknown): Promise<FeedbackRequestContext | null>;
};

export type FeedbackUserDirectoryPort = {
  listActiveMembers(
    scope: FeedbackScope,
    database: FeedbackWriteClient,
    userIds?: readonly string[],
  ): Promise<readonly (FeedbackActorSnapshot & { readonly name?: string })[]>;
  getActiveAdminUserIds(scope: FeedbackScope): Promise<readonly string[]>;
  getActiveMemberById(scope: FeedbackScope, userId: string): Promise<{ readonly id: string; readonly name: string } | null>;
  getActiveMemberUserIdsByIds(scope: FeedbackScope, userIds: readonly string[]): Promise<readonly string[]>;
  listScopedUsers(scope: FeedbackScope): Promise<readonly FeedbackWebUser[]>;
};

export type FeedbackProjectDirectoryPort = {
  hasActiveMilestone(scope: FeedbackScope, projectId: string, milestoneId: string, database: FeedbackWriteClient): Promise<boolean>;
  getById(scope: FeedbackScope, projectId: string, database?: FeedbackWriteClient): Promise<{ readonly id: string; readonly name: string } | null>;
  list(scope: FeedbackScope): Promise<readonly FeedbackWebProject[]>;
};

type FeedbackDiscussionPort = {
  commitFollowUp(input: {
    readonly actor: {
      readonly id: string;
      readonly name: string;
      readonly role: "admin" | "member";
      readonly scope: FeedbackScope;
    };
    readonly body?: string;
    readonly feedbackId: string;
    readonly parentMessageId?: string;
    readonly replyToMessageId?: string;
    readonly title: string;
  }, commit: (input: {
    readonly comment: {
      readonly attachments: readonly {
        readonly fileName: string;
        readonly id: string;
        readonly mimeType: string;
        readonly previewKind?: string | null;
      }[];
      readonly body: string;
      readonly commentMessageId: string;
      readonly commentThreadId: string;
      readonly createdAt: string;
      readonly mentionedUserIds: readonly string[];
      readonly replyRecipientUserId?: string | null;
      readonly replyToMessageId?: string | null;
    } | null;
    readonly unitOfWork: OrfUnitOfWorkToken;
  }) => Promise<FeedbackCommandResult>): Promise<FeedbackCommandResult>;
  getCommentSummaries(scope: FeedbackScope, feedbackIds: readonly string[]): Promise<readonly FeedbackIssueListCommentSummary[]>;
  getThreads(scope: FeedbackScope, feedbackIds: readonly string[]): Promise<readonly FeedbackWebCommentThread[]>;
  syncTargetTitle(input: {
    readonly feedbackId: string;
    readonly scope: FeedbackScope;
    readonly title: string;
    readonly updatedAt: string;
  }, database: unknown): Promise<void>;
};

type FeedbackUnitOfWorkPort = {
  use<T>(token: OrfUnitOfWorkToken, operation: (client: FeedbackWriteClient) => Promise<T>): Promise<T>;
};

export type FeedbackReportAttachmentUpload = {
  readonly body: Readable;
  readonly clientId: string;
  readonly fileName: string;
  readonly mimeType: string;
};

export type FeedbackPreparedReportAttachment = {
  readonly fileName: string;
  readonly fileSize: number;
  readonly height?: number | null;
  readonly id: string;
  readonly markdown: string;
  readonly mimeType: string;
  readonly objectKey: string;
  readonly width?: number | null;
};

type FeedbackPreparedReport = {
  readonly attachments: readonly FeedbackPreparedReportAttachment[];
  readonly description: string;
};

type FeedbackReportAttachmentPort = {
  deletePrepared(attachments: readonly FeedbackPreparedReportAttachment[]): Promise<void>;
  prepareReport(input: {
    readonly actorUserId: string;
    readonly attachments: readonly FeedbackReportAttachmentUpload[];
    readonly createdAt: string;
    readonly description: string;
    readonly feedbackId: string;
    readonly uploadMaxBytes: number;
    readonly scope: FeedbackScope;
  }): Promise<
    | { readonly status: "ok"; readonly report: FeedbackPreparedReport }
    | { readonly status: "invalid" }
    | { readonly status: "tooLarge" }
  >;
};

export type FeedbackResolvedByteRange = {
  readonly end: number;
  readonly start: number;
  readonly totalLength: number;
};

export type FeedbackRangedContentResponse = {
  readonly body: Readable;
  readonly cacheControl: string;
  readonly contentDisposition?: string;
  readonly contentLength?: number;
  readonly contentType: string;
  readonly range?: FeedbackResolvedByteRange;
  readonly totalContentLength?: number;
  readonly xContentTypeOptions?: "nosniff";
};

type FeedbackRangedObjectOutcome =
  | {
      readonly status: "ok";
      readonly body: Readable;
      readonly contentLength: number;
      readonly contentType?: string | null;
      readonly range?: FeedbackResolvedByteRange;
    }
  | { readonly status: "notFound" }
  | { readonly status: "rangeNotSatisfiable"; readonly totalContentLength: number };

type FeedbackObjectStoragePort = {
  getRangedObject(
    objectKey: string,
    options: { readonly rangeHeader?: string | readonly string[]; readonly totalContentLength: number },
  ): Promise<FeedbackRangedObjectOutcome>;
  sendByteRangeNotSatisfiable(reply: unknown, totalContentLength: number): unknown;
  sendRangedContent(reply: unknown, response: FeedbackRangedContentResponse): unknown;
};

type FeedbackRealtimePort = {
  publishFeedbackChanged(input: {
    readonly actorUserId?: string | null;
    readonly feedbackId?: string | null;
    readonly scope: FeedbackScope;
    /** Project issue statistics or GitLab sync health changed. */
    readonly affectsProjects?: boolean;
    /** When set (e.g. private view/read receipts), publish only to this user rather than the entire team. */
    readonly targetUserId?: string | null;
  }): void | Promise<void>;
};

type FeedbackApplicationLogPort = {
  warn(data: Record<string, unknown>, message: string): void;
};

type FeedbackNotificationContentPort = {
  buildCommentContent(input: {
    readonly attachments: readonly {
      readonly fileName: string;
      readonly id: string;
      readonly mimeType: string;
      readonly previewKind?: string | null;
    }[];
    readonly commentBody: string;
    readonly summary: string;
  }): { readonly body: string; readonly metadata: Record<string, string> };
};

export type FeedbackReadModelScope = {
  readonly filters?: FeedbackIssueListFilters;
  readonly pagination?: FeedbackIssueListPagination | null;
  readonly scope: FeedbackScope;
  readonly viewerUserId?: string | null;
};

type FeedbackInboxReceipt = {
  eventId: string;
  targetId: string;
  kind: string;
  actorUserId: string | null;
  activityId: string | null;
  commentId: string | null;
  reasons: string[];
  deliveryClass: "mandatory" | "direct" | "ordinary";
  attentionLevel: "action_required" | "normal";
  deliveredAt: Date;
  readAt: Date | null;
};

export type FeedbackServerApplicationPorts = {
  readonly onGitLabOutboundQueued?: (teamId: string) => void;
  readonly getGitLabRepoBinding?: (
    teamId: string,
    instanceKey: string,
    gitlabProjectId: string,
    tx?: unknown,
  ) => Promise<{ readonly projectId: string; readonly createdAt: string } | null>;
  readonly getGitLabRepoBindings?: (
    teamId: string,
    repos: ReadonlyArray<{ readonly instanceKey: string; readonly gitlabProjectId: string }>,
  ) => Promise<ReadonlyMap<string, { readonly projectId: string; readonly createdAt: string }>>;
  readonly receipts: {
    list(
      teamId: string,
      userId: string,
      targetId?: string,
      options?: { readonly unreadOnly?: boolean; readonly limit?: number },
    ): Promise<FeedbackInboxReceipt[]>;
    markRead(input: { teamId: string; userId: string; eventIds: string[]; readAt: string },
      advance: (unitOfWork: OrfUnitOfWorkToken) => Promise<void>): Promise<number>;
  };
  readonly actor: FeedbackActorPort;
  readonly chat: {
    readSource(scope: FeedbackScope, userId: string, source: FeedbackChatSourceRef): Promise<boolean>;
    postBack(scope: FeedbackScope, userId: string, source: FeedbackChatSourceRef, issueKey: string): Promise<void>;
  };
  readonly database: FeedbackApplicationDatabase;
  readonly discussion: FeedbackDiscussionPort;
  readonly limits: {
    readReportAttachmentMaxBytes(): Promise<number>;
    readonly uploadMaxBytes: number;
  };
  readonly log: FeedbackApplicationLogPort;
  readonly notificationContent: FeedbackNotificationContentPort;
  readonly objectStorage: FeedbackObjectStoragePort;
  readonly projectDirectory: FeedbackProjectDirectoryPort;
  readonly realtime: FeedbackRealtimePort;
  readonly reportAttachments: FeedbackReportAttachmentPort;
  readonly unitOfWork: FeedbackUnitOfWorkPort;
  readonly userDirectory: FeedbackUserDirectoryPort;
};

export type FeedbackReferencePort = {
  getReferences(scope: FeedbackScope, feedbackIds: readonly string[]): Promise<readonly FeedbackReferenceSummary[]>;
  listReferences(scope: FeedbackScope, limit?: number): Promise<readonly FeedbackReferenceSummary[]>;
  searchReferences(scope: FeedbackScope, query: string, limit?: number): Promise<readonly FeedbackReferenceSummary[]>;
};
