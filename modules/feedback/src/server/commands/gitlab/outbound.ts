import { gitLabSyncFields, normalizeSyncFields } from "../../gitlabSyncFields";
import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import {
  feedbackIssueKey,
  mergeRemoteDescriptionPreservingOrfAttachments,
  normalizeDescriptionForGitLab,
  normalizeGitLabIssueTitle,
  UNBOUND_REPO_SYNC_ERROR,
  type ClaimedOutboundGitLabIssue,
  type ClaimedOutboundGitLabNote,
  type FeedbackGitLabConflictMap,
  type FeedbackGitLabFieldAttempt,
  type FeedbackGitLabInFlightSnapshot,
  type FeedbackGitLabNoteRecord,
  type FeedbackGitLabSyncField,
  type FeedbackStage,
  type GitLabSyncCommandPort,
  type OutboundGitLabIssueCompletion,
  type OutboundGitLabNoteCompletion,
  type OutboundGitLabPutOutcome,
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
  assigneeSnapshotDiffersFromDb,
  backoffIso,
  buildBoundRepositoriesCondition,
  buildInFlightSnapshot,
  classifyFieldScheduleState,
  cloneFieldAttempts,
  collectActiveSyncFields,
  DEFAULT_MANUAL_ATTENTION_ERROR,
  effectiveAttemptState,
  effectiveFieldBaselineMs,
  evaluateFieldTimestampRelation,
  extractAttemptValues,
  isCollaboratorSetUnverifiedSameTs,
  isLeaseActive,
  isTimestampUnqualifiedAgainstBaseline,
  MAX_UNCERTAIN_RECONCILE_CHECKS,
  MAX_UNKNOWN_TIMESTAMP_RETRIES,
  maxEffectiveBaselineMs,
  maxTimestampIso,
  makeStableGitLabNoteId,
  MISSING_TIMESTAMP_MANUAL_ERROR,
  normalizeFieldObservedUpdatedAt,
  normalizePausedReasons,
  parseMs,
  pausedFieldList,
  sameNumberSet,
  shouldResetMissingTimestampRetries,
  UNVERIFIED_PUT_MANUAL_ERROR,
  type FeedbackGitLabObservedUpdatedAtMap,
  type FieldScheduleState,
  type FieldTimestampRelation,
} from "./helpers";
import {
  deriveIssueSyncLifecycle,
  didConflictTransition,
  reconcileSingleField,
  shouldReleasePausedField,
} from "./reconcile";
import {
  loadGitLabUploadCacheInTx,
  resolveFeedbackIdByKeyOrId,
  type GitLabSyncPorts,
  type GitLabSyncTxContext,
} from "./shared";

type GitLabOutboundCommands = Pick<
  GitLabSyncCommandPort,
  | "queueOutboundGitLabNote"
  | "claimPendingGitLabIssues"
  | "checkOutboundIssueRateLimitBeforeGet"
  | "verifyOutboundIssueBeforeWrite"
  | "completeOutboundGitLabIssueSync"
  | "claimPendingGitLabNotes"
  | "verifyOutboundNoteBeforePost"
  | "completeOutboundGitLabNoteSync"
>;

export function createGitLabOutboundCommands(
  ports: GitLabSyncPorts,
  ctx: GitLabSyncTxContext,
): GitLabOutboundCommands {
  const { inspectRepoBindingInTx, checkRepoBindingInTx, applyExternalFeedbackChangesInTx } = ctx;
  return {
    async queueOutboundGitLabNote(input) {
      const trimmed = input.body.trim();
      if (!trimmed) return { status: "invalid" };
      const now = feedbackNowIso();

      const result = await ports.database.transaction(async (tx) => {
        const feedbackId = await resolveFeedbackIdByKeyOrId(tx, input.teamId, input.idOrKey);
        if (!feedbackId) return { status: "notFound" as const };
        const [syncRow] = await tx
          .select({
            feedbackId: feedbackGitLabIssues.feedbackId,
            instanceKey: feedbackGitLabIssues.instanceKey,
            gitlabProjectId: feedbackGitLabIssues.gitlabProjectId,
          })
          .from(feedbackGitLabIssues)
          .where(and(eq(feedbackGitLabIssues.teamId, input.teamId), eq(feedbackGitLabIssues.feedbackId, feedbackId)))
          .limit(1);
        if (!syncRow) return { status: "notSynced" as const };
        if (!(await checkRepoBindingInTx(tx, input.teamId, syncRow.instanceKey, syncRow.gitlabProjectId))) {
          return { status: "unbound" as const };
        }

        const noteId = input.clientRequestId?.trim()
          ? makeStableGitLabNoteId(input.teamId, feedbackId, input.actor.id, input.clientRequestId.trim())
          : randomUUID();

        const [inserted] = await tx.insert(feedbackGitLabNotes).values({
          id: noteId,
          teamId: input.teamId,
          feedbackId,
          gitlabNoteId: null,
          authorUserId: input.actor.id,
          gitlabAuthorId: null,
          authorName: input.actor.name,
          body: trimmed,
          source: "orf",
          deliveryState: "pending",
          sendAttempted: false,
          lastError: null,
          attempts: 0,
          nextAttemptAt: now,
          leaseToken: null,
          leaseExpiresAt: null,
          externalCreatedAt: null,
          externalUpdatedAt: null,
          createdAt: now,
          updatedAt: now,
        }).onConflictDoNothing({ target: feedbackGitLabNotes.id }).returning();

        if (!inserted) {
          const [existing] = await tx
            .select()
            .from(feedbackGitLabNotes)
            .where(and(eq(feedbackGitLabNotes.id, noteId), eq(feedbackGitLabNotes.feedbackId, feedbackId)))
            .limit(1);
          if (!existing) return { status: "notFound" as const };
          const replayedNote: FeedbackGitLabNoteRecord = {
            id: existing.id,
            feedbackId: existing.feedbackId,
            gitlabNoteId: existing.gitlabNoteId ?? null,
            authorUserId: existing.authorUserId ?? null,
            gitlabAuthorId: existing.gitlabAuthorId ?? null,
            authorName: existing.authorName,
            body: existing.body,
            source: existing.source,
            deliveryState: existing.deliveryState,
            lastError: existing.lastError ?? null,
            createdAt: existing.externalCreatedAt ?? existing.createdAt,
            updatedAt: existing.updatedAt,
          };
          return { status: "ok" as const, note: replayedNote, replayed: true };
        }

        const note: FeedbackGitLabNoteRecord = {
          id: noteId,
          feedbackId,
          gitlabNoteId: null,
          authorUserId: input.actor.id,
          gitlabAuthorId: null,
          authorName: input.actor.name,
          body: trimmed,
          source: "orf",
          deliveryState: "pending",
          lastError: null,
          createdAt: now,
          updatedAt: now,
        };
        return { status: "ok" as const, note, replayed: false };
      });

      if (result.status === "ok" && !result.replayed) {
        await ports.realtime.publishFeedbackChanged({
          actorUserId: input.actor.id,
          feedbackId: result.note.feedbackId,
          scope: { storageScopeId: input.teamId },
        });
        ports.onGitLabOutboundQueued?.(input.teamId);
      }
      return result;
    },

    // R3-P1-02 & R16-P2-01: claim ONLY sets leaseToken + leaseExpiresAt — NEVER writes un-sent values into `inFlightJson`,
    // and strictly matches exact `(teamId, instanceKey, gitlabProjectId)` bindings so unbinding repo X in Team A
    // never keeps claiming Team A's rows just because Team B still binds repo X!
    async claimPendingGitLabIssues({ instanceKey, boundRepositories, limit = 1, leaseSeconds = 60 }): Promise<ClaimedOutboundGitLabIssue[]> {
      if (!instanceKey || !boundRepositories.length) return [];
      const boundRepoCondition = buildBoundRepositoriesCondition(boundRepositories);
      if (!boundRepoCondition) return [];
      const now = new Date();
      const nowIso = now.toISOString();
      const leaseIso = new Date(now.getTime() + leaseSeconds * 1000).toISOString();

      return ports.database.transaction(async (tx) => {
        // Older versions parked deferred remote assignments on closed or pending issues.
        const deferredAssignment = sql`coalesce((${feedbackGitLabIssues.inFlightJson}->>'deferredAssigneeCheck')::boolean, false) = true
          AND 'assignee' NOT IN (
            SELECT jsonb_object_keys(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedReasons', '{}'::jsonb))
            UNION
            SELECT jsonb_array_elements_text(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedFields', '[]'::jsonb))
          )`;
        const candidates = await tx
          .select({
            sync: feedbackGitLabIssues,
            issueNumber: feedback.issueNumber,
            title: feedback.title,
            description: feedback.description,
            stage: feedback.stage,
            assigneeUserId: feedback.assigneeUserId,
          })
          .from(feedbackGitLabIssues)
          .innerJoin(feedback, eq(feedback.id, feedbackGitLabIssues.feedbackId))
          .where(and(
            eq(feedbackGitLabIssues.instanceKey, instanceKey),
            boundRepoCondition,
            or(
              and(inArray(feedbackGitLabIssues.syncStatus, ["synced", "conflict"]), deferredAssignment),
              and(
                inArray(feedbackGitLabIssues.syncStatus, ["pending", "failed"]),
                or(
                  deferredAssignment,
                  sql`EXISTS (
                    SELECT 1 FROM unnest(${feedbackGitLabIssues.dirtyFields}) AS f
                    WHERE f NOT IN (
                      SELECT jsonb_object_keys(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedReasons', '{}'::jsonb))
                      UNION
                      SELECT jsonb_array_elements_text(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedFields', '[]'::jsonb))
                    )
                  )`,
                  sql`EXISTS (
                    SELECT 1 FROM jsonb_object_keys(coalesce(${feedbackGitLabIssues.inFlightJson}->'attempts', '{}'::jsonb)) AS f
                    WHERE f NOT IN (
                      SELECT jsonb_object_keys(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedReasons', '{}'::jsonb))
                      UNION
                      SELECT jsonb_array_elements_text(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedFields', '[]'::jsonb))
                    )
                  )`,
                  sql`EXISTS (
                    SELECT 1 FROM jsonb_array_elements_text(coalesce(${feedbackGitLabIssues.inFlightJson}->'pendingRefreshFields', '[]'::jsonb)) AS f
                    WHERE f NOT IN (
                      SELECT jsonb_object_keys(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedReasons', '{}'::jsonb))
                      UNION
                      SELECT jsonb_array_elements_text(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedFields', '[]'::jsonb))
                    )
                  )`,
                ),
                or(
                  and(
                    isNotNull(feedbackGitLabIssues.nextAttemptAt),
                    lte(feedbackGitLabIssues.nextAttemptAt, nowIso),
                  ),
                  // R15-P2-01: if this repo IS now in `boundGitLabProjectIds` and the row was paused
                  // specifically because it was unbound, automatically re-claim its pending verification/sync work!
                  and(
                    eq(feedbackGitLabIssues.syncStatus, "failed"),
                    isNull(feedbackGitLabIssues.nextAttemptAt),
                    eq(feedbackGitLabIssues.lastError, UNBOUND_REPO_SYNC_ERROR),
                  ),
                ),
              ),
              and(
                sql`coalesce(${feedbackGitLabIssues.inFlightJson}->'attempts', '{}'::jsonb) <> '{}'::jsonb`,
                isNotNull(feedbackGitLabIssues.leaseExpiresAt),
                lte(feedbackGitLabIssues.leaseExpiresAt, nowIso),
              ),
            ),
            or(isNull(feedbackGitLabIssues.leaseExpiresAt), lte(feedbackGitLabIssues.leaseExpiresAt, nowIso)),
            // R22-P2-01: enforce durable server HTTP 429 rate-limit deadline across ALL claim paths!
            sql`(${feedbackGitLabIssues.inFlightJson}->>'rateLimitedUntil' IS NULL OR (${feedbackGitLabIssues.inFlightJson}->>'rateLimitedUntil')::timestamptz <= ${nowIso}::timestamptz)`,
          ))
          .orderBy(asc(feedbackGitLabIssues.nextAttemptAt), asc(feedbackGitLabIssues.updatedAt))
          .limit(limit)
          .for("update", { skipLocked: true });

        if (!candidates.length) return [];
        const claimed: ClaimedOutboundGitLabIssue[] = [];

        for (const row of candidates) {
          const leaseToken = randomUUID();
          const dirtyFields = normalizeSyncFields(row.sync.dirtyFields);
          const uploadCacheMap = await loadGitLabUploadCacheInTx(tx, {
            teamId: row.sync.teamId,
            instanceKey: row.sync.instanceKey,
            gitlabProjectId: row.sync.gitlabProjectId,
            markdown: row.description,
          });
          const localDescription = normalizeDescriptionForGitLab(row.description, uploadCacheMap);
          const localState: "opened" | "closed" = row.stage === "closed" ? "closed" : "opened";

          // R23-P1-03: when a new Worker actually takes over an expired lease, convert any prior worker's
          // unfinished `"sending"` / `"echo_observed"` attempts to `"uncertain"` atomically with the new leaseToken!
          let updatedInFlightJson: FeedbackGitLabInFlightSnapshot | undefined;
          if (row.sync.inFlightJson?.attempts) {
            const clonedAttempts = cloneFieldAttempts(row.sync.inFlightJson.attempts);
            let converted = false;
            for (const field of gitLabSyncFields) {
              const entry = clonedAttempts[field];
              if (entry && (entry.state === "sending" || entry.state === "echo_observed") && entry.leaseToken !== leaseToken) {
                entry.state = "uncertain";
                converted = true;
              }
            }
            if (converted) {
              updatedInFlightJson = buildInFlightSnapshot({
                attempts: clonedAttempts,
                pendingRefreshFields: row.sync.inFlightJson.pendingRefreshFields,
                pausedReasons: normalizePausedReasons(row.sync.inFlightJson),
                fieldObservedUpdatedAt: row.sync.inFlightJson.fieldObservedUpdatedAt,
                rowExternalUpdatedAt: row.sync.externalUpdatedAt,
                deferredAssigneeCheck: Boolean(row.sync.inFlightJson.deferredAssigneeCheck),
                remoteStateRevision: row.sync.inFlightJson.remoteStateRevision,
                externalAssigneesRevision: row.sync.inFlightJson.externalAssigneesRevision,
                maxConflictDetectedAtMs: row.sync.inFlightJson.maxConflictDetectedAtMs,
                missingTimestampRetries: row.sync.inFlightJson.missingTimestampRetries,
                rateLimitedUntil: row.sync.inFlightJson.rateLimitedUntil,
                nowMs: now.getTime(),
              });
            }
          }

          await tx.update(feedbackGitLabIssues).set({
            leaseToken,
            leaseExpiresAt: leaseIso,
            ...(updatedInFlightJson !== undefined ? { inFlightJson: updatedInFlightJson } : {}),
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabIssues.feedbackId, row.sync.feedbackId));

          claimed.push({
            feedbackId: row.sync.feedbackId,
            teamId: row.sync.teamId,
            issueKey: feedbackIssueKey(row.issueNumber),
            instanceKey: row.sync.instanceKey,
            gitlabProjectId: row.sync.gitlabProjectId,
            gitlabProjectPath: row.sync.gitlabProjectPath,
            issueIid: row.sync.issueIid,
            leaseToken,
            claimedRevision: row.sync.localRevision,
            dirtyFields,
            localTitle: row.title,
            localDescription,
            rawLocalDescription: row.description,
            localState,
            localAssigneeUserId: row.assigneeUserId ?? null,
            baseTitle: row.sync.baseTitle,
            baseDescription: row.sync.baseDescription,
            baseState: row.sync.baseState,
            baseAssigneeUserId: row.sync.baseAssigneeUserId ?? null,
            previousInFlightValues: extractAttemptValues(row.sync.inFlightJson?.attempts),
            pendingRefreshFields: normalizeSyncFields(row.sync.inFlightJson?.pendingRefreshFields),
            pausedFields: pausedFieldList(normalizePausedReasons(row.sync.inFlightJson)),
            deferredAssigneeCheck: Boolean(row.sync.inFlightJson?.deferredAssigneeCheck),
            externalAssigneeIds: row.sync.externalAssigneeIds ?? [],
            primaryGitlabAssigneeId: row.sync.primaryGitlabAssigneeId ?? null,
            claimedRemoteStateRevision: row.sync.inFlightJson?.remoteStateRevision ?? 0,
            externalAssigneesRevision: row.sync.inFlightJson?.externalAssigneesRevision ?? 0,
            externalUpdatedAt: row.sync.externalUpdatedAt ?? null,
            attempts: row.sync.attempts,
          });
        }
        return claimed;
      });
    },

    async checkOutboundIssueRateLimitBeforeGet(feedbackId: string, leaseToken: string) {
      return ports.database.transaction(async (tx) => {
        const [current] = await tx
          .select({
            leaseToken: feedbackGitLabIssues.leaseToken,
            nextAttemptAt: feedbackGitLabIssues.nextAttemptAt,
            inFlightJson: feedbackGitLabIssues.inFlightJson,
          })
          .from(feedbackGitLabIssues)
          .where(eq(feedbackGitLabIssues.feedbackId, feedbackId))
          .limit(1)
          .for("update");
        if (!current || current.leaseToken !== leaseToken) {
          return { allowed: false as const, reason: "leaseLost" as const };
        }
        const nowIso = feedbackNowIso();
        const rl = activeRateLimitedUntil(current.inFlightJson?.rateLimitedUntil);
        if (!rl) {
          return { allowed: true as const };
        }
        await tx.update(feedbackGitLabIssues).set({
          leaseToken: null,
          leaseExpiresAt: null,
          nextAttemptAt: applyRateLimitFloor(current.nextAttemptAt ?? nowIso, rl),
          updatedAt: nowIso,
        }).where(eq(feedbackGitLabIssues.feedbackId, feedbackId));
        return { allowed: false as const, reason: "rateLimited" as const };
      });
    },

    // R3-P1-01, R3-P1-02, R3-P1-09, R3-P2-03:
    // Acquires FOR UPDATE + FOR SHARE (same tx), THEN reads `new Date()`, verifies lease, repo binding,
    // revision, non-conflicted dirty fields, AND `expectedExternalAssigneeIds`; ONLY on full approval
    // records `pushedValues` into `inFlightJson` and renews lease!
    async verifyOutboundIssueBeforeWrite(input) {
      const leaseSeconds = input.leaseSeconds ?? 60;
      let visibleChangeTeamId: string | null = null;

      const result = await ports.database.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(feedbackGitLabIssues)
          .where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId))
          .limit(1)
          .for("update");
        if (!current) return { ok: false as const, reason: "notFound" as const };

        const bindingState = await inspectRepoBindingInTx(
          tx,
          current.teamId,
          current.instanceKey,
          current.gitlabProjectId,
          input.expectedProjectId,
          input.expectedBindingCreatedAt,
        );

        // R3-P2-03: sample clock AFTER acquiring row locks so lock-wait expiration is never missed.
        const now = new Date();
        const nowIso = now.toISOString();
        const renewedLeaseIso = new Date(now.getTime() + leaseSeconds * 1000).toISOString();

        if (current.leaseToken !== input.leaseToken || !isLeaseActive(current.leaseExpiresAt, now.getTime())) {
          return { ok: false as const, reason: "leaseLost" as const };
        }
        if (bindingState === "unbound") {
          if (
            current.syncStatus !== "failed" ||
            current.lastError !== UNBOUND_REPO_SYNC_ERROR ||
            current.nextAttemptAt !== null
          ) {
            visibleChangeTeamId = current.teamId;
          }
          await tx.update(feedbackGitLabIssues).set({
            syncStatus: "failed",
            lastError: UNBOUND_REPO_SYNC_ERROR,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
          return { ok: false as const, reason: "unbound" as const };
        }
        const currentRateLimitedUntil = activeRateLimitedUntil(current.inFlightJson?.rateLimitedUntil);
        if (bindingState === "rebound") {
          await tx.update(feedbackGitLabIssues).set({
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: applyRateLimitFloor(nowIso, currentRateLimitedUntil),
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
          return { ok: false as const, reason: "rebound" as const };
        }
        // R24-P2-03: if a concurrent webhook/GET recorded an HTTP 429 rate-limit window while this Worker's
        // GET was in flight, block PUT immediately and defer until `rateLimitedUntil`!
        if (currentRateLimitedUntil) {
          await tx.update(feedbackGitLabIssues).set({
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: applyRateLimitFloor(nowIso, currentRateLimitedUntil),
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
          return { ok: false as const, reason: "rateLimited" as const };
        }
        if (current.localRevision !== input.claimedRevision) {
          await tx.update(feedbackGitLabIssues).set({
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: applyRateLimitFloor(nowIso, currentRateLimitedUntil),
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
          return { ok: false as const, reason: "superseded" as const };
        }
        const currentDirty = new Set(normalizeSyncFields(current.dirtyFields));
        const currentConflicts = current.conflictJson ?? {};
        const currentPausedReasons = normalizePausedReasons(current.inFlightJson);
        for (const field of input.fieldsToPush) {
          if (currentPausedReasons[field]) {
            await tx.update(feedbackGitLabIssues).set({
              leaseToken: null,
              leaseExpiresAt: null,
              updatedAt: nowIso,
            }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
            return { ok: false as const, reason: "paused" as const };
          }
          if (currentConflicts[field] || !currentDirty.has(field)) {
            await tx.update(feedbackGitLabIssues).set({
              leaseToken: null,
              leaseExpiresAt: null,
              ...(current.inFlightJson?.deferredAssigneeCheck
                ? { nextAttemptAt: applyRateLimitFloor(current.nextAttemptAt ?? nowIso, currentRateLimitedUntil) }
                : {}),
              updatedAt: nowIso,
            }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
            return { ok: false as const, reason: "conflicted" as const };
          }
        }
        // R11-P1-02, R12-P1-03, R14-P1-01 & R15-P1-03: verify BOTH row-level & per-field timestamp validity
        // (rejecting both strictly older timestamps AND null updated_at when a valid baseline already exists!)
        // AND that remoteStateRevision / pendingRefreshFields have NOT advanced since GET started!
        const currentRemoteRev = current.inFlightJson?.remoteStateRevision ?? 0;
        const currentPendingList = normalizeSyncFields(current.inFlightJson?.pendingRefreshFields);
        const currentPendingSet = new Set(currentPendingList);
        const existingFieldObserved = normalizeFieldObservedUpdatedAt(
          current.inFlightJson?.fieldObservedUpdatedAt,
          current.externalUpdatedAt,
        );
        const currentExtMs = parseMs(current.externalUpdatedAt);
        const remoteGetExtMs = parseMs(input.remoteUpdatedAt);
        // R18-P2-02: compute missingTimestampRetries reset qualification ONCE against ALL active fields on the row
        // (shared by BOTH reject and success paths so an unrelated field passing pre-PUT NEVER wipes title's budget!).
        const gateActiveFields = collectActiveSyncFields({
          dirtyFields: normalizeSyncFields(current.dirtyFields),
          pendingRefreshFields: currentPendingList,
          attempts: current.inFlightJson?.attempts,
          pausedReasons: currentPausedReasons,
          deferredAssigneeCheck: Boolean(current.inFlightJson?.deferredAssigneeCheck),
        });
        const prevMissingTsRetries = current.inFlightJson?.missingTimestampRetries ?? 0;
        const gateQualifiesToResetMissingTs = shouldResetMissingTimestampRetries({
          rowExternalUpdatedAt: current.externalUpdatedAt,
          fieldObservedUpdatedAt: existingFieldObserved,
          incomingMs: remoteGetExtMs,
          activeFields: gateActiveFields,
        });
        const remoteGetMissingTsWithBaseline =
          remoteGetExtMs === null &&
          (
            currentExtMs !== null ||
            input.fieldsToPush.some((field) => effectiveFieldBaselineMs(current.externalUpdatedAt, existingFieldObserved[field]) !== null)
          );
        const remoteGetIsUnqualified =
          (currentExtMs !== null && remoteGetExtMs !== null && remoteGetExtMs < currentExtMs) ||
          remoteGetMissingTsWithBaseline ||
          input.fieldsToPush.some((field) =>
            isTimestampUnqualifiedAgainstBaseline(current.externalUpdatedAt, existingFieldObserved[field], remoteGetExtMs),
          );
        const remoteGetStrictlyNewer = currentExtMs === null
          ? remoteGetExtMs !== null
          : (remoteGetExtMs !== null && remoteGetExtMs > currentExtMs);
        const remoteRevChanged =
          input.observedRemoteStateRevision !== undefined &&
          currentRemoteRev !== input.observedRemoteStateRevision;
        const claimedPendingSet = input.claimedPendingRefreshFields !== undefined
          ? new Set(normalizeSyncFields(input.claimedPendingRefreshFields))
          : null;
        const fieldNewlyPendingRefresh = Boolean(
          claimedPendingSet &&
          input.fieldsToPush.some((field) => currentPendingSet.has(field) && !claimedPendingSet.has(field)),
        );
        const fieldStalePendingRefresh = remoteRevChanged && input.fieldsToPush.some(
          (field) => currentPendingSet.has(field),
        );
        if (remoteGetIsUnqualified || fieldNewlyPendingRefresh || fieldStalePendingRefresh || (remoteRevChanged && !remoteGetStrictlyNewer)) {
          const laggingRemoteWithoutDbChange = remoteGetIsUnqualified && !remoteRevChanged;
          const nextAttemptsCount = laggingRemoteWithoutDbChange ? current.attempts + 1 : current.attempts;
          const nextMissingTsRetries = remoteGetMissingTsWithBaseline && laggingRemoteWithoutDbChange
            ? prevMissingTsRetries + 1
            : (gateQualifiesToResetMissingTs ? 0 : prevMissingTsRetries);
          const haltMissingTs =
            remoteGetMissingTsWithBaseline &&
            laggingRemoteWithoutDbChange &&
            nextMissingTsRetries >= MAX_UNKNOWN_TIMESTAMP_RETRIES;
          const persistedMissingTsRetries = haltMissingTs ? 0 : nextMissingTsRetries;
          const nextInFlightForReject = persistedMissingTsRetries !== prevMissingTsRetries
            ? buildInFlightSnapshot({
                attempts: current.inFlightJson?.attempts,
                pendingRefreshFields: current.inFlightJson?.pendingRefreshFields,
                pausedReasons: currentPausedReasons,
                fieldObservedUpdatedAt: existingFieldObserved,
                rowExternalUpdatedAt: current.externalUpdatedAt,
                deferredAssigneeCheck: Boolean(current.inFlightJson?.deferredAssigneeCheck),
                remoteStateRevision: currentRemoteRev,
                externalAssigneesRevision: current.inFlightJson?.externalAssigneesRevision,
                maxConflictDetectedAtMs: current.inFlightJson?.maxConflictDetectedAtMs,
                missingTimestampRetries: persistedMissingTsRetries,
                rateLimitedUntil: current.inFlightJson?.rateLimitedUntil,
              })
            : undefined;
          if (haltMissingTs) {
            visibleChangeTeamId = current.teamId;
          }
          const rejectRateLimitedUntil = activeRateLimitedUntil(current.inFlightJson?.rateLimitedUntil);
          await tx.update(feedbackGitLabIssues).set({
            leaseToken: null,
            leaseExpiresAt: null,
            attempts: nextAttemptsCount,
            ...(nextInFlightForReject !== undefined ? { inFlightJson: nextInFlightForReject } : {}),
            ...(haltMissingTs
              ? { syncStatus: "failed" as const, lastError: MISSING_TIMESTAMP_MANUAL_ERROR, nextAttemptAt: null }
              : { nextAttemptAt: applyRateLimitFloor(laggingRemoteWithoutDbChange ? backoffIso(nextAttemptsCount) : nowIso, rejectRateLimitedUntil) }),
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
          return { ok: false as const, reason: "staleRemoteState" as const };
        }
        // R3-P1-01, R4-P1-01, R5-P1-02, R6-P1-02 & R15-P1-02: guard external collaborators using monotonic
        // `externalAssigneesRevision` AND per-field effective baseline (`evaluateFieldTimestampRelation` for
        // `assignee`) so even a same-timestamp lagging GET after a failed PUT `[A,C]@T3 -> [A]@T3` re-verifies!
        const currentAssigneesRev = current.inFlightJson?.externalAssigneesRevision ?? 0;
        if (input.claimedExternalAssigneeIds !== undefined && input.remoteExternalAssigneeIds !== undefined) {
          const dbChangedSinceClaim =
            !sameNumberSet(current.externalAssigneeIds, input.claimedExternalAssigneeIds) ||
            (input.claimedExternalAssigneesRevision !== undefined && currentAssigneesRev !== input.claimedExternalAssigneesRevision);
          const dbMatchesRemoteGet = sameNumberSet(current.externalAssigneeIds, input.remoteExternalAssigneeIds);
          const assigneeBaselineMs = effectiveFieldBaselineMs(current.externalUpdatedAt, existingFieldObserved.assignee);
          const dbNewerThanRemoteGet = assigneeBaselineMs !== null && remoteGetExtMs !== null && assigneeBaselineMs > remoteGetExtMs;
          const dbExtUpdatedAfterClaim =
            input.claimedExternalUpdatedAt !== undefined &&
            (current.externalUpdatedAt ?? null) !== (input.claimedExternalUpdatedAt ?? null) &&
            (currentExtMs === null || remoteGetExtMs === null || currentExtMs >= remoteGetExtMs);

          if (input.reverifiedAtAssigneesRevision !== undefined) {
            const changedDuringReRead = currentAssigneesRev !== input.reverifiedAtAssigneesRevision;
            if (changedDuringReRead || ((dbNewerThanRemoteGet || dbExtUpdatedAfterClaim) && !dbMatchesRemoteGet)) {
              await tx.update(feedbackGitLabIssues).set({
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: applyRateLimitFloor(nowIso, currentRateLimitedUntil),
                updatedAt: nowIso,
              }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
              return { ok: false as const, reason: "staleRemoteAssignees" as const };
            }
          } else {
            if ((dbChangedSinceClaim || dbNewerThanRemoteGet || dbExtUpdatedAfterClaim) && !dbMatchesRemoteGet) {
              await tx.update(feedbackGitLabIssues).set({
                leaseToken: null,
                leaseExpiresAt: null,
                nextAttemptAt: applyRateLimitFloor(nowIso, currentRateLimitedUntil),
                updatedAt: nowIso,
              }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
              return { ok: false as const, reason: "staleRemoteAssignees" as const };
            }
            const assigneeGetStrictlyNewer =
              evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.assignee, remoteGetExtMs) === "newer";
            if (!dbMatchesRemoteGet && !assigneeGetStrictlyNewer) {
              // Same-timestamp ambiguity (against either row or field baseline!): renew lease and return current revisions for verified single re-read.
              await tx.update(feedbackGitLabIssues).set({
                leaseExpiresAt: renewedLeaseIso,
                updatedAt: nowIso,
              }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
              return {
                ok: false as const,
                reason: "reverifyRemoteAssignees" as const,
                currentExternalAssigneesRevision: currentAssigneesRev,
                currentRemoteStateRevision: currentRemoteRev,
                currentPendingRefreshFields: currentPendingList,
              };
            }
          }
        }

        // Atomically advance base for any field whose prior uncertain PUT was just confirmed by GET,
        // persist per-field observed GET baseline timestamp (`fieldObservedUpdatedAt`, R13-P1-02) AND
        // observed external collaborator set (`externalAssigneeIds`, R15-P1-02), bump `remoteStateRevision`
        // whenever ANY observed fact advances (R15-P1-01), and stamp per-field `attempts`!
        const advancedBase = input.advancedBase;
        // R20-P2-01: advance ORF assignee base and GitLab primary assignee ID atomically as a pair.
        const hasAdvancedPrimaryGitLabId = Boolean(advancedBase && "primaryGitlabAssigneeId" in advancedBase);
        const nextAdvancedPrimaryGitLabId = hasAdvancedPrimaryGitLabId
          ? (advancedBase!.primaryGitlabAssigneeId ?? null)
          : (
              advancedBase && "assigneeUserId" in advancedBase && (advancedBase.assigneeUserId ?? null) === null
                ? null
                : undefined
            );
        const baseAdvanced = Boolean(
          (advancedBase && "title" in advancedBase && advancedBase.title !== undefined && advancedBase.title !== current.baseTitle) ||
          (advancedBase && "description" in advancedBase && advancedBase.description !== undefined && advancedBase.description !== current.baseDescription) ||
          (advancedBase && "state" in advancedBase && advancedBase.state !== undefined && advancedBase.state !== current.baseState) ||
          (advancedBase && "assigneeUserId" in advancedBase && (advancedBase.assigneeUserId ?? null) !== current.baseAssigneeUserId) ||
          (nextAdvancedPrimaryGitLabId !== undefined && nextAdvancedPrimaryGitLabId !== current.primaryGitlabAssigneeId),
        );
        const nextFieldObserved = normalizeFieldObservedUpdatedAt(
          current.inFlightJson?.fieldObservedUpdatedAt,
          current.externalUpdatedAt,
        );
        const nextPendingRefreshForGate = new Set<FeedbackGitLabSyncField>(currentPendingList);
        const nextAttempts = cloneFieldAttempts(current.inFlightJson?.attempts);
        // R21-P1-02 & R22-P1-04: if the verified pre-write GET already proved a non-pushed field's `committed_unverified`
        // attempt was superseded (`remoteGetExtMs > committedAt` with differing observed value), clear that expired
        // attempt atomically BEFORE PUT, advance that field's `fieldObservedUpdatedAt` floor (blocking older A@T2.5!),
        // AND register `pendingRefreshFields` so the field reconciles even if the upcoming independent PUT fails 422!
        const pushedFieldSet = new Set(input.fieldsToPush);
        let clearedSupersededCommittedAttempt = false;
        if (input.observedRemoteValues && remoteGetExtMs !== null) {
          for (const field of gitLabSyncFields) {
            if (pushedFieldSet.has(field)) continue;
            const entry = nextAttempts[field];
            if (!entry || entry.state !== "committed_unverified") continue;
            const committedMs = parseMs(entry.committedAt);
            if (committedMs === null || remoteGetExtMs <= committedMs) continue;
            if (isTimestampUnqualifiedAgainstBaseline(current.externalUpdatedAt, existingFieldObserved[field], remoteGetExtMs)) {
              continue;
            }
            const hasObserved = field === "title"
              ? input.observedRemoteValues.title !== undefined
              : field === "description"
                ? input.observedRemoteValues.description !== undefined
                : field === "state"
                  ? input.observedRemoteValues.state !== undefined
                  : "assigneeUserId" in input.observedRemoteValues;
            if (!hasObserved) continue;
            const observedVal = field === "title"
              ? input.observedRemoteValues.title
              : field === "description"
                ? input.observedRemoteValues.description
                : field === "state"
                  ? input.observedRemoteValues.state
                  : (input.observedRemoteValues.assigneeUserId ?? null);
            if (observedVal !== entry.value) {
              delete nextAttempts[field];
              clearedSupersededCommittedAttempt = true;
              if (input.remoteUpdatedAt) {
                const mergedTs = maxTimestampIso(nextFieldObserved[field], input.remoteUpdatedAt);
                if (mergedTs) nextFieldObserved[field] = mergedTs;
              }
              if (!currentPausedReasons[field]) {
                nextPendingRefreshForGate.add(field);
              }
            }
          }
        }
        for (const field of input.fieldsToPush) {
          if (input.remoteUpdatedAt) {
            const mergedTs = maxTimestampIso(nextFieldObserved[field], input.remoteUpdatedAt);
            if (mergedTs) nextFieldObserved[field] = mergedTs;
          }
          if (field === "title" && input.pushedValues.title !== undefined) {
            nextAttempts.title = { value: input.pushedValues.title, leaseToken: input.leaseToken, state: "sending" };
          } else if (field === "description" && input.pushedValues.description !== undefined) {
            nextAttempts.description = { value: input.pushedValues.description, leaseToken: input.leaseToken, state: "sending" };
          } else if (field === "state" && input.pushedValues.state !== undefined) {
            nextAttempts.state = { value: input.pushedValues.state, leaseToken: input.leaseToken, state: "sending" };
          } else if (field === "assignee" && "assigneeUserId" in input.pushedValues) {
            nextAttempts.assignee = { value: input.pushedValues.assigneeUserId ?? null, leaseToken: input.leaseToken, state: "sending" };
          }
        }
        const observedAssigneesChanged = Boolean(
          input.fieldsToPush.includes("assignee") &&
          input.remoteExternalAssigneeIds !== undefined &&
          !sameNumberSet(current.externalAssigneeIds, input.remoteExternalAssigneeIds),
        );
        const nextExternalAssigneesRev = observedAssigneesChanged ? currentAssigneesRev + 1 : currentAssigneesRev;
        const observedBaselineAdvanced =
          JSON.stringify(existingFieldObserved) !== JSON.stringify(normalizeFieldObservedUpdatedAt(nextFieldObserved, current.externalUpdatedAt));
        const nextRemoteRev = (baseAdvanced || observedBaselineAdvanced || observedAssigneesChanged || clearedSupersededCommittedAttempt)
          ? currentRemoteRev + 1
          : currentRemoteRev;
        const nextInFlight = buildInFlightSnapshot({
          attempts: nextAttempts,
          pendingRefreshFields: Array.from(nextPendingRefreshForGate),
          pausedReasons: currentPausedReasons,
          fieldObservedUpdatedAt: nextFieldObserved,
          rowExternalUpdatedAt: current.externalUpdatedAt,
          deferredAssigneeCheck: Boolean(current.inFlightJson?.deferredAssigneeCheck),
          remoteStateRevision: nextRemoteRev,
          externalAssigneesRevision: nextExternalAssigneesRev,
          maxConflictDetectedAtMs: current.inFlightJson?.maxConflictDetectedAtMs,
          missingTimestampRetries: gateQualifiesToResetMissingTs ? 0 : prevMissingTsRetries,
          rateLimitedUntil: current.inFlightJson?.rateLimitedUntil,
        });

        await tx.update(feedbackGitLabIssues).set({
          ...(advancedBase && "title" in advancedBase && advancedBase.title !== undefined ? { baseTitle: advancedBase.title } : {}),
          ...(advancedBase && "description" in advancedBase && advancedBase.description !== undefined ? { baseDescription: advancedBase.description } : {}),
          ...(advancedBase && "state" in advancedBase && advancedBase.state !== undefined ? { baseState: advancedBase.state } : {}),
          ...(advancedBase && "assigneeUserId" in advancedBase ? { baseAssigneeUserId: advancedBase.assigneeUserId ?? null } : {}),
          ...(nextAdvancedPrimaryGitLabId !== undefined ? { primaryGitlabAssigneeId: nextAdvancedPrimaryGitLabId } : {}),
          ...(observedAssigneesChanged && input.remoteExternalAssigneeIds !== undefined
            ? { externalAssigneeIds: [...input.remoteExternalAssigneeIds] }
            : {}),
          inFlightJson: nextInFlight,
          leaseExpiresAt: renewedLeaseIso,
          updatedAt: nowIso,
        }).where(eq(feedbackGitLabIssues.feedbackId, input.feedbackId));
        return {
          ok: true as const,
          remoteStateRevision: nextRemoteRev,
          externalAssigneesRevision: nextExternalAssigneesRev,
        };
      });

      if (visibleChangeTeamId) {
        await ports.realtime.publishFeedbackChanged({
          affectsProjects: true,
          feedbackId: input.feedbackId,
          scope: { storageScopeId: visibleChangeTeamId },
        });
      }
      return result;
    },

    async completeOutboundGitLabIssueSync(
      feedbackId: string,
      outcome: OutboundGitLabIssueCompletion,
    ): Promise<{ needsRefresh: boolean; unbound?: boolean }> {
      let teamIdToNotify: string | null = null;
      let shouldWakeOutbound = false;
      let needsRefresh = false;
      let detectedUnbound = false;

      await ports.database.transaction(async (tx) => {
        // Canonical lock order (`feedback` -> `feedback_gitlab_issues`) ALWAYS gives completion
        // direct access to live `feedback` + `feedback_gitlab_issues` without deadlocks.
        const [lockedFeedback] = await tx
          .select()
          .from(feedback)
          .where(eq(feedback.id, feedbackId))
          .limit(1)
          .for("update");

        const [current] = await tx
          .select()
          .from(feedbackGitLabIssues)
          .where(eq(feedbackGitLabIssues.feedbackId, feedbackId))
          .limit(1)
          .for("update");
        if (!current) return;
        if (current.leaseToken !== outcome.leaseToken) {
          return;
        }
        teamIdToNotify = current.teamId;

        // R9-P2-02: sample clock AFTER acquiring row locks so commit order matches conflict timestamps.
        const now = feedbackNowIso();
        const nowMs = parseMs(now) ?? Date.now();
        const putOutcome: OutboundGitLabPutOutcome = outcome.putOutcome ?? "not_attempted";
        const putAttempted = putOutcome !== "not_attempted";
        const revisionUnchanged = current.localRevision === outcome.claimedRevision;
        const remoteSnapshot = outcome.remoteSnapshot;
        const currentExtMs = parseMs(current.externalUpdatedAt);
        const outcomeExtMs = parseMs(remoteSnapshot?.externalUpdatedAt);
        const currentRemoteRev = current.inFlightJson?.remoteStateRevision ?? 0;
        const currentAssigneesRev = current.inFlightJson?.externalAssigneesRevision ?? 0;
        const existingFieldObserved = normalizeFieldObservedUpdatedAt(
          current.inFlightJson?.fieldObservedUpdatedAt,
          current.externalUpdatedAt,
        );
        const maxBaselineMs = maxEffectiveBaselineMs(current.externalUpdatedAt, existingFieldObserved);
        const snapshotStrictlyNewerThanAllBaselines = Boolean(
          remoteSnapshot && outcomeExtMs !== null && (maxBaselineMs === null || outcomeExtMs > maxBaselineMs),
        );
        const snapshotMissingTsWithBaseline = Boolean(
          remoteSnapshot && outcomeExtMs === null && maxBaselineMs !== null,
        );
        const remoteRevChanged =
          outcome.observedRemoteStateRevision !== undefined &&
          currentRemoteRev !== outcome.observedRemoteStateRevision;
        // R9-P1-01 / R9-P1-02 / R15-P1-01: any non-PUT GET whose observed remoteStateRevision changed while in flight
        // and whose timestamp is NOT strictly newer than EVERY effective baseline is provably stale and MUST be discarded.
        const issueSnapshotStale = Boolean(
          remoteSnapshot && (
            (currentExtMs !== null && outcomeExtMs !== null && outcomeExtMs < currentExtMs) ||
            (!putAttempted && !snapshotStrictlyNewerThanAllBaselines && remoteRevChanged)
          ),
        );

        const pushedSet = new Set<FeedbackGitLabSyncField>(putAttempted ? (outcome.attemptedFields ?? []) : []);
        const assigneeWasPushed = pushedSet.has("assignee");
        const assigneesRevChanged =
          outcome.observedExternalAssigneesRevision !== undefined &&
          currentAssigneesRev !== outcome.observedExternalAssigneesRevision;
        const assigneesMatchDb = Boolean(
          remoteSnapshot && sameNumberSet(current.externalAssigneeIds, remoteSnapshot.externalAssigneeIds),
        );
        const assigneeTsRelForStale = evaluateFieldTimestampRelation(
          current.externalUpdatedAt,
          existingFieldObserved.assignee,
          outcomeExtMs,
        );
        const assigneeSnapshotStale = Boolean(
          remoteSnapshot &&
          !issueSnapshotStale &&
          assigneeTsRelForStale !== "newer" &&
          assigneesRevChanged &&
          !(assigneeWasPushed && assigneesMatchDb),
        );

        const dirty = new Set<FeedbackGitLabSyncField>(normalizeSyncFields(current.dirtyFields));
        const conflicts: FeedbackGitLabConflictMap = { ...(current.conflictJson ?? {}) };
        const pendingRefresh = new Set<FeedbackGitLabSyncField>(
          normalizeSyncFields(current.inFlightJson?.pendingRefreshFields),
        );
        const pausedReasons = normalizePausedReasons(current.inFlightJson);
        const nextFieldObserved: FeedbackGitLabObservedUpdatedAtMap = { ...existingFieldObserved };
        const conflictHighWater = { ms: current.inFlightJson?.maxConflictDetectedAtMs };
        let nextBaseTitle = current.baseTitle;
        let nextBaseDescription = current.baseDescription;
        let nextBaseState = current.baseState;
        let nextBaseAssigneeUserId = current.baseAssigneeUserId;
        let nextPrimaryGitLabAssigneeId = current.primaryGitlabAssigneeId;
        let nextDeferredCheck = Boolean(current.inFlightJson?.deferredAssigneeCheck);
        let effectiveError = outcome.error ?? null;
        let effectivePermanentError = Boolean(outcome.permanentError);
        let effectiveIssueWidePermanentError = Boolean(outcome.issueWidePermanentError);
        let effectiveRevisionUnchanged = revisionUnchanged;
        let nextLocalRevision = current.localRevision;
        let appliedExternalAssignees: number[] | undefined;
        let bindingInvalid = false;
        let uncertainBackoffFromUnconfirmedGet = false;
        let anyFieldSkippedByOlderBaseline = false;
        let anyFieldSkippedMissingTs = false;
        let stateSnapshotSkipped = false;
        let manualAttentionError: string | null = null;

        // Step 1 (R9-P2-01, R13-P2-04 & R14-P1-05): verify repo binding batch BEFORE disposing attempts,
        // merging snapshots, or applying errors!
        if (Boolean(outcome.expectedProjectId || outcome.expectedBindingCreatedAt || !effectiveIssueWidePermanentError)) {
          const bindingState = await inspectRepoBindingInTx(
            tx,
            current.teamId,
            current.instanceKey,
            current.gitlabProjectId,
            outcome.expectedProjectId,
            outcome.expectedBindingCreatedAt,
          );
          if (bindingState === "unbound") {
            effectiveError = UNBOUND_REPO_SYNC_ERROR;
            effectivePermanentError = true;
            effectiveIssueWidePermanentError = true;
            effectiveRevisionUnchanged = true;
            bindingInvalid = true;
            detectedUnbound = true;
          } else if (bindingState === "rebound") {
            effectiveError = null;
            effectivePermanentError = false;
            effectiveIssueWidePermanentError = false;
            effectiveRevisionUnchanged = false;
            shouldWakeOutbound = true;
            bindingInvalid = true;
          }
        }

        // Step 2 (R8-P1-01/02, R9-03, R11-P1-01, R14-P1-05, R15-P1-04, R16-P1-01, R17-P1-01, R18-P1-01, R20-P1-01/02/03):
        // Explicit `putOutcome` decides attempt disposal cleanly without overlapping booleans:
        // - "rejected": GitLab explicitly rejected PUT (4xx other than 408) -> delete attempt immediately (no false echo!).
        // - "uncertain": Network/timeout/408/5xx -> transition to `"uncertain"` with field-level `nextCheckAt`.
        // - "committed_unverified" (or "committed_snapshot" with missing snapshot / missing `updated_at` against baseline):
        //   if `committedAt` (T2) is provably older than DB's field baseline (T3 > T2), delete attempt immediately (R20-P1-01)!
        //   otherwise store `"committed_unverified"` with `committedAt` and `nextCheckAt` + merge valid `committedAt` into baseline.
        // - "committed_snapshot" with valid non-older timestamp that cannot merge now (`bindingInvalid` or `assigneeSnapshotStale`):
        //   keep `"echo_verify"` + `pendingRefresh.add(field)` and record valid timestamp into `nextFieldObserved[field]`.
        const fieldTimestampRel: Record<FeedbackGitLabSyncField, FieldTimestampRelation> = {
          title: evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.title, outcomeExtMs),
          description: evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.description, outcomeExtMs),
          state: evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.state, outcomeExtMs),
          assignee: evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.assignee, outcomeExtMs),
        };
        const fieldMissingTsWithBaseline: Record<FeedbackGitLabSyncField, boolean> = {
          title: fieldTimestampRel.title === "unknown" && effectiveFieldBaselineMs(current.externalUpdatedAt, existingFieldObserved.title) !== null,
          description: fieldTimestampRel.description === "unknown" && effectiveFieldBaselineMs(current.externalUpdatedAt, existingFieldObserved.description) !== null,
          state: fieldTimestampRel.state === "unknown" && effectiveFieldBaselineMs(current.externalUpdatedAt, existingFieldObserved.state) !== null,
          assignee: fieldTimestampRel.assignee === "unknown" && effectiveFieldBaselineMs(current.externalUpdatedAt, existingFieldObserved.assignee) !== null,
        };
        const prevAttempts = cloneFieldAttempts(current.inFlightJson?.attempts);
        const nextAttempts = cloneFieldAttempts(current.inFlightJson?.attempts);
        const rejectedEchoRefreshFields = new Set<FeedbackGitLabSyncField>();
        let putBecameUncertain = false;
        const initialPutBackoffAt = backoffIso(1);
        const putCommittedTs = outcome.putCommittedUpdatedAt ?? remoteSnapshot?.externalUpdatedAt ?? null;
        const putCommittedMs = parseMs(putCommittedTs);
        const makeEchoVerifyAttempt = <T,>(value: T): FeedbackGitLabFieldAttempt<T> => ({
          value,
          leaseToken: outcome.leaseToken,
          state: "echo_verify",
          // R25-P1-01 (R26-03): preserve verified `committedAt` on `echo_verify` so any late out-of-order
          // differing snapshot `E@T3 > T2` arriving before the verify GET immediately clears the superseded echo!
          ...(putCommittedTs && putCommittedMs !== null ? { committedAt: putCommittedTs } : {}),
        });

        // R25-P1-03: resolve complete remoteSnapshot assignee ONCE before Step 2 so BOTH Step 2 (verifying
        // whether HTTP 200 actually applied our target value) and Step 3 share one exact active-member lookup!
        let resolvedRemoteAssignee: string | null = null;
        let resolvedRemotePrimaryGitLabId: number | null = null;
        let resolvedAdoptedAssigneeName: string | null = null;
        if (remoteSnapshot) {
          const candidates = remoteSnapshot.assigneeCandidates?.length
            ? remoteSnapshot.assigneeCandidates
            : remoteSnapshot.primaryAssigneeUserId
              ? [{ gitlabUserId: remoteSnapshot.primaryGitlabAssigneeId ?? 0, orfUserId: remoteSnapshot.primaryAssigneeUserId }]
              : [];
          if (candidates.length > 0) {
            const activeMembers = await ports.userDirectory.listActiveMembers(
              { storageScopeId: current.teamId },
              tx,
              candidates.map((candidate) => candidate.orfUserId),
            );
            const activeById = new Map(activeMembers.map((member) => [member.id, member]));
            const chosen = candidates.find((candidate) => activeById.has(candidate.orfUserId));
            if (chosen) {
              resolvedRemoteAssignee = chosen.orfUserId;
              resolvedRemotePrimaryGitLabId = chosen.gitlabUserId > 0
                ? chosen.gitlabUserId
                : remoteSnapshot.primaryGitlabAssigneeId;
              resolvedAdoptedAssigneeName = activeById.get(chosen.orfUserId)?.name ?? null;
            }
          }
        }
        const snapshotTitleTrimmed = remoteSnapshot ? normalizeGitLabIssueTitle(remoteSnapshot.title) : "";
        const snapshotDescNormalized = remoteSnapshot ? normalizeDescriptionForGitLab(remoteSnapshot.description) : "";

        for (const field of gitLabSyncFields) {
          const entry = nextAttempts[field];
          if (!entry) continue;
          if (entry.leaseToken === outcome.leaseToken) {
            const observedDiffMs = parseMs(entry.observedDifferentAt);
            // R24-P1-01/02: `observedDifferentAt > putCommittedMs` proves THIS field's committed PUT (`T2`)
            // was overwritten by a real subsequent remote edit (`E@T3`, T3 > T2).
            const provenSupersededOnField = Boolean(
              putCommittedMs !== null &&
              observedDiffMs !== null &&
              observedDiffMs > putCommittedMs,
            );
            // R25-P1-03 (R26-06/07): when GitLab returned a complete HTTP 200 snapshot whose field value
            // explicitly DIFFERS from what we sent (`X@T2` instead of `B`, or `[D,C]@T2` instead of `[B,C]`),
            // our PUT definitely did NOT achieve `entry.value`, so NEVER claim subsequent real `B@T3` as echo!
            const snapshotProvedUnapplied = Boolean(
              putOutcome === "committed_snapshot" &&
              remoteSnapshot && (
                field === "title"
                  ? (snapshotTitleTrimmed.length > 0 && snapshotTitleTrimmed !== entry.value)
                  : field === "description"
                    ? snapshotDescNormalized !== entry.value
                    : field === "state"
                      ? remoteSnapshot.state !== entry.value
                      : resolvedRemoteAssignee !== entry.value
              ),
            );
            if (entry.state === "echo_observed" && putOutcome === "rejected") {
              // R21-P1-01, R22-P1-01/02/03, R22-P2-03 & R23-P2-01: owning PUT was explicitly rejected by GitLab!
              delete nextAttempts[field];
              rejectedEchoRefreshFields.add(field);
              if (!pausedReasons[field]) {
                pendingRefresh.add(field);
                needsRefresh = true;
              }
            } else if (putOutcome === "uncertain") {
              entry.state = "uncertain";
              entry.nextCheckAt = initialPutBackoffAt;
              putBecameUncertain = true;
            } else if (
              putOutcome === "committed_unverified" ||
              (putOutcome === "committed_snapshot" && (!remoteSnapshot || fieldMissingTsWithBaseline[field]))
            ) {
              const committedRel = evaluateFieldTimestampRelation(
                current.externalUpdatedAt,
                existingFieldObserved[field],
                putCommittedMs,
              );
              if (snapshotProvedUnapplied || (committedRel === "older" && provenSupersededOnField)) {
                const wasEchoObserved = entry.state === "echo_observed";
                delete nextAttempts[field];
                if (wasEchoObserved && !pausedReasons[field]) {
                  pendingRefresh.add(field);
                  needsRefresh = true;
                }
              } else if (committedRel === "older") {
                (nextAttempts as Record<string, unknown>)[field] = makeEchoVerifyAttempt(entry.value);
                if (!pausedReasons[field]) {
                  pendingRefresh.add(field);
                  needsRefresh = true;
                }
              } else {
                entry.state = "committed_unverified";
                entry.committedAt = putCommittedMs !== null ? putCommittedTs : null;
                entry.nextCheckAt = initialPutBackoffAt;
                putBecameUncertain = true;
                if (putCommittedTs && putCommittedMs !== null) {
                  const mergedTs = maxTimestampIso(nextFieldObserved[field], putCommittedTs);
                  if (mergedTs) nextFieldObserved[field] = mergedTs;
                }
              }
            } else if (
              putOutcome === "committed_snapshot" &&
              !outcome.error && (
                issueSnapshotStale ||
                fieldTimestampRel[field] === "older" ||
                bindingInvalid ||
                (field === "assignee" && assigneeWasPushed && assigneeSnapshotStale)
              )
            ) {
              if (provenSupersededOnField || snapshotProvedUnapplied) {
                const wasEchoObserved = entry.state === "echo_observed";
                delete nextAttempts[field];
                if (wasEchoObserved && !pausedReasons[field]) {
                  pendingRefresh.add(field);
                  needsRefresh = true;
                }
              } else {
                (nextAttempts as Record<string, unknown>)[field] = makeEchoVerifyAttempt(entry.value);
                if (!pausedReasons[field]) {
                  pendingRefresh.add(field);
                  needsRefresh = true;
                }
                if (remoteSnapshot?.externalUpdatedAt && fieldTimestampRel[field] !== "older" && fieldTimestampRel[field] !== "unknown") {
                  const mergedTs = maxTimestampIso(nextFieldObserved[field], remoteSnapshot.externalUpdatedAt);
                  if (mergedTs) nextFieldObserved[field] = mergedTs;
                }
              }
            } else {
              delete nextAttempts[field];
            }
          } else if (entry.state === "sending" || entry.state === "echo_observed") {
            entry.state = "uncertain";
            entry.nextCheckAt = entry.nextCheckAt ?? initialPutBackoffAt;
          }
        }

        if (!bindingInvalid && remoteSnapshot && !issueSnapshotStale && lockedFeedback) {
          const hasRemoteActor = Boolean(outcome.remoteActor?.botUserId);
          const feedbackPatch: Partial<typeof feedback.$inferInsert> = {};
          let titleChanged = false;
          let descriptionChanged = false;
          let stageChanged = false;
          let assigneeChanged = false;
          let nextStage: FeedbackStage = lockedFeedback.stage;
          let adoptedAssigneeName: string | null = null;

          // R22-P2-02: never substitute local `lockedFeedback.title` for a blank remote title!
          const remoteTitle = remoteSnapshot.title.trim();
          const hasValidRemoteTitle = remoteTitle.length > 0;
          const normalizedRemoteDesc = normalizeDescriptionForGitLab(remoteSnapshot.description);
          const uploadCacheMap = await loadGitLabUploadCacheInTx(tx, {
            teamId: current.teamId,
            instanceKey: current.instanceKey,
            gitlabProjectId: current.gitlabProjectId,
            markdown: lockedFeedback.description,
          });
          const normalizedLocalDesc = normalizeDescriptionForGitLab(lockedFeedback.description, uploadCacheMap);
          const localState: "opened" | "closed" = lockedFeedback.stage === "closed" ? "closed" : "opened";

          // R21-P1-03: field's own `nextCheckAt` is the SOLE authority for whether check budget may be consumed!
          // Unexpired reads (from unrelated field retries/429s OR repeated edits on the same field) may still
          // confirm an echo or causally supersede `committed_unverified`, yet NEVER burn `reconcileChecks` early!
          const handleUncertainUnconfirmed = (field: FeedbackGitLabSyncField): boolean => {
            const entry = nextAttempts[field];
            if (!entry || (entry.state !== "uncertain" && entry.state !== "committed_unverified")) return false;
            const entryNextCheckMs = parseMs(entry.nextCheckAt);
            if (entryNextCheckMs !== null && entryNextCheckMs > nowMs) {
              return false;
            }
            const nextChecks = (entry.reconcileChecks ?? 0) + 1;
            if (nextChecks < MAX_UNCERTAIN_RECONCILE_CHECKS) {
              entry.reconcileChecks = nextChecks;
              entry.nextCheckAt = backoffIso(nextChecks + 1);
              uncertainBackoffFromUnconfirmedGet = true;
              return false;
            }
            // R10-P2-01, R11-P1-04, R13-P2-05 & R18-P1-01: clear stale echo identity AND record field in
            // `pausedReasons` with the exact reason (timeout vs committed missing-ts PUT) so automatic ticks pause!
            const pauseReason = entry.state === "committed_unverified"
              ? UNVERIFIED_PUT_MANUAL_ERROR
              : DEFAULT_MANUAL_ATTENTION_ERROR;
            delete nextAttempts[field];
            pendingRefresh.delete(field);
            pausedReasons[field] = pauseReason;
            manualAttentionError = pauseReason;
            return true;
          };

          const fieldIsAuthoritativeRefresh = (field: FeedbackGitLabSyncField) =>
            pendingRefresh.has(field) && !pausedReasons[field] && !putAttempted && !remoteRevChanged;
          // R14-P1-03: an already-consumed PUT (`prevAttempts[field]?.leaseToken !== outcome.leaseToken`)
          // no longer holds write authority to confirm dirty or fabricate a conflict on a stale same-ts snapshot!
          const fieldStillOwnedByPut = (field: FeedbackGitLabSyncField) =>
            Boolean(pushedSet.has(field) && prevAttempts[field]?.leaseToken === outcome.leaseToken);
          // R12-P1-02: a snapshot is qualified to confirm/clear existing `pendingRefresh` or un-matched
          // `echo_verify` ONLY when DB remoteStateRevision did NOT advance while this request was in flight!
          const outboundCanConfirmRefresh = !remoteRevChanged;
          const canConfirmDirtyForField = (field: FeedbackGitLabSyncField, fieldStrictlyNewer: boolean) =>
            !(pendingRefresh.has(field) && remoteRevChanged) && (
              fieldStrictlyNewer ||
              !remoteRevChanged ||
              (fieldStillOwnedByPut(field) && revisionUnchanged)
            );

          // 1. Title (R14-P1-01, R15-P1-03 & R22-P2-02: skip if older, timestamp-less against baseline, OR blank!)
          const titleTsRel = evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.title, outcomeExtMs);
          if (!hasValidRemoteTitle) {
            if (fieldStillOwnedByPut("title") && prevAttempts.title) {
              nextAttempts.title = {
                value: prevAttempts.title.value,
                leaseToken: outcome.leaseToken,
                state: "committed_unverified",
                committedAt: putCommittedMs !== null ? putCommittedTs : null,
                nextCheckAt: initialPutBackoffAt,
              };
              putBecameUncertain = true;
            } else if (!pausedReasons.title) {
              pendingRefresh.add("title");
              needsRefresh = true;
            }
          } else if (isTimestampUnqualifiedAgainstBaseline(current.externalUpdatedAt, existingFieldObserved.title, outcomeExtMs)) {
            anyFieldSkippedByOlderBaseline = true;
            if (titleTsRel === "unknown") anyFieldSkippedMissingTs = true;
          } else {
            const titleStrictlyNewer = titleTsRel === "newer";
            const titleWasDirty = dirty.has("title");
            const prevTitleConflict = conflicts.title;
            const titleAuthRefresh = fieldIsAuthoritativeRefresh("title");
            const titleOwnedPut = fieldStillOwnedByPut("title");
            const titleRes = reconcileSingleField({
              field: "title",
              mode: "outbound",
              now,
              conflictHighWater,
              baseVal: current.baseTitle,
              localVal: normalizeGitLabIssueTitle(lockedFeedback.title),
              remoteVal: remoteTitle,
              dirty,
              conflicts,
              attempt: prevAttempts.title,
              attemptState: prevAttempts.title
                ? effectiveAttemptState(prevAttempts.title, outcome.leaseToken)
                : null,
              canAdoptCleanRemote: hasRemoteActor && (titleStrictlyNewer || titleAuthRefresh),
              canUpdateConflict: titleStrictlyNewer || titleAuthRefresh,
              canConfirmRefresh: outboundCanConfirmRefresh,
              incomingTimestampMs: outcomeExtMs,
              causalWriteConfirmed: Boolean(putOutcome === "committed_snapshot" && !outcome.error && !titleOwnedPut),
              canConfirmDirty: canConfirmDirtyForField("title", titleStrictlyNewer),
              wasPushed: titleOwnedPut,
              hasPushedVal: Boolean(outcome.attemptedValues && "title" in outcome.attemptedValues),
              pushedVal: outcome.attemptedValues?.title,
              canRecordNewConflict: titleStrictlyNewer || titleOwnedPut || titleAuthRefresh,
              currentLeaseToken: outcome.leaseToken,
            });
            nextBaseTitle = titleRes.nextBase;
            let titleExhausted = false;
            if (titleRes.retainEchoVerify && prevAttempts.title && prevAttempts.title.leaseToken === outcome.leaseToken) {
              nextAttempts.title = makeEchoVerifyAttempt(prevAttempts.title.value);
            } else if (titleRes.deleteAttempt) {
              delete nextAttempts.title;
            } else if (titleRes.uncertainUnconfirmed) {
              titleExhausted = handleUncertainUnconfirmed("title");
            }
            if (
              !titleExhausted &&
              shouldReleasePausedField({
                canConfirm: outboundCanConfirmRefresh || titleStrictlyNewer,
                wasDirty: titleWasDirty,
                isDirty: dirty.has("title"),
                conflictTransitioned: didConflictTransition(prevTitleConflict, conflicts.title),
                adoptedRemote: titleRes.adoptRemote,
              })
            ) {
              delete pausedReasons.title;
            }
            if (!titleExhausted && !pausedReasons.title && titleRes.refreshDisposition === "request") {
              pendingRefresh.add("title");
              needsRefresh = true;
            } else if (titleRes.refreshDisposition === "confirmed" && !titleExhausted) {
              pendingRefresh.delete("title");
            }
            if (titleRes.requeuedByEcho) {
              nextLocalRevision += 1;
              effectiveRevisionUnchanged = false;
              shouldWakeOutbound = true;
            }
            if (titleRes.adoptRemote) {
              feedbackPatch.title = remoteTitle;
              titleChanged = true;
            }
          }

          // 2. Description
          const descTsRel = evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.description, outcomeExtMs);
          if (isTimestampUnqualifiedAgainstBaseline(current.externalUpdatedAt, existingFieldObserved.description, outcomeExtMs)) {
            anyFieldSkippedByOlderBaseline = true;
            if (descTsRel === "unknown") anyFieldSkippedMissingTs = true;
          } else {
            const descStrictlyNewer = descTsRel === "newer";
            const descWasDirty = dirty.has("description");
            const prevDescConflict = conflicts.description;
            const descAuthRefresh = fieldIsAuthoritativeRefresh("description");
            const descOwnedPut = fieldStillOwnedByPut("description");
            const descRes = reconcileSingleField({
              field: "description",
              mode: "outbound",
              now,
              conflictHighWater,
              baseVal: current.baseDescription,
              localVal: normalizedLocalDesc,
              remoteVal: normalizedRemoteDesc,
              dirty,
              conflicts,
              attempt: prevAttempts.description,
              attemptState: prevAttempts.description
                ? effectiveAttemptState(prevAttempts.description, outcome.leaseToken)
                : null,
              canAdoptCleanRemote: hasRemoteActor && (descStrictlyNewer || descAuthRefresh),
              canUpdateConflict: descStrictlyNewer || descAuthRefresh,
              canConfirmRefresh: outboundCanConfirmRefresh,
              incomingTimestampMs: outcomeExtMs,
              causalWriteConfirmed: Boolean(putOutcome === "committed_snapshot" && !outcome.error && !descOwnedPut),
              canConfirmDirty: canConfirmDirtyForField("description", descStrictlyNewer),
              wasPushed: descOwnedPut,
              hasPushedVal: Boolean(outcome.attemptedValues && "description" in outcome.attemptedValues),
              pushedVal: outcome.attemptedValues?.description,
              canRecordNewConflict: descStrictlyNewer || descOwnedPut || descAuthRefresh,
              currentLeaseToken: outcome.leaseToken,
            });
            nextBaseDescription = descRes.nextBase;
            let descExhausted = false;
            if (descRes.retainEchoVerify && prevAttempts.description && prevAttempts.description.leaseToken === outcome.leaseToken) {
              nextAttempts.description = makeEchoVerifyAttempt(prevAttempts.description.value);
            } else if (descRes.deleteAttempt) {
              delete nextAttempts.description;
            } else if (descRes.uncertainUnconfirmed) {
              descExhausted = handleUncertainUnconfirmed("description");
            }
            if (
              !descExhausted &&
              shouldReleasePausedField({
                canConfirm: outboundCanConfirmRefresh || descStrictlyNewer,
                wasDirty: descWasDirty,
                isDirty: dirty.has("description"),
                conflictTransitioned: didConflictTransition(prevDescConflict, conflicts.description),
                adoptedRemote: descRes.adoptRemote,
              })
            ) {
              delete pausedReasons.description;
            }
            if (!descExhausted && !pausedReasons.description && descRes.refreshDisposition === "request") {
              pendingRefresh.add("description");
              needsRefresh = true;
            } else if (descRes.refreshDisposition === "confirmed" && !descExhausted) {
              pendingRefresh.delete("description");
            }
            if (descRes.requeuedByEcho) {
              nextLocalRevision += 1;
              effectiveRevisionUnchanged = false;
              shouldWakeOutbound = true;
            }
            if (descRes.adoptRemote) {
              feedbackPatch.description = mergeRemoteDescriptionPreservingOrfAttachments(
                lockedFeedback.description,
                remoteSnapshot.description,
                uploadCacheMap,
              );
              descriptionChanged = true;
            }
          }

          // 3. State
          const stateTsRel = evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.state, outcomeExtMs);
          if (isTimestampUnqualifiedAgainstBaseline(current.externalUpdatedAt, existingFieldObserved.state, outcomeExtMs)) {
            anyFieldSkippedByOlderBaseline = true;
            stateSnapshotSkipped = true;
            if (stateTsRel === "unknown") anyFieldSkippedMissingTs = true;
          } else {
            const stateStrictlyNewer = stateTsRel === "newer";
            const stateWasDirty = dirty.has("state");
            const prevStateConflict = conflicts.state;
            const stateAuthRefresh = fieldIsAuthoritativeRefresh("state");
            const stateOwnedPut = fieldStillOwnedByPut("state");
            const stateRes = reconcileSingleField({
              field: "state",
              mode: "outbound",
              now,
              conflictHighWater,
              baseVal: current.baseState,
              localVal: localState,
              remoteVal: remoteSnapshot.state,
              dirty,
              conflicts,
              attempt: prevAttempts.state,
              attemptState: prevAttempts.state
                ? effectiveAttemptState(prevAttempts.state, outcome.leaseToken)
                : null,
              canAdoptCleanRemote: hasRemoteActor && (stateStrictlyNewer || stateAuthRefresh),
              canUpdateConflict: stateStrictlyNewer || stateAuthRefresh,
              canConfirmRefresh: outboundCanConfirmRefresh,
              incomingTimestampMs: outcomeExtMs,
              causalWriteConfirmed: Boolean(putOutcome === "committed_snapshot" && !outcome.error && !stateOwnedPut),
              canConfirmDirty: canConfirmDirtyForField("state", stateStrictlyNewer),
              wasPushed: stateOwnedPut,
              hasPushedVal: Boolean(outcome.attemptedValues && "state" in outcome.attemptedValues),
              pushedVal: outcome.attemptedValues?.state,
              canRecordNewConflict: stateStrictlyNewer || stateOwnedPut || stateAuthRefresh,
              currentLeaseToken: outcome.leaseToken,
            });
            nextBaseState = stateRes.nextBase;
            let stateExhausted = false;
            if (stateRes.retainEchoVerify && prevAttempts.state && prevAttempts.state.leaseToken === outcome.leaseToken) {
              nextAttempts.state = makeEchoVerifyAttempt(prevAttempts.state.value);
            } else if (stateRes.deleteAttempt) {
              delete nextAttempts.state;
            } else if (stateRes.uncertainUnconfirmed) {
              stateExhausted = handleUncertainUnconfirmed("state");
            }
            if (
              !stateExhausted &&
              shouldReleasePausedField({
                canConfirm: outboundCanConfirmRefresh || stateStrictlyNewer,
                wasDirty: stateWasDirty,
                isDirty: dirty.has("state"),
                conflictTransitioned: didConflictTransition(prevStateConflict, conflicts.state),
                adoptedRemote: stateRes.adoptRemote,
              })
            ) {
              delete pausedReasons.state;
            }
            if (!stateExhausted && !pausedReasons.state && stateRes.refreshDisposition === "request") {
              pendingRefresh.add("state");
              needsRefresh = true;
            } else if (stateRes.refreshDisposition === "confirmed" && !stateExhausted) {
              pendingRefresh.delete("state");
            }
            if (stateRes.requeuedByEcho) {
              nextLocalRevision += 1;
              effectiveRevisionUnchanged = false;
              shouldWakeOutbound = true;
            }
            if (stateRes.adoptRemote) {
              if (remoteSnapshot.state === "closed" && lockedFeedback.stage !== "closed") {
                nextStage = "closed";
                feedbackPatch.stage = "closed";
                feedbackPatch.resolution = "resolved";
                feedbackPatch.closedAt = remoteSnapshot.closedAt ?? remoteSnapshot.externalUpdatedAt ?? now;
                feedbackPatch.closedByUserId = remoteSnapshot.closedByUserId ?? outcome.remoteActor!.botUserId;
                stageChanged = true;
              } else if (remoteSnapshot.state === "opened" && lockedFeedback.stage === "closed") {
                const adopt = lockedFeedback.teamAdopted || Boolean(lockedFeedback.assigneeUserId);
                nextStage = adopt ? "open" : "triage";
                feedbackPatch.stage = nextStage;
                feedbackPatch.resolution = null;
                feedbackPatch.closedAt = null;
                feedbackPatch.closedByUserId = null;
                stageChanged = true;
              }
            }
          }

          // 4. Assignee (skipped when unqualified against `fieldObservedUpdatedAt.assignee`, `assigneeSnapshotStale`,
          // or same-timestamp cross-field assignee/primary-order divergence without dedicated assignee verification — R16-P1-02 & R17-P1-02!)
          const assigneeTsRel = evaluateFieldTimestampRelation(current.externalUpdatedAt, existingFieldObserved.assignee, outcomeExtMs);
          const assigneeAuthRefresh = fieldIsAuthoritativeRefresh("assignee");
          const assigneeOwnedPut = fieldStillOwnedByPut("assignee");
          if (isTimestampUnqualifiedAgainstBaseline(current.externalUpdatedAt, existingFieldObserved.assignee, outcomeExtMs)) {
            anyFieldSkippedByOlderBaseline = true;
            if (assigneeTsRel === "unknown") anyFieldSkippedMissingTs = true;
          } else if (assigneeSnapshotStale) {
            if (assigneeWasPushed && !pausedReasons.assignee) {
              pendingRefresh.add("assignee");
              needsRefresh = true;
            }
          } else {
            const effectiveRemoteAssignee = resolvedRemoteAssignee;
            const effectiveRemotePrimaryGitLabId = resolvedRemotePrimaryGitLabId;
            adoptedAssigneeName = resolvedAdoptedAssigneeName;

            const unverifiedSameTsAssigneeDiff = Boolean(
              assigneeTsRel === "equal" &&
              assigneeSnapshotDiffersFromDb({
                existingExternalAssigneeIds: current.externalAssigneeIds,
                incomingExternalAssigneeIds: remoteSnapshot.externalAssigneeIds,
                existingPrimaryGitLabAssigneeId: current.primaryGitlabAssigneeId,
                incomingPrimaryGitLabAssigneeId: effectiveRemotePrimaryGitLabId,
                existingBaseAssigneeUserId: current.baseAssigneeUserId,
                incomingEffectiveAssigneeUserId: effectiveRemoteAssignee,
              }) &&
              !assigneeAuthRefresh &&
              !assigneeOwnedPut &&
              !nextDeferredCheck &&
              !prevAttempts.assignee,
            );
            if (unverifiedSameTsAssigneeDiff) {
              // R21-P2-02: preserve protected DB collaborators without re-enrolling a paused assignee into automatic pendingRefresh!
              if (!pausedReasons.assignee) {
                pendingRefresh.add("assignee");
                needsRefresh = true;
              }
            } else {
              // R18-P1-03 & R19-P1-02: shared collaborator-set qualification (identical to inbound!).
              const collaboratorSetUnverifiedSameTs = isCollaboratorSetUnverifiedSameTs({
                assigneeTsRel,
                existingExternalAssigneeIds: current.externalAssigneeIds,
                incomingExternalAssigneeIds: remoteSnapshot.externalAssigneeIds,
                existingPrimaryGitLabAssigneeId: current.primaryGitlabAssigneeId,
                incomingPrimaryGitLabAssigneeId: effectiveRemotePrimaryGitLabId,
                isDedicatedAssigneeRefresh: assigneeAuthRefresh,
                isOwnAssigneePut: assigneeOwnedPut,
                hadActiveAssigneeAttempt: Boolean(prevAttempts.assignee),
              });
              if (!collaboratorSetUnverifiedSameTs) {
                appliedExternalAssignees = remoteSnapshot.externalAssigneeIds;
              }

              const assigneeStrictlyNewer = assigneeTsRel === "newer";
              const localAssignee = lockedFeedback.assigneeUserId ?? null;
              const assigneeWasDirty = dirty.has("assignee");
              const assigneeWasDeferred = nextDeferredCheck;
              const prevAssigneeConflict = conflicts.assignee;
              const canAdoptAssigneeClean = hasRemoteActor && (assigneeStrictlyNewer || nextDeferredCheck || assigneeAuthRefresh);

              const assigneeRes = reconcileSingleField({
                field: "assignee",
                mode: "outbound",
                now,
                conflictHighWater,
                baseVal: current.baseAssigneeUserId,
                localVal: localAssignee,
                remoteVal: effectiveRemoteAssignee,
                dirty,
                conflicts,
                attempt: prevAttempts.assignee,
                attemptState: prevAttempts.assignee
                  ? effectiveAttemptState(prevAttempts.assignee, outcome.leaseToken)
                  : null,
                canAdoptCleanRemote: canAdoptAssigneeClean,
                canUpdateConflict: assigneeStrictlyNewer || assigneeAuthRefresh,
                canConfirmRefresh: outboundCanConfirmRefresh,
                incomingTimestampMs: outcomeExtMs,
                causalWriteConfirmed: Boolean(putOutcome === "committed_snapshot" && !outcome.error && !assigneeOwnedPut),
                canConfirmDirty: canConfirmDirtyForField("assignee", assigneeStrictlyNewer),
                wasPushed: assigneeOwnedPut,
                hasPushedVal: Boolean(outcome.attemptedValues && "assigneeUserId" in outcome.attemptedValues),
                pushedVal: outcome.attemptedValues?.assigneeUserId ?? null,
                canRecordNewConflict: assigneeStrictlyNewer || assigneeOwnedPut || assigneeAuthRefresh,
                currentLeaseToken: outcome.leaseToken,
              });
              nextBaseAssigneeUserId = assigneeRes.nextBase;
              // R18-P1-02: stamp `remotePrimaryGitLabAssigneeId` onto `conflicts.assignee` consistently!
              if (conflicts.assignee && conflicts.assignee.remote === effectiveRemoteAssignee) {
                conflicts.assignee = {
                  ...conflicts.assignee,
                  remotePrimaryGitLabAssigneeId: effectiveRemotePrimaryGitLabId,
                };
              }
              let assigneeExhausted = false;
              if (assigneeRes.retainEchoVerify && prevAttempts.assignee && prevAttempts.assignee.leaseToken === outcome.leaseToken) {
                nextAttempts.assignee = makeEchoVerifyAttempt(prevAttempts.assignee.value);
              } else if (assigneeRes.deleteAttempt) {
                delete nextAttempts.assignee;
              } else if (assigneeRes.uncertainUnconfirmed) {
                assigneeExhausted = handleUncertainUnconfirmed("assignee");
              }
              // R20-P1-04 (R21-09): once uncertain verification exhausts into manual pause (or field is already paused),
              // NEVER re-add `"assignee"` to `pendingRefresh` in the same completion transaction!
              if (
                !assigneeExhausted &&
                !pausedReasons.assignee &&
                (assigneeRes.refreshDisposition === "request" || collaboratorSetUnverifiedSameTs)
              ) {
                pendingRefresh.add("assignee");
                needsRefresh = true;
              } else if (assigneeRes.refreshDisposition === "confirmed" && !assigneeExhausted) {
                pendingRefresh.delete("assignee");
              }
              if (assigneeRes.requeuedByEcho) {
                nextLocalRevision += 1;
                effectiveRevisionUnchanged = false;
                shouldWakeOutbound = true;
              }
              if (assigneeRes.clearDeferred) {
                nextDeferredCheck = false;
              }
              if (
                !assigneeExhausted &&
                shouldReleasePausedField({
                  canConfirm: outboundCanConfirmRefresh || assigneeStrictlyNewer,
                  wasDirty: assigneeWasDirty,
                  isDirty: dirty.has("assignee"),
                  conflictTransitioned: didConflictTransition(prevAssigneeConflict, conflicts.assignee),
                  adoptedRemote: assigneeRes.adoptRemote,
                  wasDeferred: assigneeWasDeferred,
                  isDeferred: nextDeferredCheck,
                })
              ) {
                delete pausedReasons.assignee;
              }
              if (!conflicts.assignee && nextBaseAssigneeUserId === effectiveRemoteAssignee) {
                nextPrimaryGitLabAssigneeId = effectiveRemotePrimaryGitLabId;
              }
              if (assigneeRes.adoptRemote) {
                feedbackPatch.assigneeUserId = effectiveRemoteAssignee;
                assigneeChanged = true;
              }
            }
          }

          if (Object.keys(feedbackPatch).length > 0 && outcome.remoteActor?.botUserId) {
            await applyExternalFeedbackChangesInTx(tx, {
              teamId: current.teamId,
              target: lockedFeedback,
              patch: feedbackPatch,
              titleChanged,
              descriptionChanged,
              stageChanged,
              assigneeChanged,
              nextStage,
              updatedBy: outcome.remoteActor.botUserId,
              activityActorUserId: null,
              actorDisplayName: outcome.remoteActor.actorDisplayName || remoteSnapshot.actorDisplayName || "GitLab",
              nextAssigneeName: adoptedAssigneeName,
              sourceTag: "gitlab",
              now,
            });
          }
        }

        // R12-P2-02, R13-P2-01/02/05, R14-P1-04 & R14-P2-01/02/04:
        // - Permanent GET errors (`!putAttempted && permanentError`) are issue-wide read failures (`effectiveIssueWidePermanentError`)
        //   and NEVER overwrite existing per-field `pausedReasons` or spin in immediate retry!
        // - Permanent PUT errors pause ONLY pushed fields whose local value still equals `attemptedValues[field]`.
        // - `assigneeMappingError` pauses `assignee` ONLY when local `assigneeUserId` still equals `assigneeMappingFailedUserId`
        //   (works identically on BOTH success and PUT-error completions!).
        if (!bindingInvalid && !effectiveIssueWidePermanentError && !issueSnapshotStale) {
          if (outcome.error && outcome.permanentError && putAttempted && outcome.attemptedFields?.length) {
            const lockedUploadCacheMap = lockedFeedback
              ? await loadGitLabUploadCacheInTx(tx, {
                  teamId: current.teamId,
                  instanceKey: current.instanceKey,
                  gitlabProjectId: current.gitlabProjectId,
                  markdown: lockedFeedback.description,
                })
              : undefined;
            for (const field of outcome.attemptedFields) {
              // R23-P2-01: if `echo_observed + rejected` queued authoritative GET for this field, defer pausing
              // until GET verifies whether remote already matches the user's current intent (e.g. D -> B + 422)!
              if (rejectedEchoRefreshFields.has(field)) continue;
              if (!dirty.has(field)) continue;
              const localStillMatchesAttempted = !lockedFeedback || (
                field === "title"
                  ? (!outcome.attemptedValues || outcome.attemptedValues.title === normalizeGitLabIssueTitle(lockedFeedback.title))
                  : field === "description"
                    ? (!outcome.attemptedValues || outcome.attemptedValues.description === normalizeDescriptionForGitLab(lockedFeedback.description, lockedUploadCacheMap))
                    : field === "state"
                      ? (!outcome.attemptedValues || outcome.attemptedValues.state === (lockedFeedback.stage === "closed" ? "closed" : "opened"))
                      : (!outcome.attemptedValues || !("assigneeUserId" in outcome.attemptedValues) || (outcome.attemptedValues.assigneeUserId ?? null) === (lockedFeedback.assigneeUserId ?? null))
              );
              if (localStillMatchesAttempted) {
                pausedReasons[field] = outcome.error;
              }
            }
          }
          const assigneeMappingStillMatches = Boolean(
            outcome.assigneeMappingError &&
            dirty.has("assignee") &&
            !pendingRefresh.has("assignee") &&
            (
              !lockedFeedback ||
              outcome.assigneeMappingFailedUserId === undefined ||
              (lockedFeedback.assigneeUserId ?? null) === (outcome.assigneeMappingFailedUserId ?? null)
            ),
          );
          if (assigneeMappingStillMatches) {
            pausedReasons.assignee = outcome.assigneeMappingError!;
            if (!effectiveError) {
              effectiveError = outcome.assigneeMappingError!;
              effectivePermanentError = true;
            }
          }
        }

        const remainingDirty = Array.from(dirty);
        const remainingPendingRefresh = Array.from(pendingRefresh);
        const remainingPaused = pausedFieldList(pausedReasons);
        const remainingPausedSet = new Set(remainingPaused);
        const hasConflicts = Object.keys(conflicts).length > 0;
        const externalAssigneesChanged = Boolean(
          appliedExternalAssignees !== undefined &&
          !sameNumberSet(current.externalAssigneeIds, appliedExternalAssignees),
        );
        const nextExternalAssigneesRevision = externalAssigneesChanged
          ? currentAssigneesRev + 1
          : current.inFlightJson?.externalAssigneesRevision;

        const ext = !bindingInvalid && remoteSnapshot && !issueSnapshotStale && !snapshotMissingTsWithBaseline
          ? remoteSnapshot
          : undefined;
        // R15-P2-02: never overwrite `externalState` when the state snapshot was skipped as older/unqualified!
        const nextExternalState = (!stateSnapshotSkipped && ext?.state !== undefined)
          ? ext.state
          : current.externalState;
        const nextExternalUpdatedAt = ext
          ? maxTimestampIso(current.externalUpdatedAt, ext.externalUpdatedAt)
          : current.externalUpdatedAt;
        const fieldObservedChanged =
          JSON.stringify(existingFieldObserved) !== JSON.stringify(normalizeFieldObservedUpdatedAt(nextFieldObserved, nextExternalUpdatedAt));
        const pendingRefreshChanged =
          JSON.stringify(normalizeSyncFields(current.inFlightJson?.pendingRefreshFields)) !== JSON.stringify(remainingPendingRefresh);
        const remoteFactsChanged = Boolean(
          fieldObservedChanged ||
          pendingRefreshChanged ||
          (!bindingInvalid && (
            nextBaseTitle !== current.baseTitle ||
            nextBaseDescription !== current.baseDescription ||
            nextBaseState !== current.baseState ||
            nextBaseAssigneeUserId !== current.baseAssigneeUserId ||
            nextExternalState !== current.externalState ||
            (ext?.externalMilestoneTitle !== undefined && ext.externalMilestoneTitle !== current.externalMilestoneTitle) ||
            nextExternalUpdatedAt !== current.externalUpdatedAt ||
            externalAssigneesChanged ||
            JSON.stringify(current.conflictJson ?? {}) !== JSON.stringify(conflicts)
          )),
        );
        const nextRemoteStateRevision = remoteFactsChanged ? currentRemoteRev + 1 : currentRemoteRev;

        // R20-P1-04: classify each field into a single schedule state (`paused | backoff | immediate | done`)
        // so same-field `pendingRefresh` / `dirty` / `deferred` can NEVER bypass pause or uncertain backoff!
        const finalFieldStates: Record<FeedbackGitLabSyncField, FieldScheduleState> = {
          title: classifyFieldScheduleState({
            field: "title",
            dirtySet: dirty,
            pendingRefreshSet: pendingRefresh,
            pausedSet: remainingPausedSet,
            attemptState: nextAttempts.title ? effectiveAttemptState(nextAttempts.title, null) : null,
            deferredAssigneeCheck: nextDeferredCheck,
          }),
          description: classifyFieldScheduleState({
            field: "description",
            dirtySet: dirty,
            pendingRefreshSet: pendingRefresh,
            pausedSet: remainingPausedSet,
            attemptState: nextAttempts.description ? effectiveAttemptState(nextAttempts.description, null) : null,
            deferredAssigneeCheck: nextDeferredCheck,
          }),
          state: classifyFieldScheduleState({
            field: "state",
            dirtySet: dirty,
            pendingRefreshSet: pendingRefresh,
            pausedSet: remainingPausedSet,
            attemptState: nextAttempts.state ? effectiveAttemptState(nextAttempts.state, null) : null,
            deferredAssigneeCheck: nextDeferredCheck,
          }),
          assignee: classifyFieldScheduleState({
            field: "assignee",
            dirtySet: dirty,
            pendingRefreshSet: pendingRefresh,
            pausedSet: remainingPausedSet,
            attemptState: nextAttempts.assignee ? effectiveAttemptState(nextAttempts.assignee, null) : null,
            deferredAssigneeCheck: nextDeferredCheck,
          }),
        };
        const hasUncertainAttempts = gitLabSyncFields.some(
          (f) => finalFieldStates[f] === "backoff",
        );
        const hasImmediateReadyWork = gitLabSyncFields.some(
          (f) => finalFieldStates[f] === "immediate",
        );
        const hasAutoDirty = remainingDirty.some((f) => !remainingPausedSet.has(f));
        const earliestBackoffAt = (() => {
          let bestIso: string | null = null;
          let bestMs: number | null = null;
          for (const f of gitLabSyncFields) {
            if (finalFieldStates[f] !== "backoff") continue;
            const iso = nextAttempts[f]?.nextCheckAt;
            const ms = parseMs(iso);
            if (iso && ms !== null && (bestMs === null || ms < bestMs)) {
              bestMs = ms;
              bestIso = iso;
            }
          }
          return bestIso;
        })();
        const laggingRemoteBackoff = Boolean(
          remoteSnapshot &&
          !remoteRevChanged &&
          (
            (currentExtMs !== null && outcomeExtMs !== null && outcomeExtMs < currentExtMs) ||
            anyFieldSkippedByOlderBaseline
          ),
        );
        const prevMissingTsRetries = current.inFlightJson?.missingTimestampRetries ?? 0;
        const completionActiveFields = collectActiveSyncFields({
          dirtyFields: normalizeSyncFields(current.dirtyFields),
          pendingRefreshFields: normalizeSyncFields(current.inFlightJson?.pendingRefreshFields),
          attempts: current.inFlightJson?.attempts,
          pausedReasons: normalizePausedReasons(current.inFlightJson),
          deferredAssigneeCheck: Boolean(current.inFlightJson?.deferredAssigneeCheck),
        });
        const completionQualifiesToResetMissingTs = Boolean(
          remoteSnapshot &&
          !issueSnapshotStale &&
          !anyFieldSkippedByOlderBaseline &&
          shouldResetMissingTimestampRetries({
            rowExternalUpdatedAt: current.externalUpdatedAt,
            fieldObservedUpdatedAt: existingFieldObserved,
            incomingMs: outcomeExtMs,
            activeFields: completionActiveFields,
          }),
        );
        const nextMissingTsRetries = (anyFieldSkippedMissingTs && laggingRemoteBackoff)
          ? prevMissingTsRetries + 1
          : (completionQualifiesToResetMissingTs ? 0 : prevMissingTsRetries);
        const missingTsExhausted = Boolean(
          laggingRemoteBackoff &&
          anyFieldSkippedMissingTs &&
          nextMissingTsRetries >= MAX_UNKNOWN_TIMESTAMP_RETRIES,
        );
        const preserveExistingBackoff = Boolean(
          !missingTsExhausted &&
          !uncertainBackoffFromUnconfirmedGet &&
          !putBecameUncertain &&
          !hasImmediateReadyWork &&
          hasUncertainAttempts &&
          (!effectiveError || effectivePermanentError) &&
          !laggingRemoteBackoff,
        );
        const applyUncertainBackoff = Boolean(
          !missingTsExhausted && (
            uncertainBackoffFromUnconfirmedGet ||
            (putBecameUncertain && (!hasAutoDirty || !effectiveRevisionUnchanged || !effectiveError)) ||
            preserveExistingBackoff
          ),
        );
        if (
          !effectiveIssueWidePermanentError &&
          !outcome.rateLimited &&
          !laggingRemoteBackoff &&
          hasImmediateReadyWork && (
            remainingPendingRefresh.some((f) => finalFieldStates[f] === "immediate") ||
            !effectiveRevisionUnchanged ||
            effectivePermanentError
          )
        ) {
          shouldWakeOutbound = true;
        }
        const lifecycle = deriveIssueSyncLifecycle({
          mode: "completion",
          now,
          currentStatus: current.syncStatus,
          currentNextAttemptAt: current.nextAttemptAt,
          currentLastError: current.lastError,
          currentAttempts: current.attempts,
          currentSyncedRevision: current.syncedRevision,
          localRevision: nextLocalRevision,
          remainingDirty,
          hasConflicts,
          nextAttempts,
          nextPendingRefreshFields: remainingPendingRefresh,
          nextPausedReasons: pausedReasons,
          nextFieldObservedUpdatedAt: nextFieldObserved,
          nextRowExternalUpdatedAt: nextExternalUpdatedAt,
          nextDeferredAssigneeCheck: nextDeferredCheck,
          nextRemoteStateRevision,
          nextExternalAssigneesRevision,
          nextMaxConflictDetectedAtMs: conflictHighWater.ms,
          nextMissingTimestampRetries: nextMissingTsRetries,
          nextRateLimitedUntil: current.inFlightJson?.rateLimitedUntil,
          hasUncertainAttempts,
          completion: {
            revisionUnchanged: effectiveRevisionUnchanged,
            snapshotIsStale: issueSnapshotStale || anyFieldSkippedByOlderBaseline,
            laggingRemoteBackoff,
            missingTimestampUnqualified: anyFieldSkippedMissingTs,
            error: effectiveError,
            permanentError: effectivePermanentError,
            issueWidePermanentError: effectiveIssueWidePermanentError,
            rateLimited: outcome.rateLimited,
            retryAfterMs: outcome.retryAfterMs,
            uncertainBackoff: applyUncertainBackoff,
            hasImmediateReadyWork,
            preservedBackoffAt: earliestBackoffAt,
            preserveBackoffAttempts: preserveExistingBackoff,
            manualAttentionError,
          },
        });
        if (activeRateLimitedUntil(lifecycle.inFlightJson.rateLimitedUntil, nowMs)) {
          shouldWakeOutbound = false;
        }

        await tx.update(feedbackGitLabIssues).set({
          ...(ext?.gitlabProjectPath !== undefined ? { gitlabProjectPath: ext.gitlabProjectPath } : {}),
          ...(ext?.webUrl !== undefined ? { webUrl: ext.webUrl } : {}),
          externalState: nextExternalState,
          ...(appliedExternalAssignees !== undefined ? { externalAssigneeIds: appliedExternalAssignees } : {}),
          primaryGitlabAssigneeId: nextPrimaryGitLabAssigneeId,
          ...(ext?.externalLabels !== undefined ? { externalLabels: ext.externalLabels } : {}),
          ...(ext?.externalMilestoneTitle !== undefined ? { externalMilestoneTitle: ext.externalMilestoneTitle } : {}),
          externalUpdatedAt: nextExternalUpdatedAt,
          baseTitle: nextBaseTitle,
          baseDescription: nextBaseDescription,
          baseState: nextBaseState,
          baseAssigneeUserId: nextBaseAssigneeUserId,
          localRevision: nextLocalRevision,
          dirtyFields: remainingDirty,
          conflictJson: conflicts,
          inFlightJson: lifecycle.inFlightJson,
          syncStatus: lifecycle.syncStatus,
          syncedRevision: lifecycle.syncedRevision,
          lastError: lifecycle.lastError,
          attempts: lifecycle.attempts,
          nextAttemptAt: lifecycle.nextAttemptAt,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        }).where(eq(feedbackGitLabIssues.feedbackId, feedbackId));
      });

      if (teamIdToNotify) {
        await ports.realtime.publishFeedbackChanged({
          affectsProjects: true,
          feedbackId,
          scope: { storageScopeId: teamIdToNotify },
        });
        if (shouldWakeOutbound) {
          ports.onGitLabOutboundQueued?.(teamIdToNotify);
        }
      }
      return detectedUnbound ? { needsRefresh, unbound: true } : { needsRefresh };
    },

    async claimPendingGitLabNotes({ instanceKey, boundRepositories, limit = 1, leaseSeconds = 60 }): Promise<ClaimedOutboundGitLabNote[]> {
      if (!instanceKey || !boundRepositories.length) return [];
      const boundRepoCondition = buildBoundRepositoriesCondition(boundRepositories);
      if (!boundRepoCondition) return [];
      const now = new Date();
      const nowIso = now.toISOString();
      const leaseIso = new Date(now.getTime() + leaseSeconds * 1000).toISOString();

      return ports.database.transaction(async (tx) => {
        const candidates = await tx
          .select({
            note: feedbackGitLabNotes,
            instanceKey: feedbackGitLabIssues.instanceKey,
            gitlabProjectId: feedbackGitLabIssues.gitlabProjectId,
            issueIid: feedbackGitLabIssues.issueIid,
          })
          .from(feedbackGitLabNotes)
          .innerJoin(feedbackGitLabIssues, eq(feedbackGitLabIssues.feedbackId, feedbackGitLabNotes.feedbackId))
          .where(and(
            eq(feedbackGitLabIssues.instanceKey, instanceKey),
            boundRepoCondition,
            eq(feedbackGitLabNotes.source, "orf"),
            inArray(feedbackGitLabNotes.deliveryState, ["pending", "failed"]),
            isNull(feedbackGitLabNotes.gitlabNoteId),
            isNotNull(feedbackGitLabNotes.nextAttemptAt),
            lte(feedbackGitLabNotes.nextAttemptAt, nowIso),
            or(isNull(feedbackGitLabNotes.leaseExpiresAt), lte(feedbackGitLabNotes.leaseExpiresAt, nowIso)),
          ))
          .orderBy(asc(feedbackGitLabNotes.nextAttemptAt), asc(feedbackGitLabNotes.createdAt))
          .limit(limit)
          .for("update", { skipLocked: true });

        if (!candidates.length) return [];
        const claimed: ClaimedOutboundGitLabNote[] = [];

        for (const row of candidates) {
          const leaseToken = randomUUID();
          const previouslyAttempted = row.note.sendAttempted;
          await tx.update(feedbackGitLabNotes).set({
            leaseToken,
            leaseExpiresAt: leaseIso,
            sendAttempted: true,
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabNotes.id, row.note.id));

          claimed.push({
            id: row.note.id,
            teamId: row.note.teamId,
            feedbackId: row.note.feedbackId,
            instanceKey: row.instanceKey,
            gitlabProjectId: row.gitlabProjectId,
            issueIid: row.issueIid,
            leaseToken,
            sendAttempted: previouslyAttempted,
            authorUserId: row.note.authorUserId ?? null,
            authorName: row.note.authorName,
            body: row.note.body,
            createdAt: row.note.createdAt,
            attempts: row.note.attempts,
          });
        }
        return claimed;
      });
    },

    // R3-P1-09 & R3-P2-03: checks repo binding inside `tx` and evaluates clock AFTER acquiring row locks.
    async verifyOutboundNoteBeforePost(input) {
      const leaseSeconds = input.leaseSeconds ?? 60;

      return ports.database.transaction(async (tx) => {
        const [row] = await tx
          .select({
            note: feedbackGitLabNotes,
            instanceKey: feedbackGitLabIssues.instanceKey,
            gitlabProjectId: feedbackGitLabIssues.gitlabProjectId,
          })
          .from(feedbackGitLabNotes)
          .innerJoin(feedbackGitLabIssues, eq(feedbackGitLabIssues.feedbackId, feedbackGitLabNotes.feedbackId))
          .where(eq(feedbackGitLabNotes.id, input.noteId))
          .limit(1)
          .for("update");
        if (!row) return { ok: false as const, reason: "notFound" as const };

        const bindingState = await inspectRepoBindingInTx(
          tx,
          row.note.teamId,
          row.instanceKey,
          row.gitlabProjectId,
          input.expectedProjectId,
          input.expectedBindingCreatedAt,
        );

        const now = new Date();
        const nowIso = now.toISOString();
        const renewedLeaseIso = new Date(now.getTime() + leaseSeconds * 1000).toISOString();

        if (row.note.deliveryState === "synced" || row.note.gitlabNoteId !== null) {
          if (row.note.leaseToken === input.leaseToken) {
            await tx.update(feedbackGitLabNotes).set({ leaseToken: null, leaseExpiresAt: null }).where(eq(feedbackGitLabNotes.id, input.noteId));
          }
          return { ok: false as const, reason: "alreadySynced" as const };
        }
        if (row.note.leaseToken !== input.leaseToken || !isLeaseActive(row.note.leaseExpiresAt, now.getTime())) {
          return { ok: false as const, reason: "leaseLost" as const };
        }
        if (bindingState === "unbound") {
          await tx.update(feedbackGitLabNotes).set({
            deliveryState: "failed",
            lastError: "该仓库已解除绑定，同步已暂停",
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabNotes.id, input.noteId));
          return { ok: false as const, reason: "unbound" as const };
        }
        if (bindingState === "rebound") {
          await tx.update(feedbackGitLabNotes).set({
            leaseToken: null,
            leaseExpiresAt: null,
            nextAttemptAt: nowIso,
            updatedAt: nowIso,
          }).where(eq(feedbackGitLabNotes.id, input.noteId));
          return { ok: false as const, reason: "rebound" as const };
        }
        await tx.update(feedbackGitLabNotes).set({
          leaseExpiresAt: renewedLeaseIso,
          updatedAt: nowIso,
        }).where(eq(feedbackGitLabNotes.id, input.noteId));
        return { ok: true as const };
      });
    },

    async completeOutboundGitLabNoteSync(noteId: string, outcome: OutboundGitLabNoteCompletion): Promise<void> {
      const now = feedbackNowIso();
      let notify: { teamId: string; feedbackId: string } | null = null;

      await ports.database.transaction(async (tx) => {
        const [current] = await tx
          .select()
          .from(feedbackGitLabNotes)
          .where(eq(feedbackGitLabNotes.id, noteId))
          .limit(1)
          .for("update");
        if (!current) return;
        if (current.deliveryState === "synced" || current.gitlabNoteId !== null) {
          if (current.leaseToken === outcome.leaseToken) {
            await tx.update(feedbackGitLabNotes).set({ leaseToken: null, leaseExpiresAt: null }).where(eq(feedbackGitLabNotes.id, noteId));
          }
          return;
        }
        if (current.leaseToken !== outcome.leaseToken) return;
        notify = { teamId: current.teamId, feedbackId: current.feedbackId };

        if (outcome.status === "synced") {
          await tx.update(feedbackGitLabNotes).set({
            gitlabNoteId: outcome.gitlabNoteId,
            deliveryState: "synced",
            lastError: null,
            nextAttemptAt: null,
            leaseToken: null,
            leaseExpiresAt: null,
            externalCreatedAt: outcome.externalCreatedAt ?? null,
            externalUpdatedAt: outcome.externalUpdatedAt ?? null,
            updatedAt: now,
          }).where(eq(feedbackGitLabNotes.id, noteId));
          return;
        }

        const nextAttempts = current.attempts + 1;
        const shouldAutoRetry = outcome.status === "failed" && !outcome.permanentError && nextAttempts < 5;
        await tx.update(feedbackGitLabNotes).set({
          deliveryState: outcome.status,
          lastError: outcome.error,
          attempts: nextAttempts,
          nextAttemptAt: shouldAutoRetry ? backoffIso(nextAttempts) : null,
          leaseToken: null,
          leaseExpiresAt: null,
          updatedAt: now,
        }).where(eq(feedbackGitLabNotes.id, noteId));
      });

      if (notify) {
        const target = notify as { teamId: string; feedbackId: string };
        await ports.realtime.publishFeedbackChanged({
          affectsProjects: true,
          feedbackId: target.feedbackId,
          scope: { storageScopeId: target.teamId },
        });
      }
    },
  };
}
