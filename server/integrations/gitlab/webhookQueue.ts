import { randomUUID } from "node:crypto";
import type { FastifyBaseLogger } from "fastify";
import { and, eq, lt, sql } from "drizzle-orm";
import { db } from "../../db/client";
import { gitlabWebhookDeliveries } from "../../db/schema";

const MAX_WEBHOOK_ATTEMPTS = 10;
const LEASE_SECONDS = 120;
const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

const SAFE_HEADER_NAMES = new Set([
  "x-gitlab-event",
  "x-gitlab-event-uuid",
  "x-gitlab-instance",
  "x-gitlab-webhook-uuid",
  "webhook-id",
  "webhook-timestamp",
]);

type StoredWebhookDeliveryPayload = {
  headers: Record<string, string>;
  payload: unknown;
};

type QueuedGitLabWebhookDelivery = {
  id: string;
  eventKind: string;
  instanceKey: string;
  headers: Record<string, string>;
  payload: unknown;
  attempts: number;
};

function sanitizeWebhookHeaders(
  headers: Record<string, string | string[] | number | undefined> | undefined,
): Record<string, string> {
  const safe: Record<string, string> = {};
  if (!headers) return safe;
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (!SAFE_HEADER_NAMES.has(lower)) continue;
    if (Array.isArray(value)) {
      const first = value[0]?.trim();
      if (first) safe[lower] = first;
    } else if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) safe[lower] = trimmed;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      safe[lower] = String(value);
    }
  }
  return safe;
}

function deriveDeliveryKey(headers: Record<string, string>): string | null {
  const candidate = headers["webhook-id"] || headers["x-gitlab-event-uuid"] || "";
  return candidate ? candidate.slice(0, 200) : null;
}

function deriveEventKind(headers: Record<string, string>, payload: unknown): string {
  if (headers["x-gitlab-event"]) return headers["x-gitlab-event"].slice(0, 120);
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Record<string, unknown>;
    if (typeof obj.object_kind === "string" && obj.object_kind.trim()) {
      return obj.object_kind.trim().slice(0, 120);
    }
    if (typeof obj.event_type === "string" && obj.event_type.trim()) {
      return obj.event_type.trim().slice(0, 120);
    }
  }
  return "unknown";
}

function retryBackoffMs(attempts: number) {
  return Math.min(300_000, 5_000 * Math.pow(2, Math.max(0, attempts - 1)));
}

export async function enqueueGitLabWebhookDelivery(input: {
  instanceKey: string;
  headers?: Record<string, string | string[] | number | undefined>;
  payload: unknown;
}): Promise<{ id: string | null; deduplicated: boolean }> {
  const safeHeaders = sanitizeWebhookHeaders(input.headers);
  const deliveryKey = deriveDeliveryKey(safeHeaders);
  const eventKind = deriveEventKind(safeHeaders, input.payload);
  const now = new Date().toISOString();
  const id = `glwh_${randomUUID()}`;
  const stored: StoredWebhookDeliveryPayload = {
    headers: safeHeaders,
    payload: input.payload,
  };

  const inserted = await db
    .insert(gitlabWebhookDeliveries)
    .values({
      id,
      deliveryKey,
      eventKind,
      instanceKey: input.instanceKey,
      payload: stored,
      status: "pending",
      attempts: 0,
      nextAttemptAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: gitlabWebhookDeliveries.deliveryKey })
    .returning({ id: gitlabWebhookDeliveries.id });

  if (inserted.length === 0) {
    return { id: null, deduplicated: true };
  }
  return { id: inserted[0]!.id, deduplicated: false };
}

export function createGitLabWebhookQueueWorker(input: {
  processDelivery: (delivery: QueuedGitLabWebhookDelivery) => Promise<void>;
  log?: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
  concurrency?: number;
}) {
  const concurrency = Math.max(1, Math.min(16, input.concurrency ?? 4));
  let draining = false;
  let drainRequested = false;
  let stopped = false;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let lastCleanupAt = 0;

  async function claimBatch(): Promise<QueuedGitLabWebhookDelivery[]> {
    const result = await db.execute(sql`
      WITH expired AS (
        UPDATE gitlab_webhook_deliveries
        SET status = 'failed', lease_until = NULL, updated_at = now(),
            last_error = 'Final delivery lease expired'
        WHERE status = 'processing' AND attempts >= ${MAX_WEBHOOK_ATTEMPTS} AND lease_until <= now()
      ), candidates AS (
        SELECT id
        FROM gitlab_webhook_deliveries
        WHERE (
          status = 'pending'
          OR (status = 'failed' AND attempts < ${MAX_WEBHOOK_ATTEMPTS} AND next_attempt_at <= now())
          OR (status = 'processing' AND lease_until IS NOT NULL AND lease_until <= now() AND attempts < ${MAX_WEBHOOK_ATTEMPTS})
        )
        ORDER BY next_attempt_at ASC, created_at ASC
        LIMIT ${concurrency}
        FOR UPDATE SKIP LOCKED
      )
      UPDATE gitlab_webhook_deliveries d
      SET
        status = 'processing',
        attempts = d.attempts + 1,
        lease_until = now() + (${LEASE_SECONDS} * interval '1 second'),
        updated_at = now()
      FROM candidates
      WHERE d.id = candidates.id
      RETURNING d.id, d.event_kind, d.instance_key, d.payload, d.attempts
    `);

    const rows = (result as { rows?: Array<Record<string, unknown>> }).rows ?? [];
    return rows.map((row) => {
      const stored = (row.payload && typeof row.payload === "object"
        ? (row.payload as StoredWebhookDeliveryPayload)
        : { headers: {}, payload: null });
      return {
        id: String(row.id),
        eventKind: String(row.event_kind ?? "unknown"),
        instanceKey: String(row.instance_key ?? ""),
        headers: stored.headers && typeof stored.headers === "object" ? stored.headers : {},
        payload: stored.payload,
        attempts: Number(row.attempts ?? 1),
      };
    });
  }

  async function finishDelivery(delivery: QueuedGitLabWebhookDelivery, failure: string | null) {
    await db.update(gitlabWebhookDeliveries)
      .set({
        status: failure === null ? "done" : "failed",
        leaseUntil: null,
        lastError: failure?.slice(0, 1000) ?? null,
        nextAttemptAt: failure === null ? undefined : new Date(Date.now() + retryBackoffMs(delivery.attempts)).toISOString(),
        updatedAt: new Date().toISOString(),
      })
      .where(and(
        eq(gitlabWebhookDeliveries.id, delivery.id),
        eq(gitlabWebhookDeliveries.status, "processing"),
        eq(gitlabWebhookDeliveries.attempts, delivery.attempts),
      ));
  }

  async function pruneOldDoneRows() {
    const nowMs = Date.now();
    if (nowMs - lastCleanupAt < CLEANUP_INTERVAL_MS) return;
    lastCleanupAt = nowMs;
    const cutoff = new Date(nowMs - RETENTION_MS).toISOString();
    await db
      .delete(gitlabWebhookDeliveries)
      .where(and(
        eq(gitlabWebhookDeliveries.status, "done"),
        lt(gitlabWebhookDeliveries.updatedAt, cutoff),
      ));
  }

  async function drainOnce() {
    for (let round = 0; round < 50 && !stopped; round += 1) {
      const batch = await claimBatch();
      if (batch.length === 0) break;
      await Promise.all(batch.map(async (delivery) => {
        let failure: string | null = null;
        try {
          await input.processDelivery(delivery);
        } catch (error) {
          input.log?.warn(
            { err: error, deliveryId: delivery.id, eventKind: delivery.eventKind, attempts: delivery.attempts },
            "GitLab async webhook delivery failed",
          );
          failure = error instanceof Error ? error.message : String(error);
        }
        await finishDelivery(delivery, failure);
      }));
    }
    await pruneOldDoneRows().catch((error) => {
      input.log?.warn({ err: error }, "Failed to prune completed GitLab webhook deliveries");
    });
  }

  async function runDrainLoop() {
    if (draining || stopped) {
      drainRequested = true;
      return;
    }
    draining = true;
    try {
      do {
        drainRequested = false;
        await drainOnce();
      } while (drainRequested && !stopped);
    } catch (error) {
      input.log?.error({ err: error }, "GitLab webhook queue worker failed");
    } finally {
      draining = false;
    }
  }

  function wake() {
    if (stopped || wakeTimer) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      void runDrainLoop();
    }, 10);
  }

  return {
    async enqueueAndWake(params: {
      instanceKey: string;
      headers?: Record<string, string | string[] | number | undefined>;
      payload: unknown;
    }) {
      const result = await enqueueGitLabWebhookDelivery(params);
      if (!result.deduplicated) {
        wake();
      }
      return result;
    },
    drainOnce,
    wake,
    start() {
      stopped = false;
      void runDrainLoop();
      pollTimer = setInterval(() => {
        void runDrainLoop();
      }, 5_000);
      return async () => {
        stopped = true;
        if (wakeTimer) {
          clearTimeout(wakeTimer);
          wakeTimer = null;
        }
        if (pollTimer) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      };
    },
  };
}
