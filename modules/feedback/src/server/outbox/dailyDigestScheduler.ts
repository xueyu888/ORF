import { and, eq, lt, or, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { feedback, feedbackDailyDigestRuns } from "../../infrastructure/database/schema";
import type { FeedbackNotificationEventPlan } from "../../contracts";
import { feedbackServerPollIntervalMs } from "../polling";
import {
  shouldRunFeedbackDailyDigest,
  sortFeedbackDailyDigestItems,
  type FeedbackDailyDigestItem,
} from "./dailyDigest";

type FeedbackDailyDigestDatabase = Pick<NodePgDatabase<any>, "insert" | "select" | "update">;

type FeedbackDailyDigestRecipient = {
  readonly name: string;
  readonly teamId: string;
  readonly userId: string;
};

type FeedbackDailyDigestConfig = {
  readonly enabled: boolean;
  readonly hour: number;
  readonly minute: number;
  readonly pollIntervalMs: number;
  readonly timeZone: string;
};

type FeedbackDailyDigestLogger = {
  info(data: Record<string, unknown>, message: string): void;
  warn(data: Record<string, unknown>, message: string): void;
};

type FeedbackDailyDigestNotificationInput = FeedbackNotificationEventPlan;

export type FeedbackDailyDigestRuntime = {
  readonly config: FeedbackDailyDigestConfig;
  readonly database: FeedbackDailyDigestDatabase;
  readonly listActiveRecipients: () => Promise<readonly FeedbackDailyDigestRecipient[]>;
  readonly log: FeedbackDailyDigestLogger;
  readonly publishNotification: (input: FeedbackDailyDigestNotificationInput) => Promise<readonly { id: string }[]>;
};

type FeedbackDailyDigestItemRow = FeedbackDailyDigestItem & {
  assigneeUserId: string | null;
  teamId: string;
};
type FeedbackDailyDigestClaimStatus = "claimed" | "skipped";

const feedbackDailyDigestPendingRetryMs = 15 * 60 * 1000;
let schedulerStarted = false;

function errorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

async function listOpenFeedbackDigestItems(database: FeedbackDailyDigestDatabase) {
  return database
    .select({
      id: feedback.id,
      priority: feedback.priority,
      assigneeUserId: feedback.assigneeUserId,
      title: feedback.title,
      teamId: feedback.teamId,
      updatedAt: feedback.updatedAt,
    })
    .from(feedback)
    .where(or(eq(feedback.stage, "open"), eq(feedback.stage, "in_progress")));
}

function groupDigestItemsByRecipient(items: readonly FeedbackDailyDigestItemRow[]) {
  const grouped = new Map<string, FeedbackDailyDigestItem[]>();
  for (const item of items) {
    if (!item.assigneeUserId) continue;
    const key = `${item.teamId}:${item.assigneeUserId}`;
    let list = grouped.get(key);
    if (!list) {
      list = [];
      grouped.set(key, list);
    }
    list.push({
      id: item.id,
      priority: item.priority,
      title: item.title,
      updatedAt: item.updatedAt,
    });
  }
  return grouped;
}

async function listSentDigestRecipientKeys(database: FeedbackDailyDigestDatabase, localDate: string) {
  const rows = await database
    .select({
      assigneeUserId: feedbackDailyDigestRuns.assigneeUserId,
      teamId: feedbackDailyDigestRuns.teamId,
    })
    .from(feedbackDailyDigestRuns)
    .where(and(
      eq(feedbackDailyDigestRuns.localDate, localDate),
      eq(feedbackDailyDigestRuns.status, "sent"),
    ));
  return new Set(rows.map((row) => `${row.teamId}:${row.assigneeUserId}`));
}

async function claimPendingDigestRun(input: {
  database: FeedbackDailyDigestDatabase;
  feedbackCount: number;
  localDate: string;
  now: string;
  recipient: FeedbackDailyDigestRecipient;
}): Promise<FeedbackDailyDigestClaimStatus> {
  const inserted = await input.database
    .insert(feedbackDailyDigestRuns)
    .values({
      attempts: 0,
      assigneeUserId: input.recipient.userId,
      createdAt: input.now,
      feedbackCount: input.feedbackCount,
      lastError: null,
      localDate: input.localDate,
      notificationEventId: null,
      status: "pending",
      teamId: input.recipient.teamId,
      updatedAt: input.now,
    })
    .onConflictDoNothing({
      target: [feedbackDailyDigestRuns.teamId, feedbackDailyDigestRuns.assigneeUserId, feedbackDailyDigestRuns.localDate],
    })
    .returning({ localDate: feedbackDailyDigestRuns.localDate });
  if (inserted.length > 0) return "claimed";

  const stalePendingBefore = new Date(new Date(input.now).getTime() - feedbackDailyDigestPendingRetryMs).toISOString();
  const claimed = await input.database
    .update(feedbackDailyDigestRuns)
    .set({
      feedbackCount: input.feedbackCount,
      lastError: null,
      status: "pending",
      updatedAt: input.now,
    })
    .where(and(
      eq(feedbackDailyDigestRuns.teamId, input.recipient.teamId),
      eq(feedbackDailyDigestRuns.assigneeUserId, input.recipient.userId),
      eq(feedbackDailyDigestRuns.localDate, input.localDate),
      or(
        eq(feedbackDailyDigestRuns.status, "failed"),
        and(eq(feedbackDailyDigestRuns.status, "pending"), lt(feedbackDailyDigestRuns.updatedAt, stalePendingBefore)),
      ),
    ))
    .returning({ localDate: feedbackDailyDigestRuns.localDate });
  return claimed.length > 0 ? "claimed" : "skipped";
}

async function markDigestRunSent(input: {
  database: FeedbackDailyDigestDatabase;
  eventId: string | null;
  feedbackCount: number;
  localDate: string;
  now: string;
  recipient: FeedbackDailyDigestRecipient;
}) {
  await input.database
    .update(feedbackDailyDigestRuns)
    .set({
      attempts: sql`${feedbackDailyDigestRuns.attempts} + 1`,
      feedbackCount: input.feedbackCount,
      lastError: null,
      notificationEventId: input.eventId,
      status: "sent",
      updatedAt: input.now,
    })
    .where(and(
      eq(feedbackDailyDigestRuns.teamId, input.recipient.teamId),
      eq(feedbackDailyDigestRuns.assigneeUserId, input.recipient.userId),
      eq(feedbackDailyDigestRuns.localDate, input.localDate),
    ));
}

async function markDigestRunFailed(input: {
  database: FeedbackDailyDigestDatabase;
  error: unknown;
  feedbackCount: number;
  localDate: string;
  now: string;
  recipient: FeedbackDailyDigestRecipient;
}) {
  await input.database
    .update(feedbackDailyDigestRuns)
    .set({
      attempts: sql`${feedbackDailyDigestRuns.attempts} + 1`,
      feedbackCount: input.feedbackCount,
      lastError: errorText(input.error).slice(0, 2_000),
      status: "failed",
      updatedAt: input.now,
    })
    .where(and(
      eq(feedbackDailyDigestRuns.teamId, input.recipient.teamId),
      eq(feedbackDailyDigestRuns.assigneeUserId, input.recipient.userId),
      eq(feedbackDailyDigestRuns.localDate, input.localDate),
    ));
}

async function publishDigestForRecipient(input: {
  items: readonly FeedbackDailyDigestItem[];
  localDate: string;
  now: string;
  recipient: FeedbackDailyDigestRecipient;
  runtime: FeedbackDailyDigestRuntime;
}) {
  const items = sortFeedbackDailyDigestItems(input.items);
  const claim = await claimPendingDigestRun({
    database: input.runtime.database,
    feedbackCount: items.length,
    localDate: input.localDate,
    now: input.now,
    recipient: input.recipient,
  });
  if (claim !== "claimed") return { status: "skipped" as const };

  if (items.length === 0) {
    await markDigestRunSent({
      database: input.runtime.database,
      eventId: null,
      feedbackCount: 0,
      localDate: input.localDate,
      now: input.now,
      recipient: input.recipient,
    });
    return { status: "empty" as const };
  }

  try {
    const events = await input.runtime.publishNotification({
      payload: {
        version: 1,
        type: "assignee_digest",
        assigneeUserId: input.recipient.userId,
        items,
        localDate: input.localDate,
        pendingCount: items.length,
      },
      recipientUserIds: [input.recipient.userId],
      teamId: input.recipient.teamId,
    });
    await markDigestRunSent({
      database: input.runtime.database,
      eventId: events[0]?.id ?? null,
      feedbackCount: items.length,
      localDate: input.localDate,
      now: input.now,
      recipient: input.recipient,
    });
    return { status: "sent" as const };
  } catch (error) {
    await markDigestRunFailed({
      database: input.runtime.database,
      error,
      feedbackCount: items.length,
      localDate: input.localDate,
      now: input.now,
      recipient: input.recipient,
    });
    throw error;
  }
}

async function runFeedbackDailyDigestSweep(
  runtime: FeedbackDailyDigestRuntime,
  now = new Date(),
): Promise<{ readonly completed: boolean; readonly localDate: string } | undefined> {
  if (!runtime.config.enabled) return undefined;

  const schedule = shouldRunFeedbackDailyDigest({
    hour: runtime.config.hour,
    minute: runtime.config.minute,
    now,
    timeZone: runtime.config.timeZone,
  });
  if (!schedule.due) return undefined;

  const [recipients, sentKeys] = await Promise.all([
    runtime.listActiveRecipients(),
    listSentDigestRecipientKeys(runtime.database, schedule.localDate),
  ]);
  const pendingRecipients = recipients.filter((recipient) => !sentKeys.has(`${recipient.teamId}:${recipient.userId}`));
  if (pendingRecipients.length === 0) {
    return { completed: true, localDate: schedule.localDate };
  }

  const feedbackItems = await listOpenFeedbackDigestItems(runtime.database);
  const itemsByRecipient = groupDigestItemsByRecipient(feedbackItems);
  const nowValue = now.toISOString();
  let sentCount = 0;
  let emptyCount = 0;
  let failedCount = 0;
  let skippedCount = 0;

  for (const recipient of pendingRecipients) {
    const key = `${recipient.teamId}:${recipient.userId}`;
    try {
      const result = await publishDigestForRecipient({
        items: itemsByRecipient.get(key) ?? [],
        localDate: schedule.localDate,
        now: nowValue,
        recipient,
        runtime,
      });
      if (result.status === "sent") sentCount += 1;
      else if (result.status === "empty") emptyCount += 1;
      else skippedCount += 1;
    } catch (error) {
      failedCount += 1;
      runtime.log.warn({ error, localDate: schedule.localDate, teamId: recipient.teamId, userId: recipient.userId }, "ORF feedback daily digest failed");
    }
  }

  if (sentCount > 0 || emptyCount > 0 || failedCount > 0) {
    runtime.log.info({ emptyCount, failedCount, localDate: schedule.localDate, sentCount }, "Completed ORF feedback daily digest sweep");
  }
  return { completed: failedCount === 0 && skippedCount === 0, localDate: schedule.localDate };
}

export function startFeedbackDailyDigestScheduler(runtime: FeedbackDailyDigestRuntime) {
  if (schedulerStarted || !runtime.config.enabled) {
    return () => undefined;
  }

  schedulerStarted = true;
  let running = false;
  let lastCompletedLocalDate: string | null = null;
  const tick = async () => {
    if (running) return;
    const now = new Date();
    const schedule = shouldRunFeedbackDailyDigest({
      hour: runtime.config.hour,
      minute: runtime.config.minute,
      now,
      timeZone: runtime.config.timeZone,
    });
    if (lastCompletedLocalDate && schedule.localDate !== lastCompletedLocalDate) {
      lastCompletedLocalDate = null;
    }
    if (!schedule.due || lastCompletedLocalDate === schedule.localDate) return;

    running = true;
    try {
      const outcome = await runFeedbackDailyDigestSweep(runtime, now);
      if (outcome?.completed) {
        lastCompletedLocalDate = outcome.localDate;
      }
    } catch (error) {
      runtime.log.warn({ error }, "ORF feedback daily digest scheduler failed");
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), feedbackServerPollIntervalMs({
    configuredPollIntervalMs: runtime.config.pollIntervalMs,
    defaultPollIntervalMs: 60_000,
  }));
  return () => {
    clearInterval(timer);
    schedulerStarted = false;
  };
}
