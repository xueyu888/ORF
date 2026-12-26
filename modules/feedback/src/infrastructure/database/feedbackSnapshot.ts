import type { FeedbackEntitySnapshot } from "../../contracts";
import type { feedback } from "./schema";

export function entitySnapshot(row: typeof feedback.$inferSelect): FeedbackEntitySnapshot {
  return {
    id: row.id,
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
