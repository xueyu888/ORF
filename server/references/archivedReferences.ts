import { eq } from "drizzle-orm";
import { type db, pool } from "../db/client";
import { objectives } from "../db/schema";

// IDs are global. Even an inconsistent team_id must not let ON DELETE SET NULL
// rewrite a historical project or a foreign key block removal after Ory changed.
export async function hasArchivedProjectReference(tx: Pick<typeof db, "select">, projectId: string) {
  const [row] = await tx.select({ id: objectives.id }).from(objectives).where(eq(objectives.projectId, projectId)).limit(1);
  return Boolean(row);
}

export async function hasArchivedUserReference(userId: string) {
  const { rows } = await pool.query<{ referenced: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM objectives
      WHERE $1::uuid IN (created_by, updated_by)
         OR challenger_user_ids ? $1::uuid::text
         OR assigned_challenger_user_ids ? $1::uuid::text
         OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(challenge_applications) AS application
           WHERE $1::uuid::text IN (application->>'applicantUserId', application->>'decidedBy')
         )
      UNION ALL SELECT 1 FROM results WHERE $1 IN (created_by, updated_by, definer_user_id)
      UNION ALL SELECT 1 FROM tasks WHERE $1 IN (created_by, updated_by, assignee_user_id)
         OR definition_contributor_user_ids ? $1::uuid::text
      UNION ALL SELECT 1 FROM evidence WHERE $1 IN (created_by, updated_by, owner_user_id)
      UNION ALL SELECT 1 FROM objective_loot WHERE $1 = submitted_by_user_id
      UNION ALL SELECT 1 FROM objective_trial_reviews WHERE $1 IN (requested_by_user_id, reviewed_by_user_id)
      UNION ALL SELECT 1 FROM objective_alignment_requests WHERE $1 IN (requested_by_user_id, reviewed_by_user_id)
      UNION ALL SELECT 1 FROM objective_acceptance_reviews WHERE $1 = reviewer_user_id
      UNION ALL SELECT 1 FROM objective_settlement_events WHERE $1 = created_by_user_id
      UNION ALL SELECT 1 FROM settlement_period_corrections WHERE $1 = actor_user_id
      UNION ALL SELECT 1 FROM point_ledger WHERE $1 = user_id
    ) AS referenced
  `, [userId]);
  return rows[0].referenced;
}
