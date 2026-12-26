import type { LegacyDriveContextOption } from "@orf/contracts/types/orf";
import { pool } from "../../db/client";
import { registerDriveContextProvider, type DriveContextReference } from "../../drive/driveContextProviderRegistry";
import { storageTeamId, type ChatActor } from "../../repositories/chatRepositoryModel";

const legacyTables = {
  objective: "objectives",
  result: "results",
  task: "tasks",
} as const satisfies Record<LegacyDriveContextOption["type"], string>;

export function registerLegacyDriveContextProviders() {
  for (const type of Object.keys(legacyTables) as LegacyDriveContextOption["type"][]) {
    const table = legacyTables[type];
    registerDriveContextProvider({
      protocolVersion: 1,
      type,
      async getReferences({ contextIds, storageScopeId }) {
        const { rows } = await pool.query<DriveContextReference>(
          `SELECT id, title FROM ${table} WHERE team_id = $1 AND id = ANY($2::text[])`,
          [storageScopeId, contextIds],
        );
        return rows;
      },
      async searchReferences({ contextIds, limit, query, storageScopeId }) {
        const { rows } = await pool.query<DriveContextReference>(
          `SELECT id, title FROM ${table}
           WHERE team_id = $1 AND ($2::text[] IS NULL OR id = ANY($2::text[]))
             AND lower(title) LIKE $3
           LIMIT $4`,
          [storageScopeId, contextIds, `%${query.toLowerCase()}%`, limit],
        );
        return rows;
      },
    }, "legacy");
  }
}

// Match the old picker: admins see the team, members see only their own challenges.
export async function listLegacyDriveContextOptions(actor: ChatActor) {
  if (!actor.canRead) return { status: "forbidden" as const };
  const { rows } = await pool.query<LegacyDriveContextOption>(
    `WITH visible AS (
       SELECT id, title FROM objectives
       WHERE team_id = $1 AND ($2::boolean OR challenger_user_ids ? $3::text)
     )
     SELECT id, title, 'objective' AS type FROM visible
     UNION ALL
     SELECT r.id, r.title, 'result' FROM results r
       JOIN visible ON visible.id = r.objective_id WHERE r.team_id = $1
     UNION ALL
     SELECT t.id, t.title, 'task' FROM tasks t
       JOIN visible ON visible.id = t.linked_objective_id WHERE t.team_id = $1
     ORDER BY type, title, id`,
    [storageTeamId(actor), actor.role === "admin", actor.id],
  );
  return { status: "ok" as const, options: rows };
}
