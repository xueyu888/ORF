import { and, eq, sql, type SQL } from "drizzle-orm";
import { issueLocalDate, offsetIssueDate, type IssueInsights, type IssueTrendPoint } from "../../contracts";
import { feedback, feedbackActivityEvents as events } from "../../infrastructure/database/schema";
import type { FeedbackReadModelDatabase } from "./types";

type TrendEvent = {
  at: string;
  kind: "created" | "resolved" | "reopened";
};

const hour = 3_600_000;

export async function getIssueInsights(
  database: FeedbackReadModelDatabase,
  conditions: readonly SQL[],
  days: 14 | 30,
  now = new Date(),
): Promise<IssueInsights> {
  const today = issueLocalDate(now);
  const trend = new Map<string, IssueTrendPoint>();
  for (let offset = 1 - days; offset <= 0; offset++) {
    const date = offsetIssueDate(today, offset);
    trend.set(date, { date, created: 0, resolved: 0, reopened: 0 });
  }

  const nextStage = sql`${events.payload}->>'nextStage'`;
  const previousStage = sql`${events.payload}->>'previousStage'`;
  const eventKind = sql`case
    when ${events.activityType} = 'feedback.created' then 'created'
    when ${events.activityType} = 'feedback.lifecycle.changed'
      and ${previousStage} is distinct from 'closed' and ${nextStage} = 'closed' and ${events.payload}->>'nextResolution' = 'resolved' then 'resolved'
    when ${events.activityType} = 'feedback.lifecycle.changed'
      and ${previousStage} = 'closed' and ${nextStage} <> 'closed' then 'reopened'
  end`;
  // Keep the most recent actual entry into the current stage, even when a
  // subsequent comment, metadata change or reassignment advanced updated_at.
  const rows = await database.select({
    stage: feedback.stage,
    assignee: feedback.assigneeUserId,
    firstAt: sql<number | null>`extract(epoch from min(${events.createdAt})) * 1000`.mapWith(Number),
    enteredAt: sql<number | null>`extract(epoch from max(${events.createdAt}) filter (
      where (${nextStage} = ${feedback.stage}::text and ${previousStage} is distinct from ${nextStage})
        or (${events.activityType} = 'feedback.created' and ${events.payload}->>'stage' = ${feedback.stage}::text)
    )) * 1000`.mapWith(Number),
    createdAt: feedback.createdAt,
    lastActiveAt: sql<number>`extract(epoch from greatest(${feedback.updatedAt}, max(${events.createdAt}))) * 1000`.mapWith(Number),
    recent: sql<TrendEvent[] | null>`jsonb_agg(jsonb_build_object('kind', ${eventKind}, 'at', ${events.createdAt}))
      filter (where ${events.createdAt} >= ${new Date(now.getTime() - days * 24 * hour).toISOString()}
        and ${eventKind} is not null)`,
  }).from(feedback)
    .leftJoin(events, and(eq(events.teamId, feedback.teamId), eq(events.feedbackId, feedback.id)))
    .where(and(...conditions))
    .groupBy(feedback.id);

  const triage: number[] = [];
  const verification: number[] = [];
  const inProgress = { count: 0, stalledOver7Days: 0 };
  const workload = new Map<string, IssueInsights["workload"][number]>();
  let pendingCount = 0;
  let firstAt = Infinity;
  for (const row of rows) {
    if (row.firstAt !== null) firstAt = Math.min(firstAt, row.firstAt);
    for (const event of row.recent ?? []) {
      const point = trend.get(issueLocalDate(new Date(event.at)));
      if (point) point[event.kind]++;
    }
    if (row.stage === "closed") continue;
    if (row.stage === "triage") {
      triage.push(Math.max(0, now.getTime() - (row.enteredAt ?? Date.parse(row.createdAt))) / hour);
      continue;
    }
    if (row.stage === "pending_verification") {
      pendingCount++;
      // Historical activity with no trustworthy submission timestamp cannot
      // contribute a duration. It still contributes to the outstanding count.
      if (row.enteredAt !== null) verification.push(Math.max(0, now.getTime() - row.enteredAt) / hour);
    }
    if (row.stage === "in_progress") {
      inProgress.count++;
      if (now.getTime() - row.lastActiveAt > 7 * 24 * hour) inProgress.stalledOver7Days++;
    }
    if (row.assignee) {
      const load = workload.get(row.assignee) ?? { userId: row.assignee, todo: 0, inProgress: 0, pendingVerification: 0 };
      if (row.stage === "open") load.todo++;
      if (row.stage === "in_progress") load.inProgress++;
      if (row.stage === "pending_verification") load.pendingVerification++;
      workload.set(row.assignee, load);
    }
  }

  return {
    matchedCount: rows.length,
    days,
    activityStartAt: Number.isFinite(firstAt) ? new Date(firstAt).toISOString() : null,
    triage: { count: triage.length, averageHours: average(triage), medianHours: median(triage) },
    pendingVerification: { count: pendingCount, measuredCount: verification.length, averageHours: average(verification) },
    inProgress,
    trend: [...trend.values()],
    workload: [...workload.values()].sort((a, b) => a.userId.localeCompare(b.userId)),
  };
}

function average(hours: readonly number[]) {
  return hours.length ? hours.reduce((sum, value) => sum + value, 0) / hours.length : null;
}

function median(hours: number[]) {
  if (!hours.length) return null;
  hours.sort((a, b) => a - b);
  const mid = Math.floor(hours.length / 2);
  return hours.length % 2 ? hours[mid] : (hours[mid - 1] + hours[mid]) / 2;
}
