import { writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import pg from "pg";
import { createPgPoolConfig } from "../server/db/connectionOptions";

// Only these historical ORF tables belong in the backup. No external service is queried.
const archiveTables = [
  "objectives", "objective_loot", "objective_trial_reviews", "objective_alignment_requests",
  "objective_acceptance_reviews", "objective_settlement_events", "settlement_period_corrections",
  "point_ledger", "results", "result_trend_points", "tasks", "task_checklist_items", "evidence",
] as const;

async function readArchive(client: pg.Client) {
  // Keep PostgreSQL's JSON text intact, including decimal values and sub-millisecond timestamps.
  const tables = archiveTables.map((name) =>
    `'${name}', (SELECT coalesce(json_agg(t ORDER BY t.id), '[]') FROM "${name}" t)`);
  const { rows } = await client.query<{ archive: string }>(`
    SELECT json_build_object(
      'exportedAt', transaction_timestamp(),
      'tables', json_build_object(${tables.join(", ")}),
      'frozen', (
        SELECT coalesce(json_agg(json_build_object(
          'objective', o,
          'results', (SELECT coalesce(json_agg(r ORDER BY r.sort_order, r.id), '[]')
                      FROM results r WHERE r.objective_id = o.id AND r.team_id = o.team_id),
          'tasks', (SELECT coalesce(json_agg(t ORDER BY t.sort_order, t.id), '[]')
                    FROM tasks t WHERE t.linked_objective_id = o.id AND t.team_id = o.team_id)
        ) ORDER BY o.id), '[]') FROM objectives o WHERE o.flow_status = 'frozen'
      )
    )::text AS archive
  `);
  return rows[0].archive;
}

// No implicit author, assignee, deadline or transfer of private notes.
async function convertFrozen(client: pg.Client, objectiveId: string, actorUserId: string) {
  const { rows: [target] } = await client.query<{ id: string; team_id: string; title: string; project_id: string | null }>(
    "SELECT id, team_id, title, project_id FROM objectives WHERE id = $1 AND flow_status = 'frozen'", [objectiveId],
  );
  if (!target) throw new Error("未找到该冻结目标，未创建问题");

  const { closeDb } = await import("../server/db/client");
  try {
    const { importArchivedIssue } = await import("../server/feedback/feedbackServerHost");
    return await importArchivedIssue({
      teamId: target.team_id, externalId: `legacy-objective:${target.id}`, actorUserId,
    }, {
      title: target.title,
      projectId: target.project_id,
      description: `接续已封存的历史目标（${target.id}）。`,
      causeCategories: ["旧目标接续"],
    });
  } finally {
    await closeDb();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    output: { type: "string" },
    "convert-frozen-id": { type: "string" },
    "actor-user-id": { type: "string" },
  } });
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error("请显式设置归档源 DATABASE_URL");
  const objectiveId = values["convert-frozen-id"]?.trim();
  const actorUserId = values["actor-user-id"]?.trim();
  const converting = objectiveId !== undefined || actorUserId !== undefined;
  if (converting && (!objectiveId || !actorUserId)) {
    throw new Error("手动接续须同时指定 --convert-frozen-id 和 --actor-user-id");
  }
  const client = new pg.Client(createPgPoolConfig(databaseUrl));
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    if (!converting || values.output !== undefined) {
      const archive = await readArchive(client);
      if (values.output !== undefined) {
        await writeFile(values.output, archive + "\n", { flag: "wx", mode: 0o600 });
      } else {
        process.stdout.write(archive + "\n");
      }
    }
    if (objectiveId && actorUserId) console.log(JSON.stringify(await convertFrozen(client, objectiveId, actorUserId)));
    await client.query("COMMIT");
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
