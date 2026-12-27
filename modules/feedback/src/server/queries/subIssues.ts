import { and, eq, inArray, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { feedbackIssueKey, type FeedbackSubIssue, type SubIssueStats } from "../../contracts";
import { feedback } from "../../infrastructure/database/schema";
import { domainResolution } from "../../infrastructure/database/feedbackSnapshot";
import type { FeedbackReadModelDatabase, FeedbackRow } from "./types";

const parent = alias(feedback, "parent");
const counts = {
  total: sql<number>`count(*)`.mapWith(Number),
  resolved: sql<number>`count(*) filter (where ${feedback.stage} = 'closed' and ${feedback.resolution} = 'resolved')`.mapWith(Number),
  open: sql<number>`count(*) filter (where ${feedback.stage} <> 'closed')`.mapWith(Number),
};

export async function subIssueStats(database: FeedbackReadModelDatabase, teamId: string, id: string): Promise<SubIssueStats> {
  const [stats] = await database.select(counts).from(feedback)
    .where(and(eq(feedback.teamId, teamId), eq(feedback.parentId, id)));
  return stats;
}

// Include off-page parents and all their children without applying the page filters to the counts.
export async function issueFamilies(database: FeedbackReadModelDatabase, teamId: string, rows: readonly FeedbackRow[]) {
  if (!rows.length) return new Map<string, { key: string; stats: SubIssueStats }>();
  const ids = [...new Set(rows.map((row) => row.parentId ?? row.id))];
  const groups = await database.select({ id: parent.id, number: parent.issueNumber, ...counts })
    .from(feedback).innerJoin(parent, and(eq(feedback.parentId, parent.id), eq(feedback.teamId, parent.teamId)))
    .where(and(eq(feedback.teamId, teamId), inArray(feedback.parentId, ids)))
    .groupBy(parent.id);
  return new Map(groups.map(({ id, number, ...stats }) => [id, { key: feedbackIssueKey(number), stats }]));
}

const summary = {
  id: feedback.id, issueNumber: feedback.issueNumber, title: feedback.title,
  stage: feedback.stage, resolution: feedback.resolution,
};

export async function issueFamilyDetail(database: FeedbackReadModelDatabase, row: FeedbackRow) {
  const scope = eq(feedback.teamId, row.teamId);
  if (row.parentId) {
    const [record] = await database.select(summary).from(feedback).where(and(scope, eq(feedback.id, row.parentId)));
    const parent = record && {
      id: record.id, title: record.title, stage: record.stage,
      resolution: domainResolution(record), issueKey: feedbackIssueKey(record.issueNumber),
    };
    return { parent: parent ?? null, parentKey: parent?.issueKey ?? null, subIssues: [], subIssueStats: { total: 0, resolved: 0, open: 0 } };
  }

  // Window counts and rows share a single snapshot even when a child reopens concurrently.
  const children = await database.select({
    ...summary, version: feedback.version,
    resolved: sql`${counts.resolved} over ()`.mapWith(Number),
    open: sql`${counts.open} over ()`.mapWith(Number),
    priority: feedback.priority, assigneeUserId: feedback.assigneeUserId,
  }).from(feedback).where(and(scope, eq(feedback.parentId, row.id))).orderBy(feedback.issueNumber);
  const subIssues: FeedbackSubIssue[] = children.map(({ id, issueNumber, title, stage, resolution, version, priority, assigneeUserId }) =>
    ({
      id,
      issueKey: feedbackIssueKey(issueNumber),
      title,
      stage,
      resolution: domainResolution({ stage, resolution }),
      version,
      priority: priority ?? null,
      assigneeUserId: assigneeUserId ?? null,
    }));
  return {
    parent: null, parentKey: null, subIssues,
    subIssueStats: { total: children.length, resolved: children[0]?.resolved ?? 0, open: children[0]?.open ?? 0 },
  };
}
