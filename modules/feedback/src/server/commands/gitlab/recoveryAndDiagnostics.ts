import { gitLabSyncFields, normalizeSyncFields } from "../../gitlabSyncFields";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import {
  feedbackIssueKey,
  mergeRemoteDescriptionPreservingOrfAttachments,
  normalizeDescriptionForGitLab,
  UNBOUND_REPO_SYNC_ERROR,
  type FeedbackGitLabConflictMap,
  type FeedbackGitLabSyncConflict,
  type FeedbackGitLabSyncField,
  type FeedbackStage,
  type GitLabSyncCommandPort,
  type GitLabSyncDiagnosticIssue,
  type GitLabSyncDiagnosticNote,
} from "../../../contracts";
import {
  feedback,
  feedbackGitLabIssues,
  feedbackGitLabNotes,
} from "../../../infrastructure/database/schema";
import { feedbackNowIso } from "../../ids";
import {
  activeRateLimitedUntil,
  applyRateLimitFloor,
  buildInFlightSnapshot,
  classifyFieldScheduleState,
  effectiveAttemptState,
  formatPausedReasonsMessage,
  hasUncertainFieldAttempts,
  isLeaseActive,
  normalizePausedReasons,
  pausedFieldList,
} from "./helpers";
import { deriveIssueSyncLifecycle } from "./reconcile";
import {
  loadGitLabUploadCacheInTx,
  resolveFeedbackIdByKeyOrId,
  type GitLabSyncPorts,
  type GitLabSyncTxContext,
} from "./shared";

type GitLabRecoveryAndDiagnosticsCommands = Pick<
  GitLabSyncCommandPort,
  | "retryGitLabIssueSync"
  | "resumeUnboundGitLabIssuesForRepositories"
  | "retryGitLabNoteDelivery"
  | "resolveGitLabIssueConflict"
  | "listGitLabSyncDiagnostics"
>;

export function createGitLabRecoveryAndDiagnosticsCommands(
  ports: GitLabSyncPorts,
  ctx: GitLabSyncTxContext,
): GitLabRecoveryAndDiagnosticsCommands {
  const { checkRepoBindingInTx, applyExternalFeedbackChangesInTx } = ctx;
  return {
    async retryGitLabIssueSync(teamId: string, idOrKey: string) {
      const now = feedbackNowIso();
      let shouldWake = false;

      const result = await ports.database.transaction(async (tx) => {
        const feedbackId = await resolveFeedbackIdByKeyOrId(tx, teamId, idOrKey);
        if (!feedbackId) return { status: "notFound" as const };
        await tx
          .select({ id: feedback.id })
          .from(feedback)
          .where(eq(feedback.id, feedbackId))
          .limit(1)
          .for("update");
        const [syncRow] = await tx
          .select()
          .from(feedbackGitLabIssues)
          .where(and(eq(feedbackGitLabIssues.teamId, teamId), eq(feedbackGitLabIssues.feedbackId, feedbackId)))
          .limit(1)
          .for("update");
        if (!syncRow) return { status: "notFound" as const };
        if (!(await checkRepoBindingInTx(tx, teamId, syncRow.instanceKey, syncRow.gitlabProjectId))) {
          return { status: "unbound" as const };
        }
        if (isLeaseActive(syncRow.leaseExpiresAt)) {
          return { status: "inProgress" as const };
        }

        const conflictKeys = new Set(Object.keys(syncRow.conflictJson ?? {}));
        const nextDirty = normalizeSyncFields(syncRow.dirtyFields).filter((field) => !conflictKeys.has(field));
        const existingPendingRefresh = normalizeSyncFields(syncRow.inFlightJson?.pendingRefreshFields);
        const existingPaused = pausedFieldList(normalizePausedReasons(syncRow.inFlightJson));
        const hasActiveDeferred = Boolean(syncRow.inFlightJson?.deferredAssigneeCheck);
        const hasUncertainAttempts = hasUncertainFieldAttempts(syncRow.inFlightJson?.attempts, null);
        const hasPendingRefresh = existingPendingRefresh.length > 0;
        const hasPaused = existingPaused.length > 0;
        if (!nextDirty.length && !hasActiveDeferred && !hasUncertainAttempts && !hasPendingRefresh && !hasPaused) {
          const healed = deriveIssueSyncLifecycle({
            mode: "resolve",
            now,
            currentStatus: syncRow.syncStatus,
            currentNextAttemptAt: syncRow.nextAttemptAt,
            currentLastError: syncRow.lastError,
            currentAttempts: syncRow.attempts,
            currentSyncedRevision: syncRow.syncedRevision,
            localRevision: syncRow.localRevision,
            remainingDirty: [],
            hasConflicts: conflictKeys.size > 0,
            nextAttempts: syncRow.inFlightJson?.attempts,
            nextPendingRefreshFields: existingPendingRefresh,
            nextPausedReasons: {},
            nextFieldObservedUpdatedAt: syncRow.inFlightJson?.fieldObservedUpdatedAt,
            nextRowExternalUpdatedAt: syncRow.externalUpdatedAt,
            nextDeferredAssigneeCheck: Boolean(syncRow.inFlightJson?.deferredAssigneeCheck),
            nextRemoteStateRevision: syncRow.inFlightJson?.remoteStateRevision,
            nextExternalAssigneesRevision: syncRow.inFlightJson?.externalAssigneesRevision,
            nextMaxConflictDetectedAtMs: syncRow.inFlightJson?.maxConflictDetectedAtMs,
            nextRateLimitedUntil: syncRow.inFlightJson?.rateLimitedUntil,
            hasUncertainAttempts: false,
          });
          await tx.update(feedbackGitLabIssues).set({
            dirtyFields: [],
            syncStatus: healed.syncStatus,
            syncedRevision: healed.syncedRevision,
            lastError: healed.lastError,
            attempts: healed.attempts,
            nextAttemptAt: healed.nextAttemptAt,
            inFlightJson: healed.inFlightJson,
            updatedAt: now,
          }).where(eq(feedbackGitLabIssues.feedbackId, feedbackId));
          return { status: "ok" as const, feedbackId };
        }

        // R10-P2-01, R11-P1-04 & R22-P2-01: explicit user retry moves paused fields into `pendingRefreshFields`
        // while preserving any active server HTTP 429 `rateLimitedUntil` deadline!
        const rateLimitedUntil = activeRateLimitedUntil(syncRow.inFlightJson?.rateLimitedUntil);
        const nextPendingRefresh = normalizeSyncFields([...existingPendingRefresh, ...existingPaused]);
        const nextInFlight = buildInFlightSnapshot({
          attempts: syncRow.inFlightJson?.attempts,
          pendingRefreshFields: nextPendingRefresh,
          pausedReasons: {},
          fieldObservedUpdatedAt: syncRow.inFlightJson?.fieldObservedUpdatedAt,
          rowExternalUpdatedAt: syncRow.externalUpdatedAt,
          deferredAssigneeCheck: Boolean(syncRow.inFlightJson?.deferredAssigneeCheck),
          remoteStateRevision: syncRow.inFlightJson?.remoteStateRevision,
          externalAssigneesRevision: syncRow.inFlightJson?.externalAssigneesRevision,
          maxConflictDetectedAtMs: syncRow.inFlightJson?.maxConflictDetectedAtMs,
          rateLimitedUntil,
        });

        shouldWake = !rateLimitedUntil;
        await tx.update(feedbackGitLabIssues).set({
          dirtyFields: nextDirty,
          inFlightJson: nextInFlight,
          syncStatus: "pending",
          lastError: null,
          attempts: 0,
          nextAttemptAt: applyRateLimitFloor(now, rateLimitedUntil),
          updatedAt: now,
        }).where(eq(feedbackGitLabIssues.feedbackId, feedbackId));
        return { status: "ok" as const, feedbackId };
      });
      if (result.status === "ok") {
        await ports.realtime.publishFeedbackChanged({
          affectsProjects: true,
          feedbackId: result.feedbackId,
          scope: { storageScopeId: teamId },
        });
        if (shouldWake) ports.onGitLabOutboundQueued?.(teamId);
      }
      return result;
    },

    async resumeUnboundGitLabIssuesForRepositories(input) {
      if (!input.teamId || !input.instanceKey || !input.gitlabProjectIds.length) {
        return { resumedCount: 0 };
      }
      const now = feedbackNowIso();
      const resumedFeedbackIds: string[] = [];

      // R16-P2-02: select candidate IDs first in stable ascending order, then lock each row in canonical
      // order (`feedback FOR UPDATE -> feedback_gitlab_issues FOR UPDATE -> repo binding FOR SHARE`)
      // and re-verify eligibility under locks so batch resume is mathematically deadlock-free!
      const candidateRows = await ports.database
        .select({ feedbackId: feedbackGitLabIssues.feedbackId })
        .from(feedbackGitLabIssues)
        .where(and(
          eq(feedbackGitLabIssues.teamId, input.teamId),
          eq(feedbackGitLabIssues.instanceKey, input.instanceKey),
          inArray(feedbackGitLabIssues.gitlabProjectId, [...input.gitlabProjectIds]),
          eq(feedbackGitLabIssues.syncStatus, "failed"),
          isNull(feedbackGitLabIssues.nextAttemptAt),
          eq(feedbackGitLabIssues.lastError, UNBOUND_REPO_SYNC_ERROR),
        ))
        .orderBy(asc(feedbackGitLabIssues.feedbackId));
      if (!candidateRows.length) {
        return { resumedCount: 0 };
      }

      await ports.database.transaction(async (tx) => {
        for (const { feedbackId } of candidateRows) {
          const [lockedFeedback] = await tx
            .select({ id: feedback.id, stage: feedback.stage })
            .from(feedback)
            .where(eq(feedback.id, feedbackId))
            .limit(1)
            .for("update");
          if (!lockedFeedback) continue;

          const [sync] = await tx
            .select()
            .from(feedbackGitLabIssues)
            .where(and(
              eq(feedbackGitLabIssues.teamId, input.teamId),
              eq(feedbackGitLabIssues.feedbackId, feedbackId),
            ))
            .limit(1)
            .for("update");
          if (
            !sync ||
            sync.instanceKey !== input.instanceKey ||
            !input.gitlabProjectIds.includes(sync.gitlabProjectId) ||
            sync.syncStatus !== "failed" ||
            sync.nextAttemptAt !== null ||
            sync.lastError !== UNBOUND_REPO_SYNC_ERROR
          ) {
            continue;
          }
          if (!(await checkRepoBindingInTx(tx, input.teamId, sync.instanceKey, sync.gitlabProjectId))) {
            continue;
          }

          const pausedReasons = normalizePausedReasons(sync.inFlightJson);
          const pausedSet = new Set(pausedFieldList(pausedReasons));
          const dirtySet = new Set(normalizeSyncFields(sync.dirtyFields));
          const pendingRefreshSet = new Set(normalizeSyncFields(sync.inFlightJson?.pendingRefreshFields));
          const hasAutoWork = gitLabSyncFields.some((field) => {
            const attempt = sync.inFlightJson?.attempts?.[field];
            const state = classifyFieldScheduleState({
              field,
              dirtySet,
              pendingRefreshSet,
              pausedSet,
              attemptState: attempt ? effectiveAttemptState(attempt, null) : null,
              deferredAssigneeCheck: Boolean(sync.inFlightJson?.deferredAssigneeCheck),
            });
            return state === "immediate" || state === "backoff";
          });
          const hasPaused = pausedSet.size > 0;
          const hasConflicts = Object.keys(sync.conflictJson ?? {}).length > 0;
          const cleanedInFlight = (sync.inFlightJson?.missingTimestampRetries ?? 0) > 0
            ? buildInFlightSnapshot({
                attempts: sync.inFlightJson?.attempts,
                pendingRefreshFields: sync.inFlightJson?.pendingRefreshFields,
                pausedReasons,
                fieldObservedUpdatedAt: sync.inFlightJson?.fieldObservedUpdatedAt,
                rowExternalUpdatedAt: sync.externalUpdatedAt,
                deferredAssigneeCheck: Boolean(sync.inFlightJson?.deferredAssigneeCheck),
                remoteStateRevision: sync.inFlightJson?.remoteStateRevision,
                externalAssigneesRevision: sync.inFlightJson?.externalAssigneesRevision,
                maxConflictDetectedAtMs: sync.inFlightJson?.maxConflictDetectedAtMs,
                missingTimestampRetries: 0,
                rateLimitedUntil: sync.inFlightJson?.rateLimitedUntil,
              })
            : undefined;

          if (hasAutoWork) {
            const rateLimitedUntil = activeRateLimitedUntil(sync.inFlightJson?.rateLimitedUntil);
            await tx.update(feedbackGitLabIssues).set({
              syncStatus: "pending",
              nextAttemptAt: applyRateLimitFloor(now, rateLimitedUntil),
              lastError: hasPaused ? formatPausedReasonsMessage(pausedReasons) : null,
              attempts: 0,
              ...(cleanedInFlight !== undefined ? { inFlightJson: cleanedInFlight } : {}),
              updatedAt: now,
            }).where(eq(feedbackGitLabIssues.feedbackId, sync.feedbackId));
            resumedFeedbackIds.push(sync.feedbackId);
          } else if (hasPaused) {
            await tx.update(feedbackGitLabIssues).set({
              lastError: formatPausedReasonsMessage(pausedReasons),
              ...(cleanedInFlight !== undefined ? { inFlightJson: cleanedInFlight } : {}),
              updatedAt: now,
            }).where(eq(feedbackGitLabIssues.feedbackId, sync.feedbackId));
          } else {
            await tx.update(feedbackGitLabIssues).set({
              syncStatus: hasConflicts ? "conflict" : "synced",
              lastError: null,
              attempts: 0,
              ...(cleanedInFlight !== undefined ? { inFlightJson: cleanedInFlight } : {}),
              updatedAt: now,
            }).where(eq(feedbackGitLabIssues.feedbackId, sync.feedbackId));
          }
        }
      });

      for (const feedbackId of resumedFeedbackIds) {
        await ports.realtime.publishFeedbackChanged({
          affectsProjects: true,
          feedbackId,
          scope: { storageScopeId: input.teamId },
        });
      }
      if (resumedFeedbackIds.length > 0) {
        ports.onGitLabOutboundQueued?.(input.teamId);
      }
      return { resumedCount: resumedFeedbackIds.length };
    },

    async retryGitLabNoteDelivery(teamId: string, idOrKey: string, noteId: string) {
      const now = feedbackNowIso();
      const result = await ports.database.transaction(async (tx) => {
        const feedbackId = await resolveFeedbackIdByKeyOrId(tx, teamId, idOrKey);
        if (!feedbackId) return { status: "notFound" as const };
        const [syncRow] = await tx
          .select({ instanceKey: feedbackGitLabIssues.instanceKey, gitlabProjectId: feedbackGitLabIssues.gitlabProjectId })
          .from(feedbackGitLabIssues)
          .where(and(eq(feedbackGitLabIssues.teamId, teamId), eq(feedbackGitLabIssues.feedbackId, feedbackId)))
          .limit(1);
        if (!syncRow) return { status: "notFound" as const };
        if (!(await checkRepoBindingInTx(tx, teamId, syncRow.instanceKey, syncRow.gitlabProjectId))) {
          return { status: "unbound" as const };
        }

        const [note] = await tx
          .select()
          .from(feedbackGitLabNotes)
          .where(and(
            eq(feedbackGitLabNotes.teamId, teamId),
            eq(feedbackGitLabNotes.feedbackId, feedbackId),
            eq(feedbackGitLabNotes.id, noteId),
            eq(feedbackGitLabNotes.source, "orf"),
          ))
          .limit(1)
          .for("update");
        if (!note) return { status: "notFound" as const };
        if (note.deliveryState === "synced" || note.gitlabNoteId !== null) {
          return { status: "ok" as const, feedbackId };
        }
        if (isLeaseActive(note.leaseExpiresAt)) {
          return { status: "inProgress" as const };
        }

        await tx.update(feedbackGitLabNotes).set({
          deliveryState: "pending",
          lastError: null,
          attempts: 0,
          nextAttemptAt: now,
          updatedAt: now,
        }).where(eq(feedbackGitLabNotes.id, note.id));
        return { status: "ok" as const, feedbackId };
      });
      if (result.status === "ok") {
        await ports.realtime.publishFeedbackChanged({
          affectsProjects: true,
          feedbackId: result.feedbackId,
          scope: { storageScopeId: teamId },
        });
        ports.onGitLabOutboundQueued?.(teamId);
      }
      return result;
    },

    async resolveGitLabIssueConflict(input) {
      let queueOutbound = false;
      let queuedRefreshFeedbackId: string | null = null;
      const resolverMember = await ports.userDirectory.getActiveMemberById({ storageScopeId: input.teamId }, input.actorUserId);

      const result = await ports.database.transaction(async (tx) => {
        const feedbackId = await resolveFeedbackIdByKeyOrId(tx, input.teamId, input.idOrKey);
        if (!feedbackId) return { status: "notFound" as const };

        const [target] = await tx
          .select()
          .from(feedback)
          .where(and(eq(feedback.teamId, input.teamId), eq(feedback.id, feedbackId)))
          .limit(1)
          .for("update");
        if (!target) return { status: "notFound" as const };

        const [syncRow] = await tx
          .select()
          .from(feedbackGitLabIssues)
          .where(and(eq(feedbackGitLabIssues.teamId, input.teamId), eq(feedbackGitLabIssues.feedbackId, feedbackId)))
          .limit(1)
          .for("update");
        if (!syncRow) return { status: "notFound" as const };

        const now = feedbackNowIso();
        const conflicts: FeedbackGitLabConflictMap = { ...(syncRow.conflictJson ?? {}) };
        const conflict: FeedbackGitLabSyncConflict | undefined = conflicts[input.field];
        if (!conflict) return { status: "noConflict" as const };

        // R3-P2-01 & R9-P1-03: reject stale conflict versions AND fields awaiting authoritative verification!
        const pendingRefresh = normalizeSyncFields(syncRow.inFlightJson?.pendingRefreshFields);
        if (
          !input.expectedDetectedAt ||
          conflict.detectedAt !== input.expectedDetectedAt ||
          pendingRefresh.includes(input.field)
        ) {
          return { status: "staleConflict" as const };
        }
        if (input.resolution === "keep_orf" && !(await checkRepoBindingInTx(tx, input.teamId, syncRow.instanceKey, syncRow.gitlabProjectId))) {
          return { status: "unbound" as const };
        }
        // R4-P1-06, R18-P1-02 & R19-P2-02: check legacy missing `remotePrimaryGitLabAssigneeId` at the shared
        // entry for BOTH `use_gitlab` AND `keep_orf` so neither resolution can write non-null `baseAssigneeUserId`
        // paired with null `primaryGitlabAssigneeId`; trigger authoritative refresh and return `staleConflict`!
        let validatedRemoteAssigneeName: string | null = null;
        if (input.field === "assignee") {
          const remoteAssignee = typeof conflict.remote === "string" ? conflict.remote : null;
          if (remoteAssignee && conflict.remotePrimaryGitLabAssigneeId === undefined) {
            const nextPendingForMissingId = normalizeSyncFields([...pendingRefresh, "assignee"]);
            const nextRemoteRevForMissingId = (syncRow.inFlightJson?.remoteStateRevision ?? 0) + 1;
            const missingIdLifecycle = deriveIssueSyncLifecycle({
              mode: "inbound",
              now,
              currentStatus: syncRow.syncStatus,
              currentNextAttemptAt: syncRow.nextAttemptAt,
              currentLastError: syncRow.lastError,
              currentAttempts: syncRow.attempts,
              currentSyncedRevision: syncRow.syncedRevision,
              localRevision: syncRow.localRevision,
              remainingDirty: normalizeSyncFields(syncRow.dirtyFields),
              hasConflicts: true,
              nextAttempts: syncRow.inFlightJson?.attempts,
              nextPendingRefreshFields: nextPendingForMissingId,
              nextPausedReasons: normalizePausedReasons(syncRow.inFlightJson),
              nextFieldObservedUpdatedAt: syncRow.inFlightJson?.fieldObservedUpdatedAt,
              nextRowExternalUpdatedAt: syncRow.externalUpdatedAt,
              nextDeferredAssigneeCheck: Boolean(syncRow.inFlightJson?.deferredAssigneeCheck),
              nextRemoteStateRevision: nextRemoteRevForMissingId,
              nextExternalAssigneesRevision: syncRow.inFlightJson?.externalAssigneesRevision,
              nextMaxConflictDetectedAtMs: syncRow.inFlightJson?.maxConflictDetectedAtMs,
              nextMissingTimestampRetries: syncRow.inFlightJson?.missingTimestampRetries,
              nextRateLimitedUntil: syncRow.inFlightJson?.rateLimitedUntil,
              hasUncertainAttempts: hasUncertainFieldAttempts(syncRow.inFlightJson?.attempts, syncRow.leaseToken),
              inboundAddedPendingRefresh: true,
            });
            await tx.update(feedbackGitLabIssues).set({
              inFlightJson: missingIdLifecycle.inFlightJson,
              syncStatus: missingIdLifecycle.syncStatus,
              nextAttemptAt: missingIdLifecycle.nextAttemptAt,
              updatedAt: now,
            }).where(eq(feedbackGitLabIssues.feedbackId, feedbackId));
            queueOutbound = true;
            queuedRefreshFeedbackId = feedbackId;
            return { status: "staleConflict" as const };
          }
          if (input.resolution === "use_gitlab" && remoteAssignee) {
            const [activeMember] = await ports.userDirectory.listActiveMembers(
              { storageScopeId: input.teamId },
              tx,
              [remoteAssignee],
            );
            if (!activeMember) {
              return { status: "invalidAssignee" as const };
            }
            validatedRemoteAssigneeName = activeMember.name ?? null;
          }
        }

        delete conflicts[input.field];
        const dirty = new Set<FeedbackGitLabSyncField>(normalizeSyncFields(syncRow.dirtyFields));

        let nextBaseTitle = syncRow.baseTitle;
        let nextBaseDescription = syncRow.baseDescription;
        let nextBaseState = syncRow.baseState;
        let nextBaseAssigneeUserId = syncRow.baseAssigneeUserId;
        let nextPrimaryGitlabAssigneeId = syncRow.primaryGitlabAssigneeId;

        if (input.resolution === "keep_orf") {
          if (input.field === "title" && typeof conflict.remote === "string") nextBaseTitle = conflict.remote;
          if (input.field === "description" && typeof conflict.remote === "string") nextBaseDescription = conflict.remote;
          if (input.field === "state" && (conflict.remote === "opened" || conflict.remote === "closed")) nextBaseState = conflict.remote;
          if (input.field === "assignee") {
            const remoteAssignee = typeof conflict.remote === "string" ? conflict.remote : null;
            nextBaseAssigneeUserId = remoteAssignee;
            nextPrimaryGitlabAssigneeId = remoteAssignee === null
              ? null
              : (conflict.remotePrimaryGitLabAssigneeId ?? null);
          }
          dirty.add(input.field);
          queueOutbound = true;
        } else {
          dirty.delete(input.field);
          const feedbackPatch: Partial<typeof feedback.$inferInsert> = {};
          let titleChanged = false;
          let descriptionChanged = false;
          let stageChanged = false;
          let assigneeChanged = false;
          let nextStage: FeedbackStage = target.stage;
          let nextAssigneeName: string | null = null;

          if (input.field === "title" && typeof conflict.remote === "string" && conflict.remote.trim()) {
            const nextTitle = conflict.remote.trim();
            nextBaseTitle = nextTitle;
            if (nextTitle !== target.title) {
              feedbackPatch.title = nextTitle;
              titleChanged = true;
            }
          } else if (input.field === "description" && typeof conflict.remote === "string") {
            nextBaseDescription = normalizeDescriptionForGitLab(conflict.remote);
            const uploads = await loadGitLabUploadCacheInTx(tx, {
              teamId: input.teamId,
              instanceKey: syncRow.instanceKey,
              gitlabProjectId: syncRow.gitlabProjectId,
              markdown: target.description,
            });
            const mergedDesc = mergeRemoteDescriptionPreservingOrfAttachments(target.description, conflict.remote, uploads);
            if (mergedDesc !== target.description) {
              feedbackPatch.description = mergedDesc;
              descriptionChanged = true;
            }
          } else if (input.field === "state" && (conflict.remote === "opened" || conflict.remote === "closed")) {
            nextBaseState = conflict.remote;
            if (conflict.remote === "closed" && target.stage !== "closed") {
              nextStage = "closed";
              feedbackPatch.stage = "closed";
              feedbackPatch.resolution = "resolved";
              feedbackPatch.closedAt = now;
              feedbackPatch.closedByUserId = input.actorUserId;
              stageChanged = true;
            } else if (conflict.remote === "opened" && target.stage === "closed") {
              const adopt = target.teamAdopted || Boolean(target.assigneeUserId);
              nextStage = adopt ? "open" : "triage";
              feedbackPatch.stage = nextStage;
              feedbackPatch.resolution = null;
              feedbackPatch.closedAt = null;
              feedbackPatch.closedByUserId = null;
              stageChanged = true;
            }
          } else if (input.field === "assignee") {
            const remoteAssignee = typeof conflict.remote === "string" ? conflict.remote : null;
            nextBaseAssigneeUserId = remoteAssignee;
            nextPrimaryGitlabAssigneeId = remoteAssignee === null
              ? null
              : (conflict.remotePrimaryGitLabAssigneeId ?? null);
            if (remoteAssignee !== target.assigneeUserId) {
              feedbackPatch.assigneeUserId = remoteAssignee;
              assigneeChanged = true;
              nextAssigneeName = validatedRemoteAssigneeName;
            }
          }

          await applyExternalFeedbackChangesInTx(tx, {
            teamId: input.teamId,
            target,
            patch: feedbackPatch,
            titleChanged,
            descriptionChanged,
            stageChanged,
            assigneeChanged,
            nextStage,
            updatedBy: input.actorUserId,
            activityActorUserId: input.actorUserId,
            actorDisplayName: resolverMember?.name ?? "GitLab",
            nextAssigneeName,
            sourceTag: "gitlab_conflict_resolved",
            now,
          });
        }

        const remainingDirty = Array.from(dirty);
        const remainingConflicts = Object.keys(conflicts).length > 0;
        const nextLocalRevision = syncRow.localRevision + 1;
        const nextPausedReasons = normalizePausedReasons(syncRow.inFlightJson);
        delete nextPausedReasons[input.field];
        const nextDeferredAfterResolve = input.field === "assignee" ? false : Boolean(syncRow.inFlightJson?.deferredAssigneeCheck);
        const hasUncertainAttempts = hasUncertainFieldAttempts(
          syncRow.inFlightJson?.attempts,
          syncRow.leaseToken,
        );
        if (
          (nextDeferredAfterResolve && !nextPausedReasons.assignee) ||
          hasUncertainAttempts ||
          pendingRefresh.length > 0
        ) {
          queueOutbound = true;
        }
        const nextRemoteStateRevision = (syncRow.inFlightJson?.remoteStateRevision ?? 0) + 1;
        const lifecycle = deriveIssueSyncLifecycle({
          mode: "resolve",
          now,
          currentStatus: syncRow.syncStatus,
          currentNextAttemptAt: syncRow.nextAttemptAt,
          currentLastError: syncRow.lastError,
          currentAttempts: syncRow.attempts,
          currentSyncedRevision: syncRow.syncedRevision,
          localRevision: nextLocalRevision,
          remainingDirty,
          hasConflicts: remainingConflicts,
          nextAttempts: syncRow.inFlightJson?.attempts,
          nextPendingRefreshFields: pendingRefresh,
          nextPausedReasons,
          nextFieldObservedUpdatedAt: syncRow.inFlightJson?.fieldObservedUpdatedAt,
          nextRowExternalUpdatedAt: syncRow.externalUpdatedAt,
          nextDeferredAssigneeCheck: nextDeferredAfterResolve,
          nextRemoteStateRevision,
          nextExternalAssigneesRevision: syncRow.inFlightJson?.externalAssigneesRevision,
          nextMaxConflictDetectedAtMs: syncRow.inFlightJson?.maxConflictDetectedAtMs,
          nextMissingTimestampRetries: syncRow.inFlightJson?.missingTimestampRetries,
          nextRateLimitedUntil: syncRow.inFlightJson?.rateLimitedUntil,
          hasUncertainAttempts,
        });
        if (activeRateLimitedUntil(lifecycle.inFlightJson.rateLimitedUntil)) {
          queueOutbound = false;
        }

        await tx.update(feedbackGitLabIssues).set({
          baseTitle: nextBaseTitle,
          baseDescription: nextBaseDescription,
          baseState: nextBaseState,
          baseAssigneeUserId: nextBaseAssigneeUserId,
          primaryGitlabAssigneeId: nextPrimaryGitlabAssigneeId,
          dirtyFields: remainingDirty,
          conflictJson: conflicts,
          inFlightJson: lifecycle.inFlightJson,
          syncStatus: lifecycle.syncStatus,
          localRevision: nextLocalRevision,
          syncedRevision: lifecycle.syncedRevision,
          lastError: lifecycle.lastError,
          attempts: lifecycle.attempts,
          nextAttemptAt: lifecycle.nextAttemptAt,
          updatedAt: now,
        }).where(eq(feedbackGitLabIssues.feedbackId, feedbackId));

        return { status: "ok" as const, feedbackId };
      });

      if (result.status === "ok") {
        await ports.realtime.publishFeedbackChanged({
          affectsProjects: true,
          actorUserId: input.actorUserId,
          feedbackId: result.feedbackId,
          scope: { storageScopeId: input.teamId },
        });
        if (queueOutbound) ports.onGitLabOutboundQueued?.(input.teamId);
      } else if (queuedRefreshFeedbackId) {
        await ports.realtime.publishFeedbackChanged({
          affectsProjects: true,
          feedbackId: queuedRefreshFeedbackId,
          scope: { storageScopeId: input.teamId },
        });
        if (queueOutbound) ports.onGitLabOutboundQueued?.(input.teamId);
      }
      return result;
    },

    async listGitLabSyncDiagnostics(teamId: string): Promise<{
      issues: GitLabSyncDiagnosticIssue[];
      notes: GitLabSyncDiagnosticNote[];
      counts: { synced: number; pending: number; failed: number; conflict: number };
    }> {
      const [statusRows, problemIssues, problemNotes] = await Promise.all([
        ports.database
          .select({
            syncStatus: feedbackGitLabIssues.syncStatus,
            count: sql<number>`count(*)::int`,
          })
          .from(feedbackGitLabIssues)
          .where(eq(feedbackGitLabIssues.teamId, teamId))
          .groupBy(feedbackGitLabIssues.syncStatus),
        ports.database
          .select({
            sync: feedbackGitLabIssues,
            issueNumber: feedback.issueNumber,
            title: feedback.title,
          })
          .from(feedbackGitLabIssues)
          .innerJoin(feedback, eq(feedback.id, feedbackGitLabIssues.feedbackId))
          .where(and(
            eq(feedbackGitLabIssues.teamId, teamId),
            inArray(feedbackGitLabIssues.syncStatus, ["failed", "conflict", "pending"]),
          ))
          .orderBy(desc(feedbackGitLabIssues.updatedAt))
          .limit(50),
        ports.database
          .select({
            note: feedbackGitLabNotes,
            issueNumber: feedback.issueNumber,
          })
          .from(feedbackGitLabNotes)
          .innerJoin(feedback, eq(feedback.id, feedbackGitLabNotes.feedbackId))
          .where(and(
            eq(feedbackGitLabNotes.teamId, teamId),
            inArray(feedbackGitLabNotes.deliveryState, ["failed", "uncertain", "pending"]),
          ))
          .orderBy(desc(feedbackGitLabNotes.updatedAt))
          .limit(50),
      ]);

      const counts = { synced: 0, pending: 0, failed: 0, conflict: 0 };
      for (const row of statusRows) {
        if (row.syncStatus in counts) {
          counts[row.syncStatus] = Number(row.count) || 0;
        }
      }

      return {
        counts,
        issues: problemIssues.map(({ sync, issueNumber, title }) => ({
          feedbackId: sync.feedbackId,
          issueKey: feedbackIssueKey(issueNumber),
          title,
          gitlabProjectId: sync.gitlabProjectId,
          gitlabProjectPath: sync.gitlabProjectPath,
          issueIid: sync.issueIid,
          webUrl: sync.webUrl,
          syncStatus: sync.syncStatus,
          dirtyFields: normalizeSyncFields(sync.dirtyFields),
          conflicts: sync.conflictJson ?? {},
          lastError: sync.lastError ?? null,
          attempts: sync.attempts,
          updatedAt: sync.updatedAt,
        })),
        notes: problemNotes.map(({ note, issueNumber }) => ({
          id: note.id,
          feedbackId: note.feedbackId,
          issueKey: feedbackIssueKey(issueNumber),
          authorName: note.authorName,
          bodyPreview: note.body.slice(0, 120),
          deliveryState: note.deliveryState,
          lastError: note.lastError ?? null,
          attempts: note.attempts,
          updatedAt: note.updatedAt,
        })),
      };
    },
  };
}
