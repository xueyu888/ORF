import type { FastifyBaseLogger } from "fastify";
import { isLegacyNotification } from "@orf/contracts/types/orf";
import {
  ensureNotificationChatProjectionActor,
  ensureNotificationChatProjectionChannel,
  findExistingNotificationChatProjectionMessage,
  sendNotificationChatProjectionMessage,
} from "../../chat/notificationChatProjectionRepository";
import { pool } from "../../db/client";
import { env } from "../../env";
import { nowIso } from "../../repositories/chatRepositoryModel";
import {
  buildNotificationSystemMetadata,
  formatNotificationChatBody,
  type NotificationMetadataInput,
} from "./eventModel";
import {
  iso,
  notificationRecipientReasons,
  type NotificationChatDeliveryEvent,
} from "./shared";

export type { NotificationChatDeliveryEvent } from "./shared";

const DELIVERY_RETRY_BASE_MS = 60_000;
const DELIVERY_RETRY_MAX_MS = 30 * 60_000;

let schedulerStarted = false;

function deliveryErrorText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

function nextDeliveryRetryAt(attempts: number) {
  const delayMs = Math.min(DELIVERY_RETRY_MAX_MS, Math.max(DELIVERY_RETRY_BASE_MS, attempts * DELIVERY_RETRY_BASE_MS));
  return new Date(Date.now() + delayMs).toISOString();
}

export async function listNotificationChatDeliveryIdsForEvent(eventId: string) {
  const { rows } = await pool.query<{ id: string }>(
    `
      SELECT id
      FROM notification_deliveries
      WHERE event_id = $1
        AND channel = 'chat'
        AND status <> 'delivered'
        AND next_attempt_at IS DISTINCT FROM 'infinity'::timestamptz
      ORDER BY created_at ASC, id ASC
    `,
    [eventId],
  );
  return rows.map((row) => row.id);
}

export async function listPendingNotificationChatDeliveryIds(limit = 50) {
  const { rows } = await pool.query<{ id: string }>(
    `
      SELECT id
      FROM notification_deliveries
      WHERE channel = 'chat'
        AND status IN ('pending', 'failed')
        AND (next_attempt_at IS NULL OR next_attempt_at <= now())
      ORDER BY created_at ASC, id ASC
      LIMIT $1
    `,
    [Math.max(1, Math.min(200, limit))],
  );
  return rows.map((row) => row.id);
}

export async function loadNotificationChatDelivery(deliveryId: string): Promise<NotificationChatDeliveryEvent | null> {
  const { rows } = await pool.query<NotificationChatDeliveryEvent>(
    `
      SELECT
        d.id AS delivery_id,
        d.destination_id AS delivery_destination_id,
        d.recipient_user_id::text AS delivery_recipient_user_id,
        d.status AS delivery_status,
        d.attempts,
        e.id AS event_id,
        e.team_id,
        e.stream,
        e.actor_user_id::text,
        e.actor_name,
        e.kind,
        e.title,
        e.body,
        e.target_type,
        e.target_id,
        e.target_href,
        e.reply_target_type,
        e.reply_target_id,
        e.created_at AS event_created_at,
        e.metadata,
        r.recipient_reasons,
        r.delivery_class,
        r.attention_level
      FROM notification_deliveries d
      INNER JOIN notification_events e ON e.id = d.event_id
      LEFT JOIN notification_receipts r ON r.event_id = e.id
        AND d.recipient_user_id IS NOT NULL
        AND r.recipient_user_id = d.recipient_user_id
      WHERE d.id = $1
        AND d.channel = 'chat'
      LIMIT 1
    `,
    [deliveryId],
  );
  return rows[0] ?? null;
}

export async function markNotificationChatDeliveryDelivered(input: {
  channelId: string;
  deliveredAt: string;
  deliveryId: string;
  messageId: string;
}) {
  await pool.query(
    `
      UPDATE notification_deliveries
      SET status = 'delivered',
          destination_id = $2,
          message_id = $3,
          attempts = attempts + 1,
          last_error = null,
          next_attempt_at = null,
          delivered_at = $4,
          updated_at = $4
      WHERE id = $1
    `,
    [input.deliveryId, input.channelId, input.messageId, input.deliveredAt],
  );
}

export async function markNotificationChatDeliveryFailed(input: { attempts: number; deliveryId: string; error: unknown }) {
  const now = nowIso();
  await pool.query(
    `
      UPDATE notification_deliveries
      SET status = 'failed',
          attempts = attempts + 1,
          last_error = $2,
          next_attempt_at = $3,
          updated_at = $4
      WHERE id = $1
    `,
    [input.deliveryId, deliveryErrorText(input.error), nextDeliveryRetryAt(input.attempts + 1), now],
  );
}

function metadataInputFromDelivery(row: NotificationChatDeliveryEvent): NotificationMetadataInput {
  return {
    actorName: row.actor_name,
    actorUserId: row.actor_user_id,
    attentionLevel: row.attention_level ?? "normal",
    body: row.body,
    deliveryClass: row.delivery_class ?? "ordinary",
    kind: row.kind,
    metadata: row.metadata ?? {},
    recipientReasons: notificationRecipientReasons(row.recipient_reasons),
    replyTargetId: row.reply_target_id,
    replyTargetType: row.reply_target_type,
    stream: row.stream,
    targetHref: row.target_href,
    targetId: row.target_id,
    targetType: row.target_type,
    title: row.title,
  };
}

async function deliverNotificationChatDelivery(deliveryId: string): Promise<"delivered" | "failed" | "skipped"> {
  const row = await loadNotificationChatDelivery(deliveryId);
  if (!row || row.delivery_status === "delivered") return "skipped";
  const metadataInput = metadataInputFromDelivery(row);
  if (isLegacyNotification(metadataInput)) {
    // The historical outbox has no cancelled state. Keep the receipt and stop retrying.
    await pool.query(`
      UPDATE notification_deliveries
      SET status = 'failed', next_attempt_at = 'infinity', last_error = '旧目标与结算体系已退役', updated_at = now()
      WHERE id = $1 AND status <> 'delivered'
    `, [deliveryId]);
    return "skipped";
  }
  try {
    const existing = await findExistingNotificationChatProjectionMessage({
      destinationId: row.delivery_destination_id,
      eventId: row.event_id,
      recipientUserId: row.delivery_recipient_user_id,
      teamId: row.team_id,
    });
    if (existing) {
      await markNotificationChatDeliveryDelivered({
        channelId: existing.channel_id,
        deliveredAt: iso(existing.created_at) ?? nowIso(),
        deliveryId,
        messageId: existing.id,
      });
      return "delivered";
    }

    const actor = await ensureNotificationChatProjectionActor(row.team_id);
    const channelId = await ensureNotificationChatProjectionChannel({
      actor,
      destinationId: row.delivery_destination_id,
      recipientUserId: row.delivery_recipient_user_id,
      stream: row.stream,
      teamId: row.team_id,
    });
    if (!channelId) {
      throw new Error("Notification chat delivery has no active destination channel");
    }

    const message = await sendNotificationChatProjectionMessage({
      actor,
      body: formatNotificationChatBody(metadataInput),
      channelId,
      createdAt: iso(row.event_created_at) ?? nowIso(),
      systemMetadata: buildNotificationSystemMetadata(metadataInput, row.event_id, row.delivery_recipient_user_id),
    });

    await markNotificationChatDeliveryDelivered({
      channelId,
      deliveredAt: message.createdAt,
      deliveryId,
      messageId: message.id,
    });
    return "delivered";
  } catch (error) {
    await markNotificationChatDeliveryFailed({ attempts: row.attempts, deliveryId, error }).catch(() => undefined);
    return "failed";
  }
}

export async function flushNotificationChatDeliveriesForEvent(eventId: string) {
  const deliveryIds = await listNotificationChatDeliveryIdsForEvent(eventId);
  for (const deliveryId of deliveryIds) {
    await deliverNotificationChatDelivery(deliveryId);
  }
}

export async function flushPendingNotificationChatDeliveries(limit = 50) {
  const deliveryIds = await listPendingNotificationChatDeliveryIds(limit);
  let delivered = 0;
  let failed = 0;
  for (const deliveryId of deliveryIds) {
    const result = await deliverNotificationChatDelivery(deliveryId);
    if (result === "delivered") delivered += 1;
    if (result === "failed") failed += 1;
  }
  return { attempted: deliveryIds.length, delivered, failed };
}

export function startNotificationDeliveryScheduler(log: FastifyBaseLogger) {
  if (schedulerStarted) {
    return () => undefined;
  }

  schedulerStarted = true;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const result = await flushPendingNotificationChatDeliveries();
      if (result.attempted > 0) {
        log.info(result, "Flushed ORF notification chat delivery outbox");
      }
    } catch (error) {
      log.warn({ error }, "ORF notification chat delivery outbox flush failed");
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), env.ORF_NOTIFICATION_DELIVERY_RETRY_INTERVAL_MS);
  return () => {
    clearInterval(timer);
    schedulerStarted = false;
  };
}
