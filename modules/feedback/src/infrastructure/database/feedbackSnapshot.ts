import type { FeedbackEntitySnapshot } from "../../contracts";
import { getTableColumns, sql } from "drizzle-orm";
import { feedback, feedbackActivityEvents } from "./schema";

export function feedbackSchedule({ startDate, closedAt }: Pick<typeof feedback.$inferSelect, "startDate" | "closedAt">) {
  return {
    startDate: startDate ?? null,
    closedAt: closedAt && Number.isFinite(Date.parse(closedAt)) ? new Date(closedAt).toISOString() : closedAt ?? null,
  };
}

type Lifecycle = Pick<FeedbackEntitySnapshot, "stage" | "resolution">;

// The existing lifecycle CHECK requires a stored conclusion during verification.
export function storedResolution({ stage, resolution }: Lifecycle) {
  return stage === "pending_verification" && resolution == null ? "unspecified" : resolution;
}

export function domainResolution({ stage, resolution }: Lifecycle) {
  return stage === "pending_verification" && resolution === "unspecified" ? null : resolution;
}

// Use the latest lifecycle event or initial creation, independent of subsequent reassignments.
export const verificationSubmittedBy = sql<string | null>`case when ${feedback.stage} = 'pending_verification' then (
  select case when coalesce(event.payload->>'nextStage', event.payload->>'stage') = 'pending_verification'
    then event.actor_user_id end
  from ${feedbackActivityEvents} as event
  where event.team_id = ${feedback}.team_id and event.feedback_id = ${feedback}.id
    and event.activity_type in ('feedback.lifecycle.changed', 'feedback.created')
  order by event.sequence desc limit 1
) end`;

export const feedbackWorkflowColumns = { ...getTableColumns(feedback), verificationSubmittedBy };

export function entitySnapshot(row: typeof feedback.$inferSelect & { verificationSubmittedBy?: string | null }): FeedbackEntitySnapshot {
  return {
    id: row.id,
    selfCloseEligible: row.selfCloseEligible,
    teamAdopted: row.teamAdopted,
    verificationSubmittedBy: row.verificationSubmittedBy ?? null,
    assigneeUserId: row.assigneeUserId,
    closedAt: row.closedAt,
    closedByUserId: row.closedByUserId,
    createdByUserId: row.createdBy,
    impact: row.impact,
    priority: row.priority,
    projectId: row.projectId,
    resolution: domainResolution(row),
    stage: row.stage,
    teamId: row.teamId,
    version: row.version,
  };
}
