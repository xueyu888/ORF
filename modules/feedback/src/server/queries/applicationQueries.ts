import type { Readable } from "node:stream";
import {
  buildFeedbackIssueListProjection,
  defaultFeedbackIssueListFilters,
  feedbackAssigneeOptionsFromUsers,
  type FeedbackActorSnapshot,
  type FeedbackIssueReadModelData,
  type FeedbackIssueSidebarCounts,
  type FeedbackWebUser,
} from "../../contracts";
import type {
  FeedbackAuthenticatedUser,
  FeedbackReadModelScope,
  FeedbackResolvedByteRange,
  FeedbackScope,
  FeedbackServerApplicationPorts,
} from "../applicationPorts";
import {
  getFeedbackDashboardSummary,
  getFeedbackReadModelIssue,
  getFeedbackReadModelListPage,
  getFeedbackSidebarCounts,
  prepareIssueQuery,
} from "./readModel";
import {
  feedbackReportAttachmentResponseContentType,
  getFeedbackReportAttachmentContentFacts,
} from "./reportAttachmentContent";
import { getIssueInsights } from "./insights";
import { activeFeedbackActors } from "../membership";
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

async function prepareQuery(ports: FeedbackServerApplicationPorts, scope: FeedbackReadModelScope) {
  const [projects, users] = await Promise.all([
    ports.projectDirectory.list(scope.scope),
    ports.userDirectory.listScopedUsers(scope.scope),
  ]);
  return prepareIssueQuery(ports.database, {
    getGitLabRepoBinding: ports.getGitLabRepoBinding,
    getGitLabRepoBindings: ports.getGitLabRepoBindings,
    filters: scope.filters ?? defaultFeedbackIssueListFilters,
    teamId: scope.scope.storageScopeId.trim(),
    viewer: feedbackReadModelViewer(users, scope),
    directory: { users, projects },
  });
}

export function queryFeedbackSidebarCounts(
  ports: FeedbackServerApplicationPorts,
  scope: FeedbackScope,
  viewer: FeedbackAuthenticatedUser,
): Promise<FeedbackIssueSidebarCounts> {
  const teamId = scope.storageScopeId.trim();
  const actorSnapshot: FeedbackActorSnapshot = {
    authLinked: viewer.authLinked,
    id: viewer.id,
    role: viewer.role,
    status: viewer.status === "active" ? "active" : "inactive",
    teamId,
  };
  return getFeedbackSidebarCounts(
    ports.database,
    teamId,
    actorSnapshot,
    (userIds) => ports.userDirectory.getActiveMemberUserIdsByIds(scope, userIds),
  );
}

export async function queryIssueInsights(
  ports: FeedbackServerApplicationPorts, scope: FeedbackReadModelScope, days: 14 | 30,
) {
  const query = await prepareQuery(ports, scope);
  return getIssueInsights(ports.database, query.conditions.selected, days);
}

export async function queryFeedbackIssueList(
  ports: FeedbackServerApplicationPorts,
  scope: FeedbackReadModelScope,
): Promise<FeedbackIssueReadModelData> {
  const query = await prepareQuery(ports, scope);
  const { filters, directory: { users, projects } } = query;
  const listPage = await getFeedbackReadModelListPage(ports.database, query, scope.pagination ?? null);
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
    getGitLabRepoBinding: ports.getGitLabRepoBinding,
    getGitLabRepoBindings: ports.getGitLabRepoBindings,
    feedbackId,
    canReadSource: (userId, source) => ports.chat.readSource(scope.scope, userId, source),
    teamId: scope.scope.storageScopeId.trim(),
    viewer: feedbackReadModelViewer(users, scope),
  });
  if (!feedback) return null;

  const comments = await ports.discussion.getThreads(scope.scope, [feedback.id]);
  return {
    comments: [...comments],
    teamId: scope.scope.storageScopeId,
    feedback: [feedback],
    projects: [...projects],
    users: [...users],
  };
}

export async function queryFeedbackAssigneeOptions(ports: FeedbackServerApplicationPorts, scope: FeedbackScope) {
  const users = await ports.userDirectory.listScopedUsers(scope);
  return feedbackAssigneeOptionsFromUsers(users);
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

function feedbackReadModelViewer(users: readonly FeedbackWebUser[], scope: FeedbackReadModelScope): FeedbackReadModelViewer | null {
  const viewerId = scope.viewerUserId?.trim();
  if (!viewerId) return null;
  const members = activeFeedbackActors(scope.scope.storageScopeId.trim(), users);
  const viewer = members.find((user) => user.id === viewerId);
  return viewer ? { ...viewer, members } : null;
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
