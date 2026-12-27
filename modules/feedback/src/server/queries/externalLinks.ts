import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type {
  FeedbackExternalLink,
  FeedbackGitLabNoteRecord,
  FeedbackGitLabSyncSummary,
} from "../../contracts";
import {
  feedbackExternalLinks as links,
  feedbackGitLabIssues,
  feedbackGitLabNotes,
} from "../../infrastructure/database/schema";
import type { FeedbackReadModelDatabase } from "./types";
import { normalizeSyncFields } from "../gitlabSyncFields";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";

export async function loadExternalLinks(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIds: readonly string[],
  options?: { readonly onlyMergeRequests?: boolean },
) {
  const byFeedbackId = new Map<string, FeedbackExternalLink[]>();
  const conditions = [eq(links.teamId, teamId), isNull(links.dismissedAt), inArray(links.feedbackId, [...feedbackIds])];
  if (options?.onlyMergeRequests) {
    conditions.push(eq(links.linkKind, "merge_request"));
  }
  // Explicit column projection avoids touching retired authorized_rule_ids so future Contract DROP is safe.
  const rows = feedbackIds.length
    ? await database.select({
        id: links.id,
        feedbackId: links.feedbackId,
        linkKind: links.linkKind,
        displayRef: links.displayRef,
        state: links.state,
        isDraft: links.isDraft,
        updatedAt: links.updatedAt,
        title: links.title,
        branchName: links.branchName,
        authorName: links.authorName,
        repoPath: links.repoPath,
        url: links.url,
        targetBranch: links.targetBranch,
        pipelineStatus: links.pipelineStatus,
        approvalCount: links.approvalCount,
        approvalsRequired: links.approvalsRequired,
        mergeStatus: links.mergeStatus,
        hasClosingKeyword: links.hasClosingKeyword,
      }).from(links)
        .where(and(...conditions))
        .orderBy(desc(links.updatedAt), desc(links.id))
    : [];

  for (const { feedbackId, ...link } of rows) {
    const list = byFeedbackId.get(feedbackId) ?? [];
    list.push(link);
    byFeedbackId.set(feedbackId, list);
  }

  return { byFeedbackId };
}

export async function loadGitLabSyncSummaries(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIds: readonly string[],
  getRepoBinding?: FeedbackServerApplicationPorts["getGitLabRepoBinding"],
  getRepoBindings?: FeedbackServerApplicationPorts["getGitLabRepoBindings"],
): Promise<Map<string, FeedbackGitLabSyncSummary>> {
  const map = new Map<string, FeedbackGitLabSyncSummary>();
  if (!feedbackIds.length) return map;

  // Explicit lean projection omits baseTitle, baseDescription, and full inFlightJson payloads.
  const rows = await database
    .select({
      feedbackId: feedbackGitLabIssues.feedbackId,
      instanceKey: feedbackGitLabIssues.instanceKey,
      gitlabProjectId: feedbackGitLabIssues.gitlabProjectId,
      gitlabProjectPath: feedbackGitLabIssues.gitlabProjectPath,
      issueIid: feedbackGitLabIssues.issueIid,
      webUrl: feedbackGitLabIssues.webUrl,
      externalAuthorName: feedbackGitLabIssues.externalAuthorName,
      externalState: feedbackGitLabIssues.externalState,
      externalMilestoneTitle: feedbackGitLabIssues.externalMilestoneTitle,
      externalUpdatedAt: feedbackGitLabIssues.externalUpdatedAt,
      syncStatus: feedbackGitLabIssues.syncStatus,
      dirtyFields: feedbackGitLabIssues.dirtyFields,
      pendingRefreshFieldsJson: sql<unknown>`${feedbackGitLabIssues.inFlightJson}->'pendingRefreshFields'`,
      pausedReasonsJson: sql<unknown>`${feedbackGitLabIssues.inFlightJson}->'pausedReasons'`,
      pausedFieldsJson: sql<unknown>`${feedbackGitLabIssues.inFlightJson}->'pausedFields'`,
      conflictJson: feedbackGitLabIssues.conflictJson,
      lastError: feedbackGitLabIssues.lastError,
      updatedAt: feedbackGitLabIssues.updatedAt,
    })
    .from(feedbackGitLabIssues)
    .where(and(eq(feedbackGitLabIssues.teamId, teamId), inArray(feedbackGitLabIssues.feedbackId, [...feedbackIds])));

  if (!rows.length) return map;

  let boundKeys: ReadonlyMap<string, unknown> | Set<string> | undefined;
  if (getRepoBindings) {
    boundKeys = await getRepoBindings(teamId, rows.map(({ instanceKey, gitlabProjectId }) => ({ instanceKey, gitlabProjectId })));
  } else if (getRepoBinding) {
    const uniqueRepos = new Map(rows.map(row => [`${row.instanceKey}\0${row.gitlabProjectId}`, row]));
    const entries = await Promise.all(
      Array.from(uniqueRepos.entries()).map(async ([key, repo]) => [
        key,
        Boolean(await getRepoBinding(teamId, repo.instanceKey, repo.gitlabProjectId)),
      ] as const),
    );
    boundKeys = new Set(entries.filter(([, isBound]) => isBound).map(([key]) => key));
  }

  for (const row of rows) {
    const repoKey = `${row.instanceKey}\0${row.gitlabProjectId}`;
    const repoBound = boundKeys ? boundKeys.has(repoKey) : true;
    const reasons = row.pausedReasonsJson;
    const pausedKeys = reasons && typeof reasons === "object" && !Array.isArray(reasons) ? Object.keys(reasons) : [];
    const pausedFields = Array.isArray(row.pausedFieldsJson) ? row.pausedFieldsJson : [];
    map.set(row.feedbackId, {
      instanceKey: row.instanceKey,
      gitlabProjectId: row.gitlabProjectId,
      gitlabProjectPath: row.gitlabProjectPath,
      issueIid: row.issueIid,
      webUrl: row.webUrl,
      externalAuthorName: row.externalAuthorName,
      externalState: row.externalState,
      externalMilestoneTitle: row.externalMilestoneTitle,
      externalUpdatedAt: row.externalUpdatedAt ?? null,
      syncStatus: row.syncStatus,
      dirtyFields: normalizeSyncFields(row.dirtyFields),
      pendingRefreshFields: normalizeSyncFields(row.pendingRefreshFieldsJson),
      pausedFields: normalizeSyncFields([...pausedKeys, ...pausedFields]),
      conflicts: row.conflictJson ?? {},
      lastError: row.lastError ?? null,
      repoBound,
      updatedAt: row.updatedAt,
    });
  }
  return map;
}

export function loadGitLabNotes(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackId: string,
): Promise<FeedbackGitLabNoteRecord[]> {
  const notes = feedbackGitLabNotes;
  const createdAt = sql<string>`coalesce(${notes.externalCreatedAt}, ${notes.createdAt})`;
  return database.select({
    id: notes.id,
    feedbackId: notes.feedbackId,
    gitlabNoteId: notes.gitlabNoteId,
    authorUserId: notes.authorUserId,
    gitlabAuthorId: notes.gitlabAuthorId,
    authorName: notes.authorName,
    body: notes.body,
    source: notes.source,
    deliveryState: notes.deliveryState,
    lastError: notes.lastError,
    createdAt,
    updatedAt: notes.updatedAt,
  }).from(notes)
    .where(and(eq(notes.teamId, teamId), eq(notes.feedbackId, feedbackId)))
    .orderBy(asc(createdAt), asc(notes.id));
}
