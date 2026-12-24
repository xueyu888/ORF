import type { Readable } from "node:stream";
import {
  buildFeedbackIssueListProjection,
  defaultFeedbackIssueListFilters,
  type FeedbackIssueReadModelData,
  type FeedbackWebUser,
} from "../../contracts";
import type {
  FeedbackReadModelScope,
  FeedbackResolvedByteRange,
  FeedbackScope,
  FeedbackServerApplicationPorts,
} from "../applicationPorts";
import {
  getFeedbackDashboardSummary,
  getFeedbackReadModelIssue,
  getFeedbackReadModelIssues,
  getFeedbackReadModelListPage,
} from "./readModel";
import {
  feedbackReportAttachmentResponseContentType,
  getFeedbackReportAttachmentContentFacts,
} from "./reportAttachmentContent";
import type { FeedbackReadModelViewer } from "./types";

export type FeedbackReportAttachmentContentOutcome =
  | {
      readonly status: "ok";
      readonly body: Readable;
      readonly contentDisposition: "attachment" | "inline";
      readonly contentLength?: number;
      readonly contentType: string;
      readonly fileName: string;
      readonly range?: FeedbackResolvedByteRange;
      readonly totalContentLength: number;
    }
  | { readonly status: "rangeNotSatisfiable"; readonly totalContentLength: number }
  | { readonly status: "notFound" }
  | { readonly status: "forbidden" };

export async function queryFeedbackIssueList(
  ports: FeedbackServerApplicationPorts,
  scope: FeedbackReadModelScope,
): Promise<FeedbackIssueReadModelData> {
  const storageScopeId = scope.scope.storageScopeId.trim();
  const [projects, users] = await Promise.all([
    ports.projectDirectory.list(scope.scope),
    ports.userDirectory.listScopedUsers(scope.scope),
  ]);
  const filters = scope.filters ?? defaultFeedbackIssueListFilters;
  const listPage = await getFeedbackReadModelListPage(ports.database, {
    filters,
    pagination: scope.pagination ?? null,
    teamId: storageScopeId,
    viewer: feedbackReadModelViewer(users, scope.viewerUserId),
  });
  const commentSummaries = await ports.discussion.getCommentSummaries(
    scope.scope,
    listPage.issues.map((item) => item.id),
  );
  const list = buildFeedbackIssueListProjection({
    commentSummaries,
    feedback: listPage.issues,
    filters,
    projectionFacts: {
      assigneeOptions: feedbackListUserOptions(listPage.facts.optionFacts.assigneeUserIds, users),
      authorOptions: feedbackListUserOptions(listPage.facts.optionFacts.authorUserIds, users),
      counts: listPage.facts.counts,
      labelOptions: listPage.facts.optionFacts.labelOptions,
      matchedCount: listPage.facts.matchedCount,
      pageInfo: listPage.facts.pageInfo,
      totalCount: listPage.facts.totalCount,
    },
    projects,
    users,
  });

  return {
    comments: [],
    feedback: list.items.map((item) => item.feedback),
    list,
    projects: [...projects],
    users: [...users],
  };
}

export function queryFeedbackDashboardSummary(ports: FeedbackServerApplicationPorts, scope: FeedbackScope) {
  return getFeedbackDashboardSummary(ports.database, {
    teamId: scope.storageScopeId.trim(),
  });
}

export async function queryAllFeedbackIssueData(
  ports: FeedbackServerApplicationPorts,
  scope: FeedbackScope,
): Promise<FeedbackIssueReadModelData> {
  const [projects, users] = await Promise.all([
    ports.projectDirectory.list(scope),
    ports.userDirectory.listScopedUsers(scope),
  ]);
  const feedback = await getFeedbackReadModelIssues(ports.database, {
    teamId: scope.storageScopeId.trim(),
    viewer: null,
  });
  const comments = await ports.discussion.getThreads(scope, feedback.map((item) => item.id));
  return {
    comments: [...comments],
    feedback,
    projects: [...projects],
    users: [...users],
  };
}

export async function queryFeedbackIssueDetail(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  scope: FeedbackReadModelScope,
): Promise<FeedbackIssueReadModelData | null> {
  const [projects, users] = await Promise.all([
    ports.projectDirectory.list(scope.scope),
    ports.userDirectory.listScopedUsers(scope.scope),
  ]);
  const feedback = await getFeedbackReadModelIssue(ports.database, {
    feedbackId,
    teamId: scope.scope.storageScopeId.trim(),
    viewer: feedbackReadModelViewer(users, scope.viewerUserId),
  });
  if (!feedback) return null;

  const comments = await ports.discussion.getThreads(scope.scope, [feedbackId]);
  return {
    comments: [...comments],
    feedback: [feedback],
    projects: [...projects],
    users: [...users],
  };
}

export async function queryFeedbackAssigneeOptions(ports: FeedbackServerApplicationPorts, scope: FeedbackScope) {
  const users = await ports.userDirectory.listScopedUsers(scope);
  return users
    .filter((user) => user.status === "active")
    .map((user) => ({
      avatarUrl: user.avatarUrl ?? null,
      id: user.id,
      name: user.name,
    }));
}

export async function queryFeedbackReportAttachmentContent(
  ports: FeedbackServerApplicationPorts,
  attachmentId: string,
  actor: { readonly scope: FeedbackScope; readonly status: "active" | "disabled" | "pending" | "rejected" },
  options: { readonly disposition?: "attachment" | "inline"; readonly rangeHeader?: string | readonly string[] } = {},
): Promise<FeedbackReportAttachmentContentOutcome> {
  const outcome = await getFeedbackReportAttachmentContentFacts(ports.database, {
    actorStatus: actor.status === "active" ? "active" : "inactive",
    attachmentId,
    disposition: options.disposition,
    teamId: actor.scope.storageScopeId.trim(),
  });
  if (outcome.status !== "ok") return outcome;

  const totalContentLength = outcome.facts.fileSize;
  const stored = await ports.objectStorage.getRangedObject(outcome.facts.objectKey, {
    rangeHeader: options.rangeHeader,
    totalContentLength,
  });
  if (stored.status === "notFound") return { status: "notFound" };
  if (stored.status === "rangeNotSatisfiable") {
    return { status: "rangeNotSatisfiable", totalContentLength: stored.totalContentLength };
  }

  return {
    status: "ok",
    body: stored.body,
    contentDisposition: outcome.facts.contentDisposition,
    contentLength: stored.contentLength,
    contentType: feedbackReportAttachmentResponseContentType(outcome.facts, { storedContentType: stored.contentType }),
    fileName: outcome.facts.fileName,
    range: stored.range,
    totalContentLength,
  };
}

function feedbackReadModelViewer(users: readonly FeedbackWebUser[], viewerUserId: string | null | undefined): FeedbackReadModelViewer | null {
  const normalizedViewerUserId = viewerUserId?.trim();
  if (!normalizedViewerUserId) return null;
  const user = users.find((item) => item.id === normalizedViewerUserId);
  return user
    ? {
        id: user.id,
        role: user.role,
        status: user.status === "active" ? "active" : "inactive",
      }
    : null;
}

function feedbackListUserOptions(userIds: readonly string[], users: readonly FeedbackWebUser[]) {
  const userById = new Map(users.map((user) => [user.id, user]));
  return userIds
    .map((userId) => ({
      label: userById.get(userId)?.name ?? userId,
      value: userId,
    }))
    .sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN"));
}
