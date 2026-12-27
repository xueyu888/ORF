import { and, eq, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  feedbackNotificationEventKindFromPayload,
  feedbackNotificationEventPlanSchema,
  type FeedbackNotificationEventPlan,
} from "../../contracts";
import {
  feedbackEventDispatches,
  feedbackEventDispatchRecipients,
} from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackDispatchId } from "../ids";
import type {
  FeedbackNotificationDispatchDraft,
  FeedbackNotificationDispatchRecipient,
  FeedbackNotificationPort,
} from "./protocol";
import {
  mergeFeedbackNotificationDispatchRecipients,
  normalizeStoredFeedbackNotificationReasons,
  notificationRecipientUserIds,
} from "./recipients";

export type FeedbackNotificationDispatchDatabase = Pick<NodePgDatabase<any>, "select" | "update" | "execute">;

type DispatchRow = {
  readonly activityEventId: string;
  readonly attempts: number;
  readonly id: string;
  readonly idempotencyKey: string;
  readonly payload: Record<string, unknown>;
};

type DispatchWorkerWakeHandler = () => void;

const feedbackNotificationRetryInitialMs = 30_000;
const feedbackNotificationRetryMaximumMs = 30 * 60 * 1000;
const feedbackNotificationClaimLeaseMs = 5 * 60 * 1000;
const feedbackNotificationRetryMaximumExponent = Math.ceil(
  Math.log2(feedbackNotificationRetryMaximumMs / feedbackNotificationRetryInitialMs),
);
const feedbackNotificationWakeDebounceMs = 25;
export const FEEDBACK_NOTIFICATION_DRAIN_CAP = 200;

const dispatchWorkerWakeHandlers = new Set<DispatchWorkerWakeHandler>();
let pendingWakeTimer: ReturnType<typeof setTimeout> | null = null;

export function registerFeedbackNotificationDispatchWakeHandler(handler: DispatchWorkerWakeHandler) {
  dispatchWorkerWakeHandlers.add(handler);
  return () => {
    dispatchWorkerWakeHandlers.delete(handler);
    if (dispatchWorkerWakeHandlers.size === 0 && pendingWakeTimer) {
      clearTimeout(pendingWakeTimer);
      pendingWakeTimer = null;
    }
  };
}

function wakeFeedbackNotificationDispatchWorker() {
  if (dispatchWorkerWakeHandlers.size === 0 || pendingWakeTimer) return;
  pendingWakeTimer = setTimeout(() => {
    pendingWakeTimer = null;
    for (const handler of dispatchWorkerWakeHandlers) {
      handler();
    }
  }, feedbackNotificationWakeDebounceMs);
  pendingWakeTimer.unref?.();
}

export async function insertFeedbackNotificationDispatch(
  database: Pick<NodePgDatabase<any>, "insert" | "select">,
  input: {
    readonly activityEventId: string;
    readonly dispatch: FeedbackNotificationDispatchDraft | null | undefined;
    readonly triageRecipients?: readonly FeedbackNotificationDispatchRecipient[];
  },
) {
  if (!input.dispatch) {
    return null;
  }

  const payload = input.dispatch.plan.payload;
  const actorId = "actor" in payload ? payload.actor.id : null;
  const recipients = mergeFeedbackNotificationDispatchRecipients([
    ...input.dispatch.recipients, ...input.triageRecipients ?? [],
  ]).filter((recipient) => recipient.userId !== actorId);
  const recipientUserIds = notificationRecipientUserIds(recipients);
  if (recipientUserIds.length === 0) {
    return null;
  }

  const now = feedbackNowIso();
  const idempotencyKey = `feedback:${input.activityEventId}:${feedbackNotificationEventKindFromPayload(input.dispatch.plan.payload)}`;
  const [inserted] = await database
    .insert(feedbackEventDispatches)
    .values({
      id: makeFeedbackDispatchId(),
      teamId: input.dispatch.plan.teamId,
      activityEventId: input.activityEventId,
      idempotencyKey,
      payload: {
        ...input.dispatch.plan,
        recipientUserIds,
      },
      status: "pending",
      attempts: 0,
      notificationEventId: null,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: feedbackEventDispatches.idempotencyKey })
    .returning({ id: feedbackEventDispatches.id });

  if (!inserted) {
    const [existing] = await database
      .select({ id: feedbackEventDispatches.id })
      .from(feedbackEventDispatches)
      .where(eq(feedbackEventDispatches.idempotencyKey, idempotencyKey))
      .limit(1);
    return existing?.id ?? null;
  }

  await database.insert(feedbackEventDispatchRecipients).values(
    recipients.map((recipient) => ({
      dispatchId: inserted.id,
      recipientUserId: recipient.userId,
      reasons: [...recipient.reasons],
      deliveryClass: recipient.deliveryClass,
      attentionLevel: recipient.attentionLevel,
      muted: Boolean(recipient.muted),
    })),
  ).onConflictDoNothing();

  wakeFeedbackNotificationDispatchWorker();
  return inserted.id;
}

function feedbackNotificationPlanFromPayload(payload: Record<string, unknown>): FeedbackNotificationEventPlan | null {
  const parsed = feedbackNotificationEventPlanSchema.safeParse(payload);
  return parsed.success ? parsed.data : null;
}

function dispatchErrorText(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 500);
}

async function markDispatchPublished(
  database: FeedbackNotificationDispatchDatabase,
  dispatch: DispatchRow,
  notificationEventId: string | null | undefined,
) {
  await database
    .update(feedbackEventDispatches)
    .set({
      status: "published",
      notificationEventId: notificationEventId ?? null,
      lastError: null,
      updatedAt: feedbackNowIso(),
    })
    .where(and(
      eq(feedbackEventDispatches.id, dispatch.id),
      eq(feedbackEventDispatches.status, "pending"),
      eq(feedbackEventDispatches.attempts, dispatch.attempts),
    ));
}

async function markDispatchFailed(
  database: FeedbackNotificationDispatchDatabase,
  dispatch: DispatchRow,
  error: unknown,
) {
  await database
    .update(feedbackEventDispatches)
    .set({
      status: "failed",
      lastError: dispatchErrorText(error),
      updatedAt: feedbackNowIso(),
    })
    .where(and(
      eq(feedbackEventDispatches.id, dispatch.id),
      eq(feedbackEventDispatches.status, "pending"),
      eq(feedbackEventDispatches.attempts, dispatch.attempts),
    ));
}

async function claimPendingFeedbackNotificationDispatches(
  database: FeedbackNotificationDispatchDatabase,
  limit: number,
): Promise<DispatchRow[]> {
  const now = feedbackNowIso();
  const result = await database.execute<DispatchRow>(sql`
    WITH candidates AS (
      SELECT id
      FROM feedback_event_dispatches
      WHERE (
        status = 'pending'
        AND (
          attempts = 0
          OR updated_at + (${feedbackNotificationClaimLeaseMs} * interval '1 millisecond') <= ${now}::timestamptz
        )
      ) OR (
        status = 'failed'
        AND updated_at + (
          least(${feedbackNotificationRetryMaximumMs}, ${feedbackNotificationRetryInitialMs}
            * power(2, least(greatest(attempts - 1, 0), ${feedbackNotificationRetryMaximumExponent})))
          * interval '1 millisecond'
        ) <= ${now}::timestamptz
      )
      ORDER BY updated_at ASC, id ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE feedback_event_dispatches d
    SET attempts = d.attempts + 1,
        status = 'pending',
        updated_at = ${now}::timestamptz
    FROM candidates
    WHERE d.id = candidates.id
    RETURNING d.id, d.activity_event_id AS "activityEventId", d.attempts,
              d.idempotency_key AS "idempotencyKey", d.payload
  `);
  return result.rows;
}

async function deliverClaimedFeedbackNotificationDispatch(
  database: FeedbackNotificationDispatchDatabase,
  claimedDispatch: DispatchRow,
  publishNotification: FeedbackNotificationPort,
) {
  const plan = feedbackNotificationPlanFromPayload(claimedDispatch.payload);
  if (!plan) {
    await markDispatchFailed(database, claimedDispatch, new Error("Invalid feedback notification dispatch payload."));
    return { status: "failed" as const };
  }

  const recipientRows = await database
    .select({
      attentionLevel: feedbackEventDispatchRecipients.attentionLevel,
      deliveryClass: feedbackEventDispatchRecipients.deliveryClass,
      muted: feedbackEventDispatchRecipients.muted,
      reasons: feedbackEventDispatchRecipients.reasons,
      recipientUserId: feedbackEventDispatchRecipients.recipientUserId,
    })
    .from(feedbackEventDispatchRecipients)
    .where(eq(feedbackEventDispatchRecipients.dispatchId, claimedDispatch.id));
  const recipients = mergeFeedbackNotificationDispatchRecipients(recipientRows.map((recipient) => ({
    attentionLevel: recipient.attentionLevel,
    deliveryClass: recipient.deliveryClass,
    muted: recipient.muted,
    reasons: normalizeStoredFeedbackNotificationReasons(recipient.reasons),
    userId: recipient.recipientUserId,
  })));
  const activeRecipients = recipients.filter((recipient) => !recipient.muted);
  const recipientUserIds = activeRecipients.map((recipient) => recipient.userId);

  if (recipientUserIds.length === 0) {
    await markDispatchPublished(database, claimedDispatch, null);
    return { status: "published" as const, notificationEventId: null };
  }

  try {
    const result = await publishNotification({
      ...plan,
      recipientUserIds,
    }, {
      activityEventId: claimedDispatch.activityEventId,
      dispatchId: claimedDispatch.id,
      idempotencyKey: claimedDispatch.idempotencyKey,
      recipients: activeRecipients,
    });
    await markDispatchPublished(database, claimedDispatch, result.notificationEventId ?? null);
    return { status: "published" as const, notificationEventId: result.notificationEventId ?? null };
  } catch (error) {
    await markDispatchFailed(database, claimedDispatch, error);
    return { status: "failed" as const };
  }
}

export async function publishPendingFeedbackNotificationDispatches(
  database: FeedbackNotificationDispatchDatabase,
  publishNotification: FeedbackNotificationPort,
  input: { readonly limit?: number; readonly maxProcessed?: number } = {},
) {
  const batchSize = Math.max(1, Math.min(100, input.limit ?? 25));
  const maxProcessed = Math.max(batchSize, Math.min(1000, input.maxProcessed ?? FEEDBACK_NOTIFICATION_DRAIN_CAP));
  let processed = 0;

  while (processed < maxProcessed) {
    const remaining = maxProcessed - processed;
    const requested = Math.min(batchSize, remaining);
    const claimed = await claimPendingFeedbackNotificationDispatches(database, requested);
    if (claimed.length === 0) break;

    for (const dispatch of claimed) {
      await deliverClaimedFeedbackNotificationDispatch(database, dispatch, publishNotification);
    }
    processed += claimed.length;
    if (claimed.length < requested) break;
  }

  return { processed };
}
