import type { MigrationMeta } from "drizzle-orm/migrator";

type MigrationClient = {
  query(sql: string, params?: (string | number)[]): Promise<unknown>;
  release(discard?: boolean): void;
};

const noTransaction = /^\s*--\s*orf-no-transaction\s*$/im;
// Match a top-level statement after any leading comments, not SQL in a DO block.
const addEnumValue = /^(?:(?:--[^\r\n]*|\/\*[\s\S]*?\*\/)\s*)*alter\s+type\s+[^;]+?\s+add\s+value\b(\s+if\s+not\s+exists\b)?/i;

export async function runMigration(pool: { connect(): Promise<MigrationClient> }, migration: MigrationMeta) {
  // Drizzle splits at statement-breakpoint. Keep enum additions separate from migrations using them.
  const statements = migration.sql.map((sql) => sql.trim()).filter(Boolean);
  const transactional = !statements.some((sql) => noTransaction.test(sql) || addEnumValue.test(sql));
  const client = await pool.connect();
  let discard = false;
  try {
    if (transactional) await client.query("BEGIN");
    for (const sql of statements) {
      // Autocommit may have succeeded before the migration journal was written.
      await client.query(sql.replace(addEnumValue, (prefix, guard) => guard ? prefix : prefix + " IF NOT EXISTS"));
    }
    await client.query('insert into "__drizzle_migrations" (hash, created_at) values ($1, $2)', [
      migration.hash,
      migration.folderMillis,
    ]);
    if (transactional) await client.query("COMMIT");
  } catch (error) {
    if (transactional) {
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        discard = true;
        throw new AggregateError([error, rollbackError], "Migration and rollback both failed", { cause: error });
      }
    }
    throw error;
  } finally {
    client.release(discard);
  }
}
