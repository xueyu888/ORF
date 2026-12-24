import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool, PoolClient } from "pg";
import { pool as defaultPool } from "./client";
import * as hostSchema from "./schema";

type UnitOfWorkClient = Pick<NodePgDatabase<any>, "delete" | "insert" | "select" | "update">;

export type PgTransactionPool = Pick<Pool, "connect">;
export type DrizzleHostDatabase = NodePgDatabase<typeof hostSchema>;

export type PgTransactionControls = {
  /** Mark the current transaction to roll back cleanly when the callback returns without throwing. */
  rollback(): void;
};

export type DrizzleAndPgTransactionContext = {
  readonly client: PoolClient;
  readonly db: DrizzleHostDatabase;
  readonly rollback: () => void;
  readonly token: OrfUnitOfWorkToken;
};

const clients = new WeakMap<object, UnitOfWorkClient>();

export function registerUnitOfWork(client: UnitOfWorkClient): OrfUnitOfWorkToken {
  const token = {} as OrfUnitOfWorkToken;
  clients.set(token, client);
  return token;
}

export function resolveUnitOfWork(token: OrfUnitOfWorkToken): UnitOfWorkClient {
  const client = clients.get(token);
  if (!client) throw new Error("Unit of work is no longer active");
  return client;
}

export function releaseUnitOfWork(token: OrfUnitOfWorkToken) {
  clients.delete(token);
}

/**
 * Run a raw `pg` `PoolClient` transaction with automatic BEGIN / COMMIT / ROLLBACK / release.
 * Call `controls.rollback()` if returning a non-throwing early outcome that must not commit.
 */
export async function withPgTransaction<T>(
  run: (client: PoolClient, controls: PgTransactionControls) => Promise<T>,
  options: { pool?: PgTransactionPool } = {},
): Promise<T> {
  const client = await (options.pool ?? defaultPool).connect();
  let rolledBack = false;
  const controls: PgTransactionControls = {
    rollback() {
      rolledBack = true;
    },
  };

  try {
    await client.query("BEGIN");
    const result = await run(client, controls);
    if (rolledBack) {
      await client.query("ROLLBACK");
    } else {
      await client.query("COMMIT");
    }
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Run a single PostgreSQL transaction exposing BOTH a Drizzle database bound to the same
 * `PoolClient` (with an active `OrfUnitOfWorkToken`) AND the raw `PoolClient` for outbox writes.
 */
export async function withDrizzleAndPgTransaction<T>(
  run: (tx: DrizzleAndPgTransactionContext) => Promise<T>,
  options: { pool?: PgTransactionPool } = {},
): Promise<T> {
  return withPgTransaction(async (client, controls) => {
    const db = drizzle(client, { schema: hostSchema });
    const token = registerUnitOfWork(db);
    try {
      return await run({
        client,
        db,
        rollback: controls.rollback,
        token,
      });
    } finally {
      releaseUnitOfWork(token);
    }
  }, options);
}
