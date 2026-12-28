import type {
  FeedbackActivityType,
  FeedbackCapabilities,
  FeedbackChatSourceRef,
  FeedbackImpact,
  FeedbackItemKind,
  FeedbackPriority,
  FeedbackRelationType,
  FeedbackResolution,
  FeedbackStage,
  FeedbackSubscriptionMode,
} from "./index";
import { emptyFeedbackIssueListProjection, type FeedbackIssueListProjection } from "./issueList";
import type { FeedbackReportAttachmentPreviewKind } from "./reportAttachments";

export type FeedbackWebUserRole = "admin" | "member";
export type FeedbackWebUserStatus = "active" | "disabled" | "pending" | "rejected";

export type FeedbackWebUser = {
  authLinked?: boolean;
  avatarUrl?: string | null;
  email?: string;
  id: string;
  name: string;
  role: FeedbackWebUserRole;
  status: FeedbackWebUserStatus;
};

export type FeedbackWebUserSummary = {
  avatarUrl?: string | null;
  id: string;
  name: string;
};

export type FeedbackMilestone = {
  id: string;
  projectId: string;
  name: string;
  archivedAt: string | null;
};

export type FeedbackWebProject = {
  milestones?: FeedbackMilestone[];
  createdAt: string;
  id: string;
  name: string;
  updatedAt: string;
};

/** Project and milestone delivery progress includes tasks only. */
export type FeedbackProjectStats = {
  resolved: number;
  inProgress: number;
  pendingVerification: number;
  todo: number;
  triage: number;
  blocked: number;
  cannotResolve: number;
  unspecified: number;
  adoptedTotal: number;
  resolutionRate: number | null;
};

export type FeedbackReferenceSummary = {
  priority?: FeedbackPriority | null;
  assigneeUserId?: string | null;
  projectId?: string | null;
  stage?: FeedbackStage;
  resolution?: FeedbackResolution | null;
  issueNumber: number;
  issueKey: string;
  id: string;
  title: string;
};

export type FeedbackWebAttachment = {
  contentUrl: string;
  downloadUrl: string;
  fileName: string;
  fileSize: number;
  id: string;
  mimeType: string;
  previewKind: FeedbackReportAttachmentPreviewKind;
  previewStatus?: "failed" | "ready" | "unavailable";
  previewUrl?: string;
};

export type FeedbackWebActivityItem = {
  actorUserId?: string | null;
  activityType: FeedbackActivityType;
  at: string;
  id: string;
  payload: Record<string, unknown>;
  sequence: number;
};

export type FeedbackWebRelation = {
  createdAt: string;
  createdBy?: string | null;
  id: string;
  sourceFeedbackId: string;
  targetFeedbackId: string;
  type: FeedbackRelationType;
};

export type SubIssueStats = { total: number; resolved: number; open: number };
export type FeedbackParentSummary = Pick<FeedbackWebIssue, "id" | "title" | "issueKey" | "stage" | "resolution">;
export type FeedbackSubIssue = FeedbackParentSummary & {
  version: number;
  priority?: FeedbackPriority | null;
  assigneeUserId?: string | null;
};

export type FeedbackExternalPipelineStatus = "pending" | "running" | "success" | "failed" | "canceled";

export type FeedbackExternalLink = {
  id: string;
  linkKind: "merge_request" | "commit";
  displayRef: string;
  state: "opened" | "merged" | "closed" | "committed";
  isDraft: boolean;
  updatedAt: string;
  title: string;
  branchName: string;
  targetBranch?: string;
  pipelineStatus?: FeedbackExternalPipelineStatus | null;
  approvalCount?: number | null;
  approvalsRequired?: number | null;
  mergeStatus?: string | null;
  hasClosingKeyword?: boolean;
  authorName: string;
  repoPath: string;
  url: string;
};

export type FeedbackExternalEvent = Pick<FeedbackExternalLink,
  "linkKind" | "displayRef" | "state" | "isDraft" | "title" | "branchName" | "authorName" | "url"
  | "targetBranch" | "pipelineStatus" | "approvalCount" | "approvalsRequired" | "mergeStatus" | "hasClosingKeyword"
> & {
  externalKey: string;
  externalUpdatedAt: string | null;
  issueKeys: string[];
  /** Explicit closing keys (e.g. `Closes ORF-123`) parsed from MR title/description. */
  closingIssueKeys?: string[];
  /** GitLab native `#iid` references (e.g. `#42` or branch `42-slug`) for synced GitLab issues in the same repo. */
  gitlabIssueIids?: number[];
  /** GitLab native closing `#iid` references (e.g. `Closes #42`). */
  closingGitlabIssueIids?: number[];
  /** True when the MR target branch matches the repository's default branch. */
  targetsDefaultBranch?: boolean;
};

export type FeedbackIssueSidebarCounts = {
  triage: number;
  verification: number;
};

export type FeedbackGitLabSyncField = "title" | "description" | "state" | "assignee";

export type FeedbackGitLabSyncConflict = {
  base: string | number | null;
  local: string | number | null;
  remote: string | number | null;
  /** For `assignee` conflicts: GitLab user ID of the remote primary assignee so resolving keeps `primaryGitlabAssigneeId` consistent (R18-P1-02). */
  remotePrimaryGitLabAssigneeId?: number | null;
  detectedAt: string;
};

export type FeedbackGitLabSyncSummary = {
  instanceKey: string;
  gitlabProjectId: string;
  gitlabProjectPath: string;
  issueIid: number;
  webUrl: string;
  externalAuthorName: string;
  externalState: "opened" | "closed";
  externalMilestoneTitle: string;
  externalUpdatedAt: string | null;
  syncStatus: "synced" | "pending" | "failed" | "conflict";
  dirtyFields: FeedbackGitLabSyncField[];
  pendingRefreshFields: FeedbackGitLabSyncField[];
  pausedFields: FeedbackGitLabSyncField[];
  conflicts: Partial<Record<FeedbackGitLabSyncField, FeedbackGitLabSyncConflict>>;
  lastError: string | null;
  repoBound?: boolean;
  updatedAt: string;
};

export type FeedbackGitLabNoteRecord = {
  id: string;
  feedbackId: string;
  gitlabNoteId: number | null;
  authorUserId: string | null;
  gitlabAuthorId: number | null;
  authorName: string;
  body: string;
  source: "gitlab" | "orf";
  deliveryState: "pending" | "synced" | "failed" | "uncertain";
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

export type FeedbackWebIssue = {
  milestoneId?: string | null;
  sortOrder?: string | null;
  externalLinks?: FeedbackExternalLink[];
  gitlabSync?: FeedbackGitLabSyncSummary | null;
  gitlabNotes?: FeedbackGitLabNoteRecord[];
  parentId?: string | null;
  parentKey?: string | null;
  subIssueStats?: SubIssueStats;
  parent?: FeedbackParentSummary | null;
  subIssues?: FeedbackSubIssue[];
  issueNumber: number;
  issueKey: string;
  itemKind: FeedbackItemKind;
  startDate: string | null;
  dueDate: string | null;
  teamAdopted: boolean;
  selfCloseEligible: boolean;
  sourceRef?: (FeedbackChatSourceRef & { accessible: true }) | { accessible: false } | null;
  activity: FeedbackWebActivityItem[];
  assigneeUserId?: string | null;
  capabilities: FeedbackCapabilities;
  causeCategories: string[];
  closedAt?: string | null;
  closedByUserId?: string | null;
  createdAt: string;
  createdBy: string;
  description: string;
  id: string;
  impact: FeedbackImpact | null;
  lastActivityByUserId?: string | null;
  lastActivitySequence: number;
  lastSeenSequence: number;
  priority: FeedbackPriority | null;
  projectId?: string | null;
  relations: FeedbackWebRelation[];
  reportAttachments: FeedbackWebAttachment[];
  requiresAction: boolean;
  resolution: FeedbackResolution | null;
  stage: FeedbackStage;
  title: string;
  unread: boolean;
  updatedAt: string;
  updatedBy?: string | null;
  version: number;
};

export type FeedbackWebCommentAttachment = FeedbackWebAttachment;

export type FeedbackWebCommentMessage = {
  attachments?: FeedbackWebCommentAttachment[];
  author: string;
  authorAvatarUrl?: string | null;
  authorUserId?: string | null;
  body: string;
  createdAt: string;
  id: string;
  parentMessageId?: string | null;
  replyToAuthor?: string | null;
  replyToMessageId?: string | null;
};

export type FeedbackWebCommentThread = {
  createdAt: string;
  createdBy?: string | null;
  id: string;
  messages: FeedbackWebCommentMessage[];
  status: string;
  targetId: string;
  targetTitle: string;
  targetType: "feedback" | string;
  updatedAt: string;
};

export type FeedbackIssueReadModelData = {
  teamId?: string;
  comments: FeedbackWebCommentThread[];
  feedback: FeedbackWebIssue[];
  list?: FeedbackIssueListProjection;
  projects: FeedbackWebProject[];
  users: FeedbackWebUser[];
};

export type FeedbackReferenceCardQuery = {
  activityId?: string | null;
  commentMessageId?: string | null;
  feedbackId: string;
};

export type FeedbackReferenceCardData = {
  activity?: FeedbackWebActivityItem | null;
  comment?: FeedbackWebCommentMessage | null;
  feedback: FeedbackWebIssue;
  project?: FeedbackWebProject | null;
  thread?: FeedbackWebCommentThread | null;
  users: FeedbackWebUser[];
};

export const emptyFeedbackIssueReadModelData: FeedbackIssueReadModelData = {
  comments: [],
  feedback: [],
  list: emptyFeedbackIssueListProjection,
  projects: [],
  users: [],
};

export function feedbackReferenceCardDataFromReadModel(
  data: FeedbackIssueReadModelData,
  query: FeedbackReferenceCardQuery,
): FeedbackReferenceCardData | null {
  const feedbackId = query.feedbackId.trim();
  if (!feedbackId) return null;
  const feedback = data.feedback.find((item) => item.id === feedbackId);
  if (!feedback) return null;

  const activityId = query.activityId?.trim();
  const commentMessageId = query.commentMessageId?.trim();
  const activity = activityId ? feedback.activity.find((item) => item.id === activityId) ?? null : null;
  if (activityId && !activity) return null;

  const thread = commentMessageId
    ? data.comments.find((item) => item.targetType === "feedback" && item.targetId === feedbackId && item.messages.some((message) => message.id === commentMessageId)) ?? null
    : null;
  const comment = thread?.messages.find((message) => message.id === commentMessageId) ?? null;
  if (commentMessageId && !comment) return null;
  if (commentMessageId && activity && !feedbackActivityReferencesComment(activity, commentMessageId)) return null;

  const userIds = new Set<string>();
  addOptionalUserId(userIds, feedback.createdBy);
  addOptionalUserId(userIds, feedback.updatedBy);
  addOptionalUserId(userIds, feedback.assigneeUserId);
  addOptionalUserId(userIds, feedback.closedByUserId);
  addOptionalUserId(userIds, activity?.actorUserId);
  for (const message of thread?.messages ?? []) {
    addOptionalUserId(userIds, message.authorUserId);
  }

  return {
    activity,
    comment,
    feedback,
    project: feedback.projectId ? data.projects.find((project) => project.id === feedback.projectId) ?? null : null,
    thread,
    users: data.users.filter((user) => userIds.has(user.id)),
  };
}

function feedbackActivityReferencesComment(activity: FeedbackWebActivityItem, commentMessageId: string) {
  if (activity.activityType !== "feedback.comment.created") return false;
  const payloadCommentMessageId = activity.payload.commentMessageId;
  return typeof payloadCommentMessageId === "string" && payloadCommentMessageId.trim() === commentMessageId;
}

function addOptionalUserId(userIds: Set<string>, userId: string | null | undefined) {
  const normalizedUserId = userId?.trim();
  if (normalizedUserId) {
    userIds.add(normalizedUserId);
  }
}

export type FeedbackSubscription = {
  mode: FeedbackSubscriptionMode;
};

export type FeedbackInboxFilter = "all" | "unread" | "snoozed";
export type FeedbackInboxCounts = {
  unreadCount: number;
  snoozeDueCount: number;
  activeCount: number;
  snoozedCount: number;
  nextWakeAt: string | null;
};

export type FeedbackInboxItem = FeedbackReferenceSummary & {
  snoozeDue: boolean;
  snoozedUntil: string | null;
  resolution: FeedbackResolution | null;
  stage: FeedbackStage;
  unread: boolean;
  unreadCount: number;
  latestAt: string;
  actorUserId: string | null;
  actor?: FeedbackWebUserSummary;
  focusCommentId?: string | null;
  kinds: string[];
  reasons: string[];
  count: number;
};

export type FeedbackReferenceScope = { readonly storageScopeId: string };

export interface IssueReferenceQueries {
  getReferences(scope: FeedbackReferenceScope, ids: readonly string[]): Promise<readonly FeedbackReferenceSummary[]>;
  getMilestoneStats(scope: FeedbackReferenceScope, ids: readonly string[]): Promise<Readonly<Record<string, FeedbackProjectStats>>>;
  getProjectStats(scope: FeedbackReferenceScope, ids: readonly string[]): Promise<Readonly<Record<string, FeedbackProjectStats>>>;
  getParticipatedIssues(scope: FeedbackReferenceScope, userId: string, date: string): Promise<readonly FeedbackReferenceSummary[]>;
}
