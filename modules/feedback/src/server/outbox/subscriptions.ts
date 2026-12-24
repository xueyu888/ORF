import { and, eq } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { FeedbackSubscriptionMode } from "../../contracts";
import { feedback, feedbackParticipants, feedbackSubscriptions } from "../../infrastructure/database/schema";
import { feedbackNowIso } from "../ids";

export type ExplicitFeedbackSubscriptionMode = "subscribed" | "muted";
export type FeedbackSubscriptionMutationMode = ExplicitFeedbackSubscriptionMode | "none";
export type FeedbackSubscriptionActor = { id: string; teamId?: string | null };
export type FeedbackSubscriptionResult =
  | { status: "ok"; mode: FeedbackSubscriptionMode }
  | { status: "notFound" }
  | { status: "invalid" };

export type FeedbackSubscriptionDatabase = Pick<NodePgDatabase<any>, "delete" | "insert" | "select">;

function uniqueUserIds(userIds: Array<string | null | undefined>) {
  const normalized = userIds.map((userId) => userId?.trim()).filter((userId): userId is string => Boolean(userId));
  return Array.from(new Set(normalized));
}

async function feedbackExistsInScope(
  database: FeedbackSubscriptionDatabase,
  feedbackId: string,
  storageScopeId: string,
) {
  const [target] = await database
    .select({ id: feedback.id, teamId: feedback.teamId })
    .from(feedback)
    .where(eq(feedback.id, feedbackId))
    .limit(1);
  return target && target.teamId === storageScopeId ? target : null;
}

export async function getFeedbackParticipantUserIds(
  database: FeedbackSubscriptionDatabase,
  teamId: string,
  feedbackId: string,
) {
  const rows = await database
    .select({ userId: feedbackParticipants.userId })
    .from(feedbackParticipants)
    .where(and(eq(feedbackParticipants.teamId, teamId), eq(feedbackParticipants.feedbackId, feedbackId)));
  return uniqueUserIds(rows.map((row) => row.userId));
}

export async function getFeedbackSubscriptionRows(
  database: FeedbackSubscriptionDatabase,
  teamId: string,
  feedbackId: string,
) {
  return database
    .select({
      mode: feedbackSubscriptions.mode,
      userId: feedbackSubscriptions.userId,
    })
    .from(feedbackSubscriptions)
    .where(and(eq(feedbackSubscriptions.teamId, teamId), eq(feedbackSubscriptions.feedbackId, feedbackId)));
}

export async function getFeedbackSubscriptionMode(
  database: FeedbackSubscriptionDatabase,
  feedbackId: string,
  actor: FeedbackSubscriptionActor,
): Promise<FeedbackSubscriptionResult> {
  const storageScopeId = actor.teamId?.trim() ?? "";
  if (!storageScopeId) return { status: "notFound" };
  const target = await feedbackExistsInScope(database, feedbackId, storageScopeId);
  if (!target) return { status: "notFound" };

  const [subscription] = await database
    .select({ mode: feedbackSubscriptions.mode })
    .from(feedbackSubscriptions)
    .where(
      and(
        eq(feedbackSubscriptions.teamId, storageScopeId),
        eq(feedbackSubscriptions.feedbackId, feedbackId),
        eq(feedbackSubscriptions.userId, actor.id),
      ),
    )
    .limit(1);
  if (subscription?.mode === "subscribed" || subscription?.mode === "muted") {
    return { status: "ok", mode: subscription.mode };
  }

  const [item] = await database
    .select({
      createdBy: feedback.createdBy,
      assigneeUserId: feedback.assigneeUserId,
    })
    .from(feedback)
    .where(and(eq(feedback.teamId, storageScopeId), eq(feedback.id, feedbackId)))
    .limit(1);
  const participantUserIds = new Set([
    ...uniqueUserIds([item?.createdBy, item?.assigneeUserId]),
    ...(await getFeedbackParticipantUserIds(database, storageScopeId, feedbackId)),
  ]);
  return { status: "ok", mode: participantUserIds.has(actor.id) ? "participating" : "none" };
}

export async function setFeedbackSubscriptionMode(
  database: FeedbackSubscriptionDatabase,
  feedbackId: string,
  mode: FeedbackSubscriptionMutationMode,
  actor: FeedbackSubscriptionActor,
): Promise<FeedbackSubscriptionResult> {
  const storageScopeId = actor.teamId?.trim() ?? "";
  if (!storageScopeId) return { status: "notFound" };
  if (!["none", "subscribed", "muted"].includes(mode)) return { status: "invalid" };

  const target = await feedbackExistsInScope(database, feedbackId, storageScopeId);
  if (!target) return { status: "notFound" };

  if (mode === "none") {
    await database
      .delete(feedbackSubscriptions)
      .where(
        and(
          eq(feedbackSubscriptions.teamId, storageScopeId),
          eq(feedbackSubscriptions.feedbackId, feedbackId),
          eq(feedbackSubscriptions.userId, actor.id),
        ),
      );
    return getFeedbackSubscriptionMode(database, feedbackId, actor);
  }

  const updatedAt = feedbackNowIso();
  await database
    .insert(feedbackSubscriptions)
    .values({
      teamId: storageScopeId,
      feedbackId,
      userId: actor.id,
      mode,
      createdAt: updatedAt,
      updatedAt,
    })
    .onConflictDoUpdate({
      target: [feedbackSubscriptions.teamId, feedbackSubscriptions.feedbackId, feedbackSubscriptions.userId],
      set: {
        mode,
        updatedAt,
      },
    });
  return getFeedbackSubscriptionMode(database, feedbackId, actor);
}
