import { and, eq } from "drizzle-orm";
import type { FeedbackEditResult, FeedbackParentInput } from "../../contracts";
import { deriveFeedbackCapabilities } from "../../domain";
import { invalidIssueParent } from "../../domain/subIssues";
import { entitySnapshot, feedbackSchedule } from "../../infrastructure/database/feedbackSnapshot";
import { feedback, feedbackActivityEvents } from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId } from "../ids";
import { lockFeedbackRows } from "./shared";
import type { FeedbackWriteActor, FeedbackWriteDatabase } from "./types";

export async function updateIssueParent(
  database: FeedbackWriteDatabase,
  feedbackId: string,
  input: FeedbackParentInput,
  actor: FeedbackWriteActor,
): Promise<FeedbackEditResult> {
  const { teamId } = actor;
  const { parentId, expectedVersion } = input;
  return database.transaction(async (tx): Promise<FeedbackEditResult> => {
    const [original] = await tx.select({ parentId: feedback.parentId }).from(feedback)
      .where(and(eq(feedback.teamId, teamId), eq(feedback.id, feedbackId)));
    if (!original) return { status: "notFound" };

    const locked = await lockFeedbackRows(tx, teamId, [feedbackId, original.parentId, parentId]);
    const child = locked.get(feedbackId);
    if (!child) return { status: "notFound" };
    if (child.version !== expectedVersion || child.parentId !== original.parentId) return { status: "conflict" };
    if (!deriveFeedbackCapabilities({ actor, feedback: entitySnapshot(child) }).canEditReport) return { status: "forbidden" };
    if (child.parentId && !locked.has(child.parentId)) return { status: "notFound" };
    if (child.parentId === parentId) {
      return { status: "ok", changed: false, ...feedbackSchedule(child), stage: child.stage, version: child.version };
    }
    if (parentId) {
      const parent = locked.get(parentId);
      if (!parent) return { status: "notFound" };
      const [descendant] = await tx.select({ id: feedback.id }).from(feedback)
        .where(and(eq(feedback.teamId, teamId), eq(feedback.parentId, feedbackId))).limit(1);
      const message = invalidIssueParent(feedbackId, parent, Boolean(descendant));
      if (message) return { status: "invalid", message };
    }

    const updatedAt = feedbackNowIso();
    const version = child.version + 1;
    await tx.update(feedback).set({ parentId, version, updatedAt, updatedBy: actor.id })
      .where(eq(feedback.id, feedbackId));
    await tx.insert(feedbackActivityEvents).values({
      id: makeFeedbackActivityId(), teamId, feedbackId, actorUserId: actor.id,
      activityType: "feedback.metadata.changed", createdAt: updatedAt,
      payload: { changedFields: ["parentId"], previousParentId: child.parentId, nextParentId: parentId },
    });
    return { status: "ok", changed: true, ...feedbackSchedule(child), stage: child.stage, version };
  });
}
