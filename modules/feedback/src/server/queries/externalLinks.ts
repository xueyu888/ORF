import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type {
  FeedbackExternalLink,
  FeedbackGitLabNoteRecord,
  FeedbackGitLabSyncField,
  FeedbackGitLabSyncSummary,
} from "../../contracts";
import {
  feedbackExternalLinks as links,
  feedbackGitLabIssues,
  feedbackGitLabNotes,
} from "../../infrastructure/database/schema";
import type { FeedbackReadModelDatabase } from "./types";

const validSyncFields = new Set<FeedbackGitLabSyncField>(["title", "description", "state", "assignee"]);

export async function loadExternalLinks(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIds: readonly string[],
) {
  const byFeedbackId = new Map<string, FeedbackExternalLink[]>();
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
      }).from(links)
        .where(and(eq(links.teamId, teamId), inArray(links.feedbackId, [...feedbackIds])))
        .orderBy(desc(links.updatedAt), desc(links.id))
    : [];

  for (const row of rows) {
    const list = byFeedbackId.get(row.feedbackId) ?? [];
    list.push({
      id: row.id,
      linkKind: row.linkKind,
      displayRef: row.displayRef,
      state: row.state,
      isDraft: row.isDraft,
      updatedAt: row.updatedAt,
      title: row.title,
      branchName: row.branchName,
      authorName: row.authorName,
      repoPath: row.repoPath,
      url: row.url,
    });
    byFeedbackId.set(row.feedbackId, list);
  }

  return { byFeedbackId };
}

export async function loadGitLabSyncSummaries(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIds: readonly string[],
  getRepoBinding?: (teamId: string, instanceKey: string, gitlabProjectId: string) => Promise<{ readonly projectId: string } | null>,
): Promise<Map<string, FeedbackGitLabSyncSummary>> {
  const map = new Map<string, FeedbackGitLabSyncSummary>();
  if (!feedbackIds.length) return map;

  const rows = await database
    .select()
    .from(feedbackGitLabIssues)
    .where(and(eq(feedbackGitLabIssues.teamId, teamId), inArray(feedbackGitLabIssues.feedbackId, [...feedbackIds])));

  const boundCache = new Map<string, Promise<boolean>>();
  const checkBound = (instanceKey: string, gitlabProjectId: string) => {
    if (!getRepoBinding) return Promise.resolve(true);
    const key = `${instanceKey}\0${gitlabProjectId}`;
    let cached = boundCache.get(key);
    if (!cached) {
      cached = getRepoBinding(teamId, instanceKey, gitlabProjectId).then(Boolean);
      boundCache.set(key, cached);
    }
    return cached;
  };

  for (const row of rows) {
    const repoBound = await checkBound(row.instanceKey, row.gitlabProjectId);
    const pendingRefreshFields = (row.inFlightJson?.pendingRefreshFields ?? []).filter(
      (f): f is FeedbackGitLabSyncField => validSyncFields.has(f as FeedbackGitLabSyncField),
    );
    const pausedFieldSet = new Set<FeedbackGitLabSyncField>();
    for (const f of Object.keys(row.inFlightJson?.pausedReasons ?? {})) {
      if (validSyncFields.has(f as FeedbackGitLabSyncField)) pausedFieldSet.add(f as FeedbackGitLabSyncField);
    }
    for (const f of row.inFlightJson?.pausedFields ?? []) {
      if (validSyncFields.has(f as FeedbackGitLabSyncField)) pausedFieldSet.add(f as FeedbackGitLabSyncField);
    }
    const pausedFields = Array.from(pausedFieldSet);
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
      dirtyFields: (row.dirtyFields ?? []).filter((f): f is FeedbackGitLabSyncField => validSyncFields.has(f as FeedbackGitLabSyncField)),
      pendingRefreshFields,
      pausedFields,
      conflicts: row.conflictJson ?? {},
      lastError: row.lastError ?? null,
      repoBound,
      updatedAt: row.updatedAt,
    });
  }
  return map;
}

export async function loadGitLabNotes(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIds: readonly string[],
): Promise<Map<string, FeedbackGitLabNoteRecord[]>> {
  const map = new Map<string, FeedbackGitLabNoteRecord[]>();
  if (!feedbackIds.length) return map;

  const rows = await database
    .select()
    .from(feedbackGitLabNotes)
    .where(and(eq(feedbackGitLabNotes.teamId, teamId), inArray(feedbackGitLabNotes.feedbackId, [...feedbackIds])))
    .orderBy(
      sql`coalesce(${feedbackGitLabNotes.externalCreatedAt}, ${feedbackGitLabNotes.createdAt}) asc`,
      asc(feedbackGitLabNotes.id),
    );

  for (const row of rows) {
    const list = map.get(row.feedbackId) ?? [];
    list.push({
      id: row.id,
      feedbackId: row.feedbackId,
      gitlabNoteId: row.gitlabNoteId ?? null,
      authorUserId: row.authorUserId ?? null,
      gitlabAuthorId: row.gitlabAuthorId ?? null,
      authorName: row.authorName,
      body: row.body,
      source: row.source,
      deliveryState: row.deliveryState,
      lastError: row.lastError ?? null,
      createdAt: row.externalCreatedAt ?? row.createdAt,
      updatedAt: row.updatedAt,
    });
    map.set(row.feedbackId, list);
  }
  return map;
}
