import type { AppNotification } from "@orf/contracts/types/orf";
import type { PoolClient } from "pg";
import { pool } from "../../db/client";
import { withPgTransaction } from "../../db/unitOfWork";
import { publishRealtimeNotification } from "../../realtime/realtimeEventBus";
import { makeId, nowIso } from "../../repositories/chatRepositoryModel";
import {
  notificationChatDeliveryId,
  notificationMetadataWithSystemReference,
  resolveNotificationRecipients,
  type NotificationEventInput,
  type NotificationRecipientFact,
} from "./eventModel";
import {
  e2eNotificationActorNameSqlPattern,
  e2eNotificationRecipientVisibilitySql,
  isE2eNotificationActorName,
  isE2eNotificationIsolationEnabled,
  normalizedE2eNotificationViewerEmails,
} from "./isolationPolicy";
import { notificationResourceVisibleSql } from "./resourceAccess";
import {
  isPgUniqueViolation,
  normalizeSourceEventKey,
  toNotification,
  type NotificationEventRow,
  type NotificationReceiptRow,
} from "./shared";

export type { NotificationEventInput } from "./eventModel";

async function findNotificationEventIdBySourceEventKey(input: { sourceEventKey: string; teamId: string }) {
  const { rows } = await pool.query<{ id: string }>(
    `
      SELECT id
      FROM notification_events
      WHERE team_id = $1
        AND source_event_key = $2
      ORDER BY created_at ASC, id ASC
      LIMIT 1
    `,
    [input.teamId, input.sourceEventKey],
  );
  return rows[0]?.id ?? null;
}

async function loadNotificationActorIsolationName(
  client: PoolClient,
  input: { actorName: string; actorUserId?: string | null },
) {
  const actorUserId = input.actorUserId?.trim();
  if (!actorUserId) return input.actorName;
  const { rows } = await client.query<{ name: string }>("SELECT name FROM users WHERE id = $1 LIMIT 1", [actorUserId]);
  return rows[0]?.name?.trim() || input.actorName;
}

type ReceiptListener = (client: PoolClient, receipt: {
  teamId: string;
  targetId: string;
  userId: string;
  actorUserId: string | null;
  kind: string;
  deliveredAt: Date;
  deliveryClass: string;
  attentionLevel: string;
}) => Promise<void>;

const receiptListeners = new Map<string, ReceiptListener>();

export function registerReceiptListener(targetType: string, listener: ReceiptListener) {
  if (receiptListeners.has(targetType)) throw new Error(`Duplicate receipt listener for ${targetType}`);
  receiptListeners.set(targetType, listener);
}

async function insertNotificationEvent(
  client: PoolClient,
  input: NotificationEventInput,
  eventId: string,
  createdAt: string,
  recipients: NotificationRecipientFact[],
) {
  const actorName = input.actorName.trim();
  const actorIsolationName = await loadNotificationActorIsolationName(client, {
    actorName,
    actorUserId: input.actorUserId,
  });
  const isolatedE2eActor = isE2eNotificationIsolationEnabled() && isE2eNotificationActorName(actorIsolationName);
  await client.query(
    `
      INSERT INTO notification_events (
        id, team_id, stream, actor_user_id, actor_name, kind, title, body,
        target_type, target_id, target_href, reply_target_type, reply_target_id,
        source_event_key, created_at, metadata
      )
      VALUES ($1, $2, $3::notification_stream, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb)
    `,
    [
      eventId,
      input.teamId,
      input.stream,
      input.actorUserId?.trim() || null,
      actorName,
      input.kind,
      input.title.trim(),
      input.body.trim(),
      input.targetType,
      input.targetId,
      input.targetHref,
      input.replyTargetType ?? null,
      input.replyTargetId ?? null,
      normalizeSourceEventKey(input.sourceEventKey),
      createdAt,
      JSON.stringify(notificationMetadataWithSystemReference(input.metadata, input.systemReference)),
    ],
  );

  if (recipients.length > 0) {
    const receiptRows = await client.query<NotificationReceiptRow>(
      `
        WITH input_recipients AS (
          SELECT *
          FROM unnest($3::uuid[], $4::timestamptz[], $5::text[], $6::text[], $7::text[]) AS item(user_id, read_at, recipient_reasons, delivery_class, attention_level)
        )
        INSERT INTO notification_receipts (
          event_id, recipient_user_id, read_at, delivered_at,
          recipient_reasons, delivery_class, attention_level
        )
        SELECT
          $1,
          u.id,
          input_recipients.read_at,
          $8,
          input_recipients.recipient_reasons::jsonb,
          input_recipients.delivery_class,
          input_recipients.attention_level
        FROM input_recipients
        INNER JOIN users u ON u.id = input_recipients.user_id
        INNER JOIN team_members tm ON tm.user_id = u.id AND tm.team_id = $2
        WHERE COALESCE(u.status, 'active') = 'active'
          AND ${e2eNotificationRecipientVisibilitySql({
            actorNamePatternParam: "$10",
            actorNameSql: "$9::text",
            recipientEmailSql: "u.email",
            recipientNameSql: "u.name",
            viewerEmailsParam: "$11",
          })}
        ON CONFLICT (event_id, recipient_user_id) DO NOTHING
        RETURNING recipient_user_id::text, read_at, delivered_at
      `,
      [
        eventId,
        input.teamId,
        recipients.map((recipient) => recipient.userId),
        recipients.map((recipient) => recipient.readAt),
        recipients.map((recipient) => JSON.stringify(recipient.reasons)),
        recipients.map((recipient) => recipient.deliveryClass),
        recipients.map((recipient) => recipient.attentionLevel),
        createdAt,
        actorIsolationName,
        e2eNotificationActorNameSqlPattern(),
        normalizedE2eNotificationViewerEmails(),
      ],
    );

    // Observe only receipts actually inserted, in the same transaction as their outbox.
    const target = input.targetType === "comment" ? input.metadata : input;
    const listener = target?.targetType && receiptListeners.get(target.targetType);
    if (listener && target?.targetId && receiptRows.rows.length) {
      const facts = new Map(recipients.map(fact => [fact.userId, fact]));
      for (const row of receiptRows.rows.sort((a, b) => a.recipient_user_id.localeCompare(b.recipient_user_id))) {
        const recipient = facts.get(row.recipient_user_id)!;
        await listener(client, {
          teamId: input.teamId, targetId: target.targetId, userId: recipient.userId,
          actorUserId: input.actorUserId ?? null, kind: input.kind, deliveredAt: new Date(row.delivered_at),
          deliveryClass: recipient.deliveryClass, attentionLevel: recipient.attentionLevel,
        });
      }
    }

    if ((input.stream === "personalNotification" || isolatedE2eActor) && receiptRows.rows.length > 0) {
      await client.query(
        `
          WITH input_deliveries AS (
            SELECT *
            FROM unnest($2::text[], $3::uuid[]) AS item(id, recipient_user_id)
          )
          INSERT INTO notification_deliveries (
            id, event_id, recipient_user_id, channel, status, attempts,
            created_at, updated_at
          )
          SELECT id, $1, recipient_user_id, 'chat', 'pending', 0, $4, $4
          FROM input_deliveries
          ON CONFLICT DO NOTHING
        `,
        [
          eventId,
          receiptRows.rows.map((row) => notificationChatDeliveryId(eventId, row.recipient_user_id)),
          receiptRows.rows.map((row) => row.recipient_user_id),
          createdAt,
        ],
      );
    }
  }

  if (input.stream === "teamAnnouncement" && !isolatedE2eActor) {
    await client.query(
      `
        INSERT INTO notification_deliveries (
          id, event_id, recipient_user_id, channel, status, attempts,
          created_at, updated_at
        )
        VALUES ($1, $2, null, 'chat', 'pending', 0, $3, $3)
        ON CONFLICT DO NOTHING
      `,
      [notificationChatDeliveryId(eventId), eventId, createdAt],
    );
  }
}

/**
 * Persist the event, receipts and delivery outbox in the caller's transaction.
 * The caller commits before publishing realtime events or delivering chat messages.
 */
export async function enqueueNotificationEvent(client: PoolClient, input: NotificationEventInput): Promise<string | null> {
  const createdAt = nowIso();
  const recipients = resolveNotificationRecipients({
    actorUserId: input.actorUserId,
    createdAt,
    recipientFacts: input.recipientFacts,
    recipientUserIds: input.recipientUserIds,
    stream: input.stream,
  });
  if (input.stream === "personalNotification" && recipients.length === 0) return null;
  const eventId = makeId("nevt");
  await insertNotificationEvent(client, input, eventId, createdAt, recipients);
  return eventId;
}

async function listNotificationsForEvent(eventId: string): Promise<AppNotification[]> {
  const { rows } = await pool.query<NotificationEventRow>(
    `
      SELECT
        e.id,
        e.team_id,
        e.stream,
        e.actor_user_id::text,
        e.actor_name,
        actor.avatar_object_key AS actor_avatar_object_key,
        actor.avatar_updated_at AS actor_avatar_updated_at,
        e.kind,
        e.title,
        e.body,
        e.target_type,
        e.target_id,
        e.target_href,
        e.reply_target_type,
        e.reply_target_id,
        e.created_at,
        e.metadata,
        r.recipient_user_id::text,
        r.recipient_reasons,
        r.delivery_class,
        r.attention_level,
        r.read_at,
        r.delivered_at
      FROM notification_events e
      INNER JOIN notification_receipts r ON r.event_id = e.id
      LEFT JOIN users actor ON actor.id = e.actor_user_id
      WHERE e.id = $1
        AND ${notificationResourceVisibleSql("e", "r.recipient_user_id")}
      ORDER BY r.delivered_at DESC, r.recipient_user_id
    `,
    [eventId],
  );
  return rows.map(toNotification);
}

export async function publishCommittedNotificationEvent(teamId: string, eventId: string): Promise<AppNotification[]> {
  const notifications = await listNotificationsForEvent(eventId);
  for (const notification of notifications) {
    publishRealtimeNotification(teamId, notification);
  }
  return notifications;
}

export async function createNotificationEvent(input: NotificationEventInput): Promise<AppNotification[]> {
  const createdAt = nowIso();
  const sourceEventKey = normalizeSourceEventKey(input.sourceEventKey);
  if (sourceEventKey) {
    const existingEventId = await findNotificationEventIdBySourceEventKey({
      sourceEventKey,
      teamId: input.teamId,
    });
    if (existingEventId) {
      return listNotificationsForEvent(existingEventId);
    }
  }

  const recipients = resolveNotificationRecipients({
    actorUserId: input.actorUserId,
    createdAt,
    recipientFacts: input.recipientFacts,
    recipientUserIds: input.recipientUserIds,
    stream: input.stream,
  });
  if (input.stream === "personalNotification" && recipients.length === 0) {
    return [];
  }

  const eventId = makeId("nevt");
  try {
    await withPgTransaction(async (client) => {
      await insertNotificationEvent(client, { ...input, sourceEventKey }, eventId, createdAt, recipients);
    });
  } catch (error) {
    if (sourceEventKey && isPgUniqueViolation(error)) {
      const existingEventId = await findNotificationEventIdBySourceEventKey({
        sourceEventKey,
        teamId: input.teamId,
      });
      if (existingEventId) {
        return listNotificationsForEvent(existingEventId);
      }
    }
    throw error;
  }
  return publishCommittedNotificationEvent(input.teamId, eventId);
}

export async function getActiveAdminNotificationRecipients(teamId: string, client: Pick<PoolClient, "query"> = pool): Promise<string[]> {
  const { rows } = await client.query<{ id: string }>(
    `
      SELECT u.id
      FROM team_members tm
      INNER JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = $1
        AND tm.role = 'admin'
        AND COALESCE(u.status, 'active') = 'active'
    `,
    [teamId],
  );
  return rows.map((row) => row.id);
}

export async function getActiveTeamNotificationRecipients(teamId: string): Promise<string[]> {
  const { rows } = await pool.query<{ id: string }>(
    `
      SELECT u.id
      FROM team_members tm
      INNER JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = $1
        AND COALESCE(u.status, 'active') = 'active'
    `,
    [teamId],
  );
  return rows.map((row) => row.id);
}

export async function getActiveMemberNotificationRecipientsByIds(teamId: string, userIds: string[]): Promise<string[]> {
  const ids = Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)));
  if (ids.length === 0) return [];
  const { rows } = await pool.query<{ id: string }>(
    `
      SELECT u.id
      FROM team_members tm
      INNER JOIN users u ON u.id = tm.user_id
      WHERE tm.team_id = $1
        AND COALESCE(u.status, 'active') = 'active'
        AND u.id = ANY($2::uuid[])
    `,
    [teamId, ids],
  );
  return rows.map((row) => row.id);
}
