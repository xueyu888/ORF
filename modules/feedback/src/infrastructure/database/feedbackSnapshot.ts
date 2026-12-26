import type { FeedbackEntitySnapshot } from "../../contracts";
import { getTableColumns, sql } from "drizzle-orm";
import { feedback, feedbackActivityEvents } from "./schema";

// Old clients could reassign a pending issue. Only a matching lifecycle entry
// identifies the submitter. Unknown provenance permits return for resubmission only.
export const verificationSubmittedBy = sql<string | null>`case when ${feedback.stage} = 'pending_verification' then (
  select case when event.payload->>'nextStage' = 'pending_verification'
    and event.payload->'command'->>'type' = 'submit_verification'
    then event.actor_user_id end
  from ${feedbackActivityEvents} as event
  where event.team_id = ${feedback}.team_id and event.feedback_id = ${feedback}.id
    and event.activity_type = 'feedback.lifecycle.changed'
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
    resolution: row.resolution,
    stage: row.stage,
    teamId: row.teamId,
    version: row.version,
  };
}
