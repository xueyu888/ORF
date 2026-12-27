import type { AppNotification, NotificationStream } from "@orf/contracts/types/orf";
import type { PoolClient } from "pg";
import { pool } from "../../db/client";
import { nowIso } from "../../repositories/chatRepositoryModel";
import type { RuntimeScope } from "../../repositories/runtimeScope";
import { runtimeScopeStorageId } from "../../repositories/runtimeScope";
import {
  e2eNotificationActorNameSqlPattern,
  e2eNotificationRecipientVisibilitySql,
  normalizedE2eNotificationViewerEmails,
} from "./isolationPolicy";
import { notificationResourceVisibleSql } from "./resourceAccess";
import { toNotification, type NotificationEventRow } from "./shared";

async function notificationReceiptProjection(input: { notificationId: string; userId: string; scope: RuntimeScope }) {
  const teamId = runtimeScopeStorageId(input.scope);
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
      INNER JOIN notification_receipts r ON r.event_id = e.id AND r.recipient_user_id = $2
      LEFT JOIN users actor ON actor.id = e.actor_user_id
      INNER JOIN users recipient ON recipient.id = r.recipient_user_id
      WHERE e.team_id = $1
        AND ${notificationResourceVisibleSql("e", "r.recipient_user_id")}
        AND ${e2eNotificationRecipientVisibilitySql({
          actorNamePatternParam: "$4",
          actorNameSql: "coalesce(actor.name, e.actor_name)",
          recipientEmailSql: "recipient.email",
          recipientNameSql: "recipient.name",
          viewerEmailsParam: "$5",
        })}
        AND e.id = $3
      LIMIT 1
    `,
    [
      teamId,
      input.userId,
      input.notificationId,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  return rows[0] ?? null;
}

export async function listNotificationsForUser(userId: string, scope: RuntimeScope, limit = 50): Promise<AppNotification[]> {
  const teamId = runtimeScopeStorageId(scope);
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
      INNER JOIN notification_receipts r ON r.event_id = e.id AND r.recipient_user_id = $2
      LEFT JOIN users actor ON actor.id = e.actor_user_id
      INNER JOIN users recipient ON recipient.id = r.recipient_user_id
      WHERE e.team_id = $1
        AND ${notificationResourceVisibleSql("e", "r.recipient_user_id")}
        AND ${e2eNotificationRecipientVisibilitySql({
          actorNamePatternParam: "$4",
          actorNameSql: "coalesce(actor.name, e.actor_name)",
          recipientEmailSql: "recipient.email",
          recipientNameSql: "recipient.name",
          viewerEmailsParam: "$5",
        })}
      ORDER BY r.delivered_at DESC, e.created_at DESC, e.id DESC
      LIMIT $3
    `,
    [
      teamId,
      userId,
      Math.max(1, Math.min(100, limit)),
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  return rows.map(toNotification);
}

export async function getUnreadNotificationCount(userId: string, scope: RuntimeScope): Promise<number> {
  const teamId = runtimeScopeStorageId(scope);
  const { rows } = await pool.query<{ count: number }>(
    `
      SELECT count(*)::int AS count
      FROM notification_receipts r
      INNER JOIN notification_events e ON e.id = r.event_id
      LEFT JOIN users actor ON actor.id = e.actor_user_id
      INNER JOIN users recipient ON recipient.id = r.recipient_user_id
      WHERE e.team_id = $1
        AND ${notificationResourceVisibleSql("e", "r.recipient_user_id")}
        AND r.recipient_user_id = $2
        AND r.read_at IS NULL
        AND ${e2eNotificationRecipientVisibilitySql({
          actorNamePatternParam: "$3",
          actorNameSql: "coalesce(actor.name, e.actor_name)",
          recipientEmailSql: "recipient.email",
          recipientNameSql: "recipient.name",
          viewerEmailsParam: "$4",
        })}
    `,
    [teamId, userId, e2eNotificationActorNameSqlPattern(), normalizedE2eNotificationViewerEmails()],
  );
  return Number(rows[0]?.count ?? 0);
}

export async function markNotificationRead(notificationId: string, userId: string, scope: RuntimeScope): Promise<AppNotification | null> {
  const row = await notificationReceiptProjection({ notificationId, scope, userId });
  if (!row) return null;
  const readAt = nowIso();
  await pool.query(
    `
      UPDATE notification_receipts
      SET read_at = $3
      WHERE event_id = $1
        AND recipient_user_id = $2
    `,
    [row.id, userId, readAt],
  );
  return toNotification({ ...row, read_at: readAt });
}

export async function markNotificationUnread(notificationId: string, userId: string, scope: RuntimeScope): Promise<AppNotification | null> {
  const row = await notificationReceiptProjection({ notificationId, scope, userId });
  if (!row) return null;
  await pool.query(
    `
      UPDATE notification_receipts
      SET read_at = null
      WHERE event_id = $1
        AND recipient_user_id = $2
    `,
    [row.id, userId],
  );
  return toNotification({ ...row, read_at: null });
}

export async function markAllNotificationsRead(userId: string, scope: RuntimeScope, stream?: NotificationStream): Promise<number> {
  const teamId = runtimeScopeStorageId(scope);
  const readAt = nowIso();
  const { rows } = await pool.query<{ count: number }>(
    `
      WITH updated AS (
        UPDATE notification_receipts r
        SET read_at = $3
        FROM notification_events e
        LEFT JOIN users actor ON actor.id = e.actor_user_id,
             users recipient
        WHERE e.id = r.event_id
        AND ${notificationResourceVisibleSql("e", "r.recipient_user_id")}
          AND recipient.id = r.recipient_user_id
          AND e.team_id = $1
          AND r.recipient_user_id = $2
          AND r.read_at IS NULL
          AND ($4::text IS NULL OR e.stream::text = $4)
          AND ${e2eNotificationRecipientVisibilitySql({
            actorNamePatternParam: "$5",
            actorNameSql: "coalesce(actor.name, e.actor_name)",
            recipientEmailSql: "recipient.email",
            recipientNameSql: "recipient.name",
            viewerEmailsParam: "$6",
          })}
        RETURNING r.event_id
      )
      SELECT count(*)::int AS count
      FROM updated
    `,
    [
      teamId,
      userId,
      readAt,
      stream ?? null,
      e2eNotificationActorNameSqlPattern(),
      normalizedE2eNotificationViewerEmails(),
    ],
  );
  return Number(rows[0]?.count ?? 0);
}

export async function markNotificationReceiptsReadByEventIds(
  client: PoolClient,
  input: { eventIds: readonly string[]; readAt: string; teamId: string; userId: string },
) {
  const eventIds = Array.from(new Set(input.eventIds.map((id) => id.trim()).filter(Boolean)));
  if (eventIds.length === 0) return 0;
  const { rows } = await client.query<{ count: number }>(
    `
      WITH updated AS (
        UPDATE notification_receipts r
        SET read_at = $4
        FROM notification_events e
        WHERE e.id = r.event_id
        AND ${notificationResourceVisibleSql("e", "r.recipient_user_id")}
          AND e.team_id = $1
          AND r.recipient_user_id = $2
          AND r.event_id = ANY($3::text[])
          AND r.read_at IS NULL
        RETURNING r.event_id
      )
      SELECT count(*)::int AS count
    `,
    [input.teamId, input.userId, eventIds, input.readAt],
  );
  return Number(rows[0]?.count ?? 0);
}

export async function markNotificationReceiptsUnreadByEventIds(
  client: PoolClient,
  input: { eventIds: readonly string[]; teamId: string; userId: string },
) {
  const eventIds = Array.from(new Set(input.eventIds.map((id) => id.trim()).filter(Boolean)));
  if (eventIds.length === 0) return 0;
  const { rows } = await client.query<{ count: number }>(
    `
      WITH updated AS (
        UPDATE notification_receipts r
        SET read_at = NULL
        FROM notification_events e
        WHERE e.id = r.event_id
        AND ${notificationResourceVisibleSql("e", "r.recipient_user_id")}
          AND e.team_id = $1
          AND r.recipient_user_id = $2
          AND r.event_id = ANY($3::text[])
          AND r.read_at IS NOT NULL
        RETURNING r.event_id
      )
      SELECT count(*)::int AS count
    `,
    [input.teamId, input.userId, eventIds],
  );
  return Number(rows[0]?.count ?? 0);
}

// Include direct comment mentions/replies as well as events addressed to the resource itself.
export async function listTargetReceipts(input: {
  teamId: string;
  userId: string;
  targetType: string;
  targetId?: string;
  activityMetadataKey: string;
  unreadOnly?: boolean;
  /** Cap read history only. Unread receipts must agree with the sidebar. */
  limit?: number;
}) {
  const readLimit = !input.unreadOnly && input.limit !== undefined ? Math.max(1, Math.floor(input.limit)) : null;
  const params: unknown[] = [
    input.teamId,
    input.userId,
    input.targetType,
    input.targetId ?? null,
    e2eNotificationActorNameSqlPattern(),
    normalizedE2eNotificationViewerEmails(),
    input.activityMetadataKey,
  ];
  if (readLimit !== null) params.push(readLimit);
  const { rows } = await pool.query<{
    eventId: string; targetId: string; kind: string; actorUserId: string | null;
    activityId: string | null; commentId: string | null; reasons: string[];
    deliveryClass: "mandatory" | "direct" | "ordinary"; attentionLevel: "action_required" | "normal";
    deliveredAt: Date; readAt: Date | null;
  }>(`
    WITH eligible AS NOT MATERIALIZED (
    SELECT e.id AS "eventId", target.id AS "targetId", e.kind, e.actor_user_id AS "actorUserId",
           e.metadata->>$7 AS "activityId", e.metadata->>'commentMessageId' AS "commentId",
           r.recipient_reasons AS reasons, r.delivery_class AS "deliveryClass",
           r.attention_level AS "attentionLevel", r.delivered_at AS "deliveredAt", r.read_at AS "readAt"
    FROM notification_receipts r
    JOIN notification_events e ON e.id = r.event_id
    JOIN users recipient ON recipient.id = r.recipient_user_id
    LEFT JOIN users actor ON actor.id = e.actor_user_id
    CROSS JOIN LATERAL (SELECT CASE WHEN e.target_type = $3 THEN e.target_id
      WHEN e.target_type = 'comment' AND e.metadata->>'targetType' = $3 THEN e.metadata->>'targetId' END AS id) target
    WHERE e.team_id = $1 AND r.recipient_user_id = $2 AND e.actor_user_id IS DISTINCT FROM $2
      AND target.id IS NOT NULL AND ($4::text IS NULL OR target.id = $4)
      ${input.unreadOnly ? "AND r.read_at IS NULL" : ""}
      AND ${notificationResourceVisibleSql("e", "r.recipient_user_id")}
      AND ${e2eNotificationRecipientVisibilitySql({
        actorNamePatternParam: "$5",
        actorNameSql: "coalesce(actor.name, e.actor_name)",
        recipientEmailSql: "recipient.email",
        recipientNameSql: "recipient.name",
        viewerEmailsParam: "$6",
      })}
    )
    SELECT * FROM eligible
    ${readLimit === null ? "" : `WHERE "readAt" IS NULL
    UNION ALL
    (SELECT * FROM eligible WHERE "readAt" IS NOT NULL
     ORDER BY "deliveredAt" DESC, "eventId" DESC LIMIT $${params.length})`}
    ORDER BY "deliveredAt" DESC, "eventId" DESC
  `, params);
  return rows;
}
