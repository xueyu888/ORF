import { normalizeSyncFields } from "../../gitlabSyncFields";
import { loadGitLabUploads } from "../../gitlabStorage";
import { and, eq } from "drizzle-orm";
import {
  extractOrfAttachmentIds,
  feedbackNumberFromKey,
  sameGitLabBindingGeneration,
  type FeedbackGitLabConflictMap,
  type FeedbackGitLabSyncField,
  type FeedbackStage,
} from "../../../contracts";
import {
  feedback,
  feedbackActivityEvents,
  feedbackGitLabIssues,
} from "../../../infrastructure/database/schema";
import type { FeedbackServerApplicationPorts } from "../../applicationPorts";
import { feedbackNowIso, makeFeedbackActivityId } from "../../ids";
import { buildFeedbackAssigneeChangedNotificationDispatch } from "../../outbox/dispatchPlans";
import { insertFeedbackNotificationDispatch } from "../../outbox/dispatchStore";
import { upsertFeedbackParticipants } from "../shared";
import type { FeedbackWriteClient } from "../types";
import {
  activeRateLimitedUntil,
  applyRateLimitFloor,
  buildInFlightSnapshot,
  formatPausedReasonsMessage,
  normalizePausedReasons,
  pausedFieldList,
} from "./helpers";

export type GitLabSyncPorts = Pick<
  FeedbackServerApplicationPorts,
  "database" | "realtime" | "userDirectory" | "projectDirectory" | "discussion" | "onGitLabOutboundQueued" | "getGitLabRepoBinding"
>;

export async function loadGitLabUploadCacheInTx(
  tx: Pick<FeedbackWriteClient, "select">,
  input: {
    teamId: string;
    instanceKey: string;
    gitlabProjectId: string;
    markdown: string;
  },
): Promise<Map<string, string>> {
  return loadGitLabUploads(tx, input, extractOrfAttachmentIds(input.markdown));
}

export async function markFeedbackGitLabDirtyInTx(
  tx: FeedbackWriteClient,
  feedbackId: string,
  changedFields: readonly FeedbackGitLabSyncField[],
): Promise<boolean> {
  if (!changedFields.length) return false;
  const [syncRow] = await tx
    .select({
      feedbackId: feedbackGitLabIssues.feedbackId,
      localRevision: feedbackGitLabIssues.localRevision,
      dirtyFields: feedbackGitLabIssues.dirtyFields,
      conflictJson: feedbackGitLabIssues.conflictJson,
      inFlightJson: feedbackGitLabIssues.inFlightJson,
      externalUpdatedAt: feedbackGitLabIssues.externalUpdatedAt,
    })
    .from(feedbackGitLabIssues)
    .where(eq(feedbackGitLabIssues.feedbackId, feedbackId))
    .limit(1)
    .for("update");
  if (!syncRow || syncRow.feedbackId !== feedbackId || !Array.isArray(syncRow.dirtyFields)) return false;

  const now = feedbackNowIso();
  const rateLimitedUntil = activeRateLimitedUntil(syncRow.inFlightJson?.rateLimitedUntil);
  const nextDirty = normalizeSyncFields([...syncRow.dirtyFields, ...changedFields]);
  const nextConflicts: FeedbackGitLabConflictMap = { ...(syncRow.conflictJson ?? {}) };
  // R11-P1-04 & R13-P2-05: editing field X ONLY unpauses field X; unrelated paused fields & reasons stay intact!
  const nextPausedReasons = normalizePausedReasons(syncRow.inFlightJson);
  for (const field of changedFields) {
    delete nextConflicts[field];
    delete nextPausedReasons[field];
  }
  const hasRemainingPaused = pausedFieldList(nextPausedReasons).length > 0;
  const nextDeferred = changedFields.includes("assignee")
    ? false
    : Boolean(syncRow.inFlightJson?.deferredAssigneeCheck);
  // Preserve explicit per-field `attempts`, `pendingRefreshFields`, unrelated `pausedReasons`, `fieldObservedUpdatedAt`, `rateLimitedUntil`, revisions, and conflict high-water mark intact.
  const nextInFlight = buildInFlightSnapshot({
    attempts: syncRow.inFlightJson?.attempts,
    pendingRefreshFields: syncRow.inFlightJson?.pendingRefreshFields,
    pausedReasons: nextPausedReasons,
    fieldObservedUpdatedAt: syncRow.inFlightJson?.fieldObservedUpdatedAt,
    rowExternalUpdatedAt: syncRow.externalUpdatedAt,
    deferredAssigneeCheck: nextDeferred,
    remoteStateRevision: syncRow.inFlightJson?.remoteStateRevision,
    externalAssigneesRevision: syncRow.inFlightJson?.externalAssigneesRevision,
    maxConflictDetectedAtMs: syncRow.inFlightJson?.maxConflictDetectedAtMs,
    missingTimestampRetries: syncRow.inFlightJson?.missingTimestampRetries,
    rateLimitedUntil,
  });

  await tx.update(feedbackGitLabIssues).set({
    localRevision: syncRow.localRevision + 1,
    dirtyFields: nextDirty,
    conflictJson: nextConflicts,
    inFlightJson: nextInFlight,
    syncStatus: "pending",
    lastError: hasRemainingPaused ? formatPausedReasonsMessage(nextPausedReasons) : null,
    attempts: 0,
    nextAttemptAt: applyRateLimitFloor(now, rateLimitedUntil),
    updatedAt: now,
  }).where(eq(feedbackGitLabIssues.feedbackId, feedbackId));

  return true;
}

export async function resolveFeedbackIdByKeyOrId(
  tx: Pick<FeedbackWriteClient, "select">,
  teamId: string,
  idOrKey: string,
): Promise<string | null> {
  const trimmed = idOrKey.trim();
  if (!trimmed) return null;
  const num = feedbackNumberFromKey(trimmed);
  const [row] = await tx
    .select({ id: feedback.id })
    .from(feedback)
    .where(and(
      eq(feedback.teamId, teamId),
      num ? eq(feedback.issueNumber, num) : eq(feedback.id, trimmed),
    ))
    .limit(1);
  return row?.id ?? null;
}


export function createGitLabSyncTxContext(ports: GitLabSyncPorts) {
  // R3-P1-08, R3-P1-09, R4-P2-01, R5-P1-03: always execute binding check inside caller's transaction `tx` (ZERO extra pool connections!),
  // Return the locked generation on success, or distinguish an unbound repository from a stale generation.
  async function inspectRepoBindingInTx(
    tx: FeedbackWriteClient,
    teamId: string,
    instanceKey: string,
    gitlabProjectId: string,
    expectedProjectId?: string | null,
    expectedBindingCreatedAt?: string | null,
  ): Promise<{ createdAt: string | null } | "unbound" | "rebound"> {
    if (!ports.getGitLabRepoBinding) return { createdAt: expectedBindingCreatedAt ?? null };
    const binding = await ports.getGitLabRepoBinding(teamId, instanceKey, gitlabProjectId, tx);
    if (!binding) return "unbound";
    if (expectedProjectId && binding.projectId !== expectedProjectId) return "rebound";
    if (expectedBindingCreatedAt && !sameGitLabBindingGeneration(binding.createdAt, expectedBindingCreatedAt)) return "rebound";
    return binding;
  }

  async function checkRepoBindingInTx(
    tx: FeedbackWriteClient,
    teamId: string,
    instanceKey: string,
    gitlabProjectId: string,
    expectedProjectId?: string | null,
    expectedBindingCreatedAt?: string | null,
  ): Promise<boolean> {
    const binding = await inspectRepoBindingInTx(tx, teamId, instanceKey, gitlabProjectId, expectedProjectId, expectedBindingCreatedAt);
    return typeof binding !== "string";
  }

  async function applyExternalFeedbackChangesInTx(
    tx: FeedbackWriteClient,
    input: {
      teamId: string;
      target: typeof feedback.$inferSelect;
      patch: Partial<typeof feedback.$inferInsert>;
      titleChanged: boolean;
      descriptionChanged: boolean;
      stageChanged: boolean;
      assigneeChanged: boolean;
      nextStage: FeedbackStage;
      updatedBy: string;
      activityActorUserId: string | null;
      actorDisplayName: string;
      nextAssigneeName: string | null;
      sourceTag: "gitlab" | "gitlab_conflict_resolved";
      suppressNotifications?: boolean;
      now: string;
    },
  ) {
    if (Object.keys(input.patch).length === 0) return;

    await tx.update(feedback).set({
      ...input.patch,
      ...((input.assigneeChanged || input.stageChanged) && { teamAdopted: input.nextStage !== "triage" }),
      updatedAt: input.now,
      updatedBy: input.updatedBy,
      version: input.target.version + 1,
    }).where(eq(feedback.id, input.target.id));

    if (input.titleChanged && input.patch.title) {
      await ports.discussion.syncTargetTitle({
        feedbackId: input.target.id,
        scope: { storageScopeId: input.teamId },
        title: input.patch.title,
        updatedAt: input.now,
      }, tx);
    }

    if (input.assigneeChanged && input.patch.assigneeUserId) {
      await upsertFeedbackParticipants(tx, {
        teamId: input.teamId,
        feedbackId: input.target.id,
        userIds: [input.patch.assigneeUserId],
        participatedAt: input.now,
      });
    }

    if (input.stageChanged) {
      await tx.insert(feedbackActivityEvents).values({
        id: makeFeedbackActivityId(),
        teamId: input.teamId,
        feedbackId: input.target.id,
        actorUserId: input.activityActorUserId,
        activityType: "feedback.lifecycle.changed",
        payload: {
          source: input.sourceTag,
          previousStage: input.target.stage,
          previousResolution: input.target.resolution,
          nextStage: input.nextStage,
          nextResolution: input.patch.resolution !== undefined ? input.patch.resolution : input.target.resolution,
        },
        createdAt: input.now,
      });
    }

    if (input.assigneeChanged) {
      const assigneeActivityId = makeFeedbackActivityId();
      await tx.insert(feedbackActivityEvents).values({
        id: assigneeActivityId,
        teamId: input.teamId,
        feedbackId: input.target.id,
        actorUserId: input.activityActorUserId,
        activityType: "feedback.assignee.changed",
        payload: {
          source: input.sourceTag,
          previousAssigneeUserId: input.target.assigneeUserId,
          nextAssigneeUserId: input.patch.assigneeUserId ?? null,
        },
        createdAt: input.now,
      });

      if (!input.suppressNotifications && input.patch.assigneeUserId && input.patch.assigneeUserId !== input.activityActorUserId) {
        const dispatch = buildFeedbackAssigneeChangedNotificationDispatch({
          actorName: input.actorDisplayName || "GitLab",
          actorUserId: input.updatedBy,
          feedbackId: input.target.id,
          nextAssigneeName: input.nextAssigneeName,
          previousAssigneeName: null,
          recipients: [{
            userId: input.patch.assigneeUserId,
            reasons: ["assignee" as const],
            deliveryClass: "direct" as const,
            attentionLevel: "action_required" as const,
            muted: false,
          }],
          teamId: input.teamId,
          title: input.patch.title ?? input.target.title,
        });
        await insertFeedbackNotificationDispatch(tx, {
          activityEventId: assigneeActivityId,
          dispatch,
        });
      }
    }

    if (input.titleChanged) {
      await tx.insert(feedbackActivityEvents).values({
        id: makeFeedbackActivityId(),
        teamId: input.teamId,
        feedbackId: input.target.id,
        actorUserId: input.activityActorUserId,
        activityType: "feedback.metadata.changed",
        payload: {
          source: input.sourceTag,
          changedFields: ["title"],
          previousTitle: input.target.title,
          nextTitle: input.patch.title,
        },
        createdAt: input.now,
      });
    }

    if (input.descriptionChanged) {
      await tx.insert(feedbackActivityEvents).values({
        id: makeFeedbackActivityId(),
        teamId: input.teamId,
        feedbackId: input.target.id,
        actorUserId: input.activityActorUserId,
        activityType: "feedback.report.changed",
        payload: { source: input.sourceTag, changedFields: ["description"] },
        createdAt: input.now,
      });
    }
  }

  return {
    inspectRepoBindingInTx,
    checkRepoBindingInTx,
    applyExternalFeedbackChangesInTx,
  };
}

export type GitLabSyncTxContext = ReturnType<typeof createGitLabSyncTxContext>;
