import { gitLabSyncFields, normalizeSyncFields } from "../../gitlabSyncFields";
import { randomUUID } from "node:crypto";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import {
  feedbackIssueKey,
  mergeRemoteDescriptionPreservingOrfAttachments,
  normalizeDescriptionForGitLab,
  normalizeGitLabIssueTitle,
  type FeedbackGitLabConflictMap,
  type FeedbackGitLabFieldAttempt,
  type FeedbackGitLabInFlightSnapshot,
  type FeedbackGitLabSyncField,
  type FeedbackStage,
  type GitLabSyncCommandPort,
  type InboundGitLabIssueInput,
  type InboundGitLabIssueOutcome,
  type InboundGitLabNoteInput,
  type SyncedGitLabNoteCandidate,
} from "../../../contracts";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackGitLabIssues,
  feedbackGitLabNotes,
} from "../../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId, makeFeedbackId } from "../../ids";
import {
  buildFeedbackCommentCreatedNotificationDispatch,
  buildFeedbackCreatedNotificationDispatch,
} from "../../outbox/dispatchPlans";
import { insertFeedbackNotificationDispatch } from "../../outbox/dispatchStore";
import {
  getFeedbackOrdinaryNotificationDispatchRecipients,
  getFeedbackTriageRecipients,
} from "../../outbox/recipients";
import { normalizeCauseCategories, upsertFeedbackParticipants } from "../shared";
import {
  activeRateLimitedUntil,
  applyQualifiedInboundAttemptTransition,
  applyRateLimitFloor,
  assigneeSnapshotDiffersFromDb,
  backoffIso,
  buildInFlightSnapshot,
  cloneFieldAttempts,
  collectActiveSyncFields,
  effectiveAttemptState,
  evaluateFieldTimestampRelation,
  hasUncertainFieldAttempts,
  isCollaboratorSetUnverifiedSameTs,
  isTimestampUnqualifiedAgainstBaseline,
  MAX_RATE_LIMIT_DELAY_MS,
  maxEffectiveBaselineMs,
  maxTimestampIso,
  normalizeFieldObservedUpdatedAt,
  normalizePausedReasons,
  parseMs,
  recordHistoricalAttemptEvidence,
  sameNumberSet,
  shouldResetMissingTimestampRetries,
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
  type GitLabSyncPorts,
  type GitLabSyncTxContext,
} from "./shared";

type GitLabInboundCommands = Pick<
  GitLabSyncCommandPort,
  | "getGitLabIssueSyncAnchor"
  | "recordGitLabIssueRateLimit"
  | "upsertInboundGitLabIssue"
  | "upsertInboundGitLabNote"
  | "listSyncedGitLabNotesBeforeScan"
  | "reconcileGitLabNotesForIssue"
>;

export function createGitLabInboundCommands(
  ports: GitLabSyncPorts,
  ctx: GitLabSyncTxContext,
): GitLabInboundCommands {
  const { inspectRepoBindingInTx, checkRepoBindingInTx, applyExternalFeedbackChangesInTx } = ctx;
  return {
    async getGitLabIssueSyncAnchor(teamId, instanceKey, gitlabProjectId, issueIid) {
      const [row] = await ports.database
        .select({
          feedbackId: feedbackGitLabIssues.feedbackId,
          inFlightJson: feedbackGitLabIssues.inFlightJson,
        })
        .from(feedbackGitLabIssues)
        .where(and(
          eq(feedbackGitLabIssues.teamId, teamId),
          eq(feedbackGitLabIssues.instanceKey, instanceKey),
          eq(feedbackGitLabIssues.gitlabProjectId, gitlabProjectId),
          eq(feedbackGitLabIssues.issueIid, issueIid),
        ))
        .limit(1);
      if (!row) return { exists: false as const };
      return {
        exists: true as const,
        feedbackId: row.feedbackId,
        remoteStateRevision: row.inFlightJson?.remoteStateRevision ?? 0,
        rateLimitedUntil: activeRateLimitedUntil(row.inFlightJson?.rateLimitedUntil) ?? null,
      };
    },

    async recordGitLabIssueRateLimit(input) {
      await ports.database.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(feedbackGitLabIssues)
          .where(and(
            eq(feedbackGitLabIssues.teamId, input.teamId),
            eq(feedbackGitLabIssues.instanceKey, input.instanceKey),
            eq(feedbackGitLabIssues.gitlabProjectId, input.gitlabProjectId),
            eq(feedbackGitLabIssues.issueIid, input.issueIid),
          ))
          .limit(1)
          .for("update");
        if (!row) return;
        const now = feedbackNowIso();
        const nowMs = parseMs(now) ?? Date.now();
        const incomingRateLimitAt =
          typeof input.retryAfterMs === "number" &&
          Number.isFinite(input.retryAfterMs) &&
          input.retryAfterMs > 0
            ? new Date(nowMs + Math.min(MAX_RATE_LIMIT_DELAY_MS, Math.max(1_000, input.retryAfterMs))).toISOString()
            : backoffIso(row.attempts + 1);
        const effectiveRateLimitedUntil = activeRateLimitedUntil(
          maxTimestampIso(row.inFlightJson?.rateLimitedUntil, incomingRateLimitAt),
          nowMs,
        );
        if (!effectiveRateLimitedUntil) return;
        const nextInFlight = buildInFlightSnapshot({
          attempts: row.inFlightJson?.attempts,
          pendingRefreshFields: row.inFlightJson?.pendingRefreshFields,
          pausedReasons: normalizePausedReasons(row.inFlightJson),
          fieldObservedUpdatedAt: row.inFlightJson?.fieldObservedUpdatedAt,
          rowExternalUpdatedAt: row.externalUpdatedAt,
          deferredAssigneeCheck: Boolean(row.inFlightJson?.deferredAssigneeCheck),
          remoteStateRevision: row.inFlightJson?.remoteStateRevision,
          externalAssigneesRevision: row.inFlightJson?.externalAssigneesRevision,
          maxConflictDetectedAtMs: row.inFlightJson?.maxConflictDetectedAtMs,
          missingTimestampRetries: row.inFlightJson?.missingTimestampRetries,
          rateLimitedUntil: effectiveRateLimitedUntil,
          nowMs,
        });
        const hasPendingWork =
          row.nextAttemptAt !== null ||
          normalizeSyncFields(row.inFlightJson?.pendingRefreshFields).length > 0 ||
          normalizeSyncFields(row.dirtyFields).length > 0;
        await tx.update(feedbackGitLabIssues).set({
          inFlightJson: nextInFlight,
          ...(hasPendingWork ? { nextAttemptAt: applyRateLimitFloor(row.nextAttemptAt ?? now, effectiveRateLimitedUntil) } : {}),
          ...(input.error && row.syncStatus !== "synced" ? { lastError: input.error } : {}),
          updatedAt: now,
        }).where(eq(feedbackGitLabIssues.feedbackId, row.feedbackId));
      });
    },

    async upsertInboundGitLabIssue(input: InboundGitLabIssueInput): Promise<InboundGitLabIssueOutcome> {
      const lockKey = `gitlab-issue:${input.teamId}:${input.instanceKey}:${input.gitlabProjectId}:${input.issueIid}`;
      const now = feedbackNowIso();
      const projectRecord = !input.suppressNotifications && input.projectId
        ? await ports.projectDirectory.getById({ storageScopeId: input.teamId }, input.projectId)
        : null;
      const assigneeMember = !input.suppressNotifications && input.primaryAssigneeUserId
        ? await ports.userDirectory.getActiveMemberById({ storageScopeId: input.teamId }, input.primaryAssigneeUserId)
        : null;
      let wakeOutboundAfterCommit = false;

      const outcome = await ports.database.transaction(async (tx): Promise<InboundGitLabIssueOutcome> => {
        // R3-P1-08, R3-P1-09, R4-P2-01: verify repo is still bound (same projectId + binding createdAt) inside `tx` (`FOR SHARE`).
        const binding = await inspectRepoBindingInTx(
          tx,
          input.teamId,
          input.instanceKey,
          input.gitlabProjectId,
          input.expectedProjectId,
          input.expectedBindingCreatedAt,
        );
        if (typeof binding === "string") {
          return {
            action: "abortedUnbound",
            feedbackId: "",
            issueNumber: 0,
            issueKey: "",
            stage: "triage",
            metadataChanged: false,
          };
        }

        // R5-P2-01 & R6-P2-03: validate ordered assignee candidates INSIDE `tx` (zero extra pool connections!)
        // and fall back to the next active ORF member in GitLab assignee order before degrading to unassigned/triage.
        const orderedCandidates = input.assigneeCandidates?.length
          ? input.assigneeCandidates
          : input.primaryAssigneeUserId
            ? [{ gitlabUserId: input.primaryGitlabAssigneeId ?? 0, orfUserId: input.primaryAssigneeUserId }]
            : [];
        let effectiveAssigneeUserId: string | null = null;
        let effectivePrimaryGitLabAssigneeId: number | null = null;
        let effectiveAssigneeName: string | null = null;
        if (orderedCandidates.length > 0) {
          const activeMembers = await ports.userDirectory.listActiveMembers(
            { storageScopeId: input.teamId },
            tx,
            orderedCandidates.map((candidate) => candidate.orfUserId),
          );
          const activeById = new Map(activeMembers.map((member) => [member.id, member]));
          for (const candidate of orderedCandidates) {
            const active = activeById.get(candidate.orfUserId);
            if (active) {
              effectiveAssigneeUserId = candidate.orfUserId;
              effectivePrimaryGitLabAssigneeId = candidate.gitlabUserId > 0
                ? candidate.gitlabUserId
                : input.primaryGitlabAssigneeId;
              effectiveAssigneeName = active.name ?? (
                candidate.orfUserId === input.primaryAssigneeUserId ? (assigneeMember?.name ?? null) : null
              );
              break;
            }
          }
        }

        let [lookup] = await tx
          .select({ feedbackId: feedbackGitLabIssues.feedbackId })
          .from(feedbackGitLabIssues)
          .where(and(
            eq(feedbackGitLabIssues.teamId, input.teamId),
            eq(feedbackGitLabIssues.instanceKey, input.instanceKey),
            eq(feedbackGitLabIssues.gitlabProjectId, input.gitlabProjectId),
            eq(feedbackGitLabIssues.issueIid, input.issueIid),
          ))
          .limit(1);

        if (!lookup) {
          await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
          [lookup] = await tx
            .select({ feedbackId: feedbackGitLabIssues.feedbackId })
            .from(feedbackGitLabIssues)
            .where(and(
              eq(feedbackGitLabIssues.teamId, input.teamId),
              eq(feedbackGitLabIssues.instanceKey, input.instanceKey),
              eq(feedbackGitLabIssues.gitlabProjectId, input.gitlabProjectId),
              eq(feedbackGitLabIssues.issueIid, input.issueIid),
            ))
            .limit(1);
        }

        if (!lookup) {
          const normalizedTitle = normalizeGitLabIssueTitle(input.title);
          const hasValidTitle = normalizedTitle.length > 0;
          const descriptionProvided = input.descriptionProvided !== false;
          const assigneesProvided = input.assigneesProvided !== false;
          const missingTimestampNonAuth = !input.authoritative && parseMs(input.externalUpdatedAt) === null;
          const title = hasValidTitle ? normalizedTitle : `GitLab #${input.issueIid}`;
          const description = descriptionProvided ? (input.description ?? "") : "";
          const normalizedDesc = normalizeDescriptionForGitLab(description);
          const initialPendingRefreshSet = new Set<FeedbackGitLabSyncField>();
          if (missingTimestampNonAuth) {
            initialPendingRefreshSet.add("title");
            initialPendingRefreshSet.add("description");
            initialPendingRefreshSet.add("state");
            initialPendingRefreshSet.add("assignee");
          } else {
            if (!hasValidTitle) initialPendingRefreshSet.add("title");
            if (!descriptionProvided) initialPendingRefreshSet.add("description");
            if (!assigneesProvided) initialPendingRefreshSet.add("assignee");
          }
          const initialPendingRefresh = Array.from(initialPendingRefreshSet);
          const initialIncomplete = initialPendingRefresh.length > 0;
          const activeInitialRateLimit = activeRateLimitedUntil(input.initialRateLimitedUntil);
          const initialAssigneeUserId = assigneesProvided ? effectiveAssigneeUserId : null;
          const initialAssigneeName = assigneesProvided ? effectiveAssigneeName : null;
          const initialPrimaryGitLabAssigneeId = assigneesProvided ? effectivePrimaryGitLabAssigneeId : null;
          const initialExternalAssigneeIds = assigneesProvided ? input.externalAssigneeIds : [];
          const creatorId = input.authorUserId ?? input.botUserId;
          const isClosed = input.state === "closed";
          const hasAssignee = Boolean(initialAssigneeUserId);
          const stage: FeedbackStage = isClosed ? "closed" : hasAssignee ? "open" : "triage";
          const teamAdopted = isClosed || hasAssignee;
          const resolution = isClosed ? "resolved" : null;
          const closedAt = isClosed ? (input.closedAt ?? input.externalUpdatedAt ?? now) : null;
          const closedByUserId = isClosed ? (input.closedByUserId ?? input.botUserId) : null;
          const newId = makeFeedbackId({
            teamId: input.teamId,
            externalId: JSON.stringify(["gitlab", input.instanceKey, input.gitlabProjectId, input.issueIid, binding.createdAt]),
          });

          const [created] = await tx.insert(feedback).values({
            id: newId,
            teamId: input.teamId,
            projectId: input.projectId,
            milestoneId: null,
            parentId: null,
            title,
            description,
            stage,
            resolution,
            selfCloseEligible: false,
            teamAdopted,
            sourceRef: null,
            dueDate: null,
            impact: null,
            priority: null,
            assigneeUserId: initialAssigneeUserId,
            createdBy: creatorId,
            updatedBy: creatorId,
            version: 0,
            createdAt: now,
            updatedAt: now,
            closedAt,
            closedByUserId,
          }).returning({ id: feedback.id, issueNumber: feedback.issueNumber });

          const labels = normalizeCauseCategories(input.labels.length ? input.labels : ["未分类"]) ?? ["未分类"];
          await tx.insert(feedbackCauseCategories).values(
            labels.slice(0, 10).map((category, index) => ({
              teamId: input.teamId,
              feedbackId: created.id,
              category,
              sortOrder: index,
            })),
          );

          await upsertFeedbackParticipants(tx, {
            teamId: input.teamId,
            feedbackId: created.id,
            userIds: [creatorId, ...(initialAssigneeUserId ? [initialAssigneeUserId] : [])],
            participatedAt: now,
          });

          await tx.insert(feedbackGitLabIssues).values({
            feedbackId: created.id,
            teamId: input.teamId,
            instanceKey: input.instanceKey,
            gitlabProjectId: input.gitlabProjectId,
            gitlabProjectPath: input.gitlabProjectPath,
            issueIid: input.issueIid,
            gitlabIssueId: input.gitlabIssueId,
            webUrl: input.webUrl,
            externalAuthorId: input.externalAuthorId,
            externalAuthorName: input.externalAuthorName || "GitLab 用户",
            externalState: input.state,
            externalAssigneeIds: initialExternalAssigneeIds,
            primaryGitlabAssigneeId: initialPrimaryGitLabAssigneeId,
            externalLabels: input.labels,
            externalMilestoneTitle: input.milestoneTitle,
            externalUpdatedAt: input.externalUpdatedAt,
            baseTitle: title,
            baseDescription: normalizedDesc,
            baseState: input.state,
            baseAssigneeUserId: initialAssigneeUserId,
            localRevision: 0,
            syncedRevision: 0,
            dirtyFields: [],
            // R23-P1-04, R23-P2-05, R24-P2-01 & R24-P2-04: never mark placeholder/incomplete/timestamp-less initial
            // creation as `synced`, and atomically persist any known 429 rate-limit deadline in the same tx!
            syncStatus: initialIncomplete ? "pending" : "synced",
            conflictJson: {},
            inFlightJson: buildInFlightSnapshot({
              pendingRefreshFields: initialPendingRefresh,
              rateLimitedUntil: activeInitialRateLimit,
            }),
            lastError: null,
            attempts: 0,
            nextAttemptAt: initialIncomplete ? applyRateLimitFloor(now, activeInitialRateLimit) : null,
            leaseToken: null,
            leaseExpiresAt: null,
            createdAt: now,
            updatedAt: now,
          });
          if (initialIncomplete && !activeInitialRateLimit) {
            wakeOutboundAfterCommit = true;
          }

          const activityEventId = makeFeedbackActivityId();
          await tx.insert(feedbackActivityEvents).values({
            id: activityEventId,
            teamId: input.teamId,
            feedbackId: created.id,
            actorUserId: input.authorUserId,
            activityType: "feedback.created",
            payload: {
              source: "gitlab",
              title,
              stage,
              assigneeUserId: initialAssigneeUserId,
              projectId: input.projectId,
              gitlabProjectPath: input.gitlabProjectPath,
              issueIid: input.issueIid,
              externalAuthorName: input.externalAuthorName,
            },
            createdAt: now,
          });

          if (!input.suppressNotifications && !isClosed) {
            const triageRecipients = stage === "triage"
              ? await getFeedbackTriageRecipients(tx, input.teamId, ports.userDirectory.listActiveMembers)
              : [];
            const directRecipients = initialAssigneeUserId && initialAssigneeUserId !== input.authorUserId
              ? [{
                  userId: initialAssigneeUserId,
                  reasons: ["assignee" as const],
                  deliveryClass: "direct" as const,
                  attentionLevel: "action_required" as const,
                  muted: false,
                }]
              : [];
            const allRecipients = [...directRecipients, ...triageRecipients];
            if (allRecipients.length > 0) {
              const dispatch = buildFeedbackCreatedNotificationDispatch({
                actorName: input.externalAuthorName || "GitLab",
                actorUserId: creatorId,
                assigneeName: initialAssigneeName,
                feedbackId: created.id,
                project: projectRecord ? { id: projectRecord.id, name: projectRecord.name } : null,
                recipients: allRecipients,
                teamId: input.teamId,
                title,
              });
              await insertFeedbackNotificationDispatch(tx, {
                activityEventId,
                dispatch,
              });
            }
          }

          return {
            action: "created",
            feedbackId: created.id,
            issueNumber: created.issueNumber,
            issueKey: feedbackIssueKey(created.issueNumber),
            stage,
            metadataChanged: true,
          };
        }

        // Canonical lock order: lock `feedback` FIRST, then `feedback_gitlab_issues`.
        const [target] = await tx
          .select()
          .from(feedback)
          .where(eq(feedback.id, lookup.feedbackId))
          .limit(1)
          .for("update");
        if (!target) {
          throw new Error(`Synced feedback row ${lookup.feedbackId} missing`);
        }

        const [existingSync] = await tx
          .select()
          .from(feedbackGitLabIssues)
          .where(eq(feedbackGitLabIssues.feedbackId, target.id))
          .limit(1)
          .for("update");
        if (!existingSync) {
          throw new Error(`Synced GitLab metadata row ${target.id} missing`);
        }

        // R9-P2-02: sample clock AFTER acquiring row locks so commit order aligns with timestamp allocation.
        const lockedNow = feedbackNowIso();
        // R22-P2-02, R23-P1-04 & R23-P2-04: normalize title canonically and track field presence strictly so
        // blank titles or omitted webhook description/assignees NEVER silently overwrite or clear business facts!
        const remoteTitle = normalizeGitLabIssueTitle(input.title);
        const hasValidRemoteTitle = remoteTitle.length > 0;
        const descriptionProvided = input.descriptionProvided !== false;
        const assigneesProvided = input.assigneesProvided !== false;
        const remoteDescription = descriptionProvided ? (input.description ?? "") : "";
        const normalizedRemoteDesc = normalizeDescriptionForGitLab(remoteDescription);
        const existingMs = parseMs(existingSync.externalUpdatedAt);
        const incomingMs = parseMs(input.externalUpdatedAt);
        const inFlight: FeedbackGitLabInFlightSnapshot = existingSync.inFlightJson ?? {};
        const currentRemoteRev = inFlight.remoteStateRevision ?? 0;
        // R25-P2-02: merge any incoming confirmed HTTP 429 rate-limit deadline across ALL existing-row branches
        // (including early-return older-timestamp or revision-mismatch paths) so concurrent creation never drops 429!
        const prevActiveRateLimit = activeRateLimitedUntil(inFlight.rateLimitedUntil);
        const mergedRateLimitedUntil = activeRateLimitedUntil(
          maxTimestampIso(inFlight.rateLimitedUntil, input.initialRateLimitedUntil),
        );
        const incomingRateLimitExtended = Boolean(
          mergedRateLimitedUntil && mergedRateLimitedUntil !== prevActiveRateLimit,
        );
        const persistEarlyRateLimitAndHistoricalEvidence = async (options: {
          readonly recordHistoricalAttempts: boolean;
        }) => {
          const clonedAttempts = cloneFieldAttempts(inFlight.attempts);
          const pausedForEarly = normalizePausedReasons(inFlight);
          const pendingForEarly = new Set<FeedbackGitLabSyncField>(
            normalizeSyncFields(inFlight.pendingRefreshFields),
          );
          let attemptsChanged = false;
          let addedRefreshFromHistorical = false;
          if (options.recordHistoricalAttempts && incomingMs !== null && input.externalUpdatedAt && inFlight.attempts) {
            const fieldInputs: Array<{
              field: FeedbackGitLabSyncField;
              provided: boolean;
              val: string | null;
            }> = [
              { field: "title", provided: hasValidRemoteTitle, val: remoteTitle },
              { field: "description", provided: descriptionProvided, val: normalizedRemoteDesc },
              { field: "state", provided: true, val: input.state },
              { field: "assignee", provided: assigneesProvided, val: effectiveAssigneeUserId },
            ];
            for (const item of fieldInputs) {
              if (!item.provided) continue;
              const currentEntry = clonedAttempts[item.field] as FeedbackGitLabFieldAttempt<string | null> | undefined;
              const evidence = recordHistoricalAttemptEvidence({
                attempt: currentEntry,
                activeLeaseToken: existingSync.leaseToken,
                remoteVal: item.val,
                incomingUpdatedAt: input.externalUpdatedAt,
                incomingMs,
              });
              if (evidence.action === "delete") {
                delete clonedAttempts[item.field];
                attemptsChanged = true;
                if (evidence.scheduleRefresh && !pausedForEarly[item.field]) {
                  pendingForEarly.add(item.field);
                  addedRefreshFromHistorical = true;
                }
              } else if (evidence.action === "update" && evidence.nextAttempt) {
                (clonedAttempts as Record<string, unknown>)[item.field] = evidence.nextAttempt;
                attemptsChanged = true;
              }
            }
          }
          if (!attemptsChanged && !incomingRateLimitExtended) return false;
          const nextInFlightEarly = buildInFlightSnapshot({
            attempts: clonedAttempts,
            pendingRefreshFields: Array.from(pendingForEarly),
            pausedReasons: pausedForEarly,
            fieldObservedUpdatedAt: inFlight.fieldObservedUpdatedAt,
            rowExternalUpdatedAt: existingSync.externalUpdatedAt,
            deferredAssigneeCheck: Boolean(inFlight.deferredAssigneeCheck),
            remoteStateRevision: currentRemoteRev,
            externalAssigneesRevision: inFlight.externalAssigneesRevision,
            maxConflictDetectedAtMs: inFlight.maxConflictDetectedAtMs,
            missingTimestampRetries: inFlight.missingTimestampRetries,
            rateLimitedUntil: mergedRateLimitedUntil,
          });
          const hasPendingForFloor =
            existingSync.nextAttemptAt !== null ||
            pendingForEarly.size > 0 ||
            normalizeSyncFields(existingSync.dirtyFields).length > 0;
          await tx.update(feedbackGitLabIssues).set({
            inFlightJson: nextInFlightEarly,
            ...(addedRefreshFromHistorical && existingSync.syncStatus === "synced" ? { syncStatus: "pending" as const } : {}),
            ...(hasPendingForFloor
              ? { nextAttemptAt: applyRateLimitFloor(existingSync.nextAttemptAt ?? lockedNow, mergedRateLimitedUntil) }
              : {}),
            updatedAt: lockedNow,
          }).where(eq(feedbackGitLabIssues.feedbackId, target.id));
          if (addedRefreshFromHistorical && !mergedRateLimitedUntil) {
            wakeOutboundAfterCommit = true;
          }
          return true;
        };

        const existingObservedForReset = normalizeFieldObservedUpdatedAt(inFlight.fieldObservedUpdatedAt, existingSync.externalUpdatedAt);
        const inboundActiveFields = collectActiveSyncFields({
          dirtyFields: normalizeSyncFields(existingSync.dirtyFields),
          pendingRefreshFields: normalizeSyncFields(inFlight.pendingRefreshFields),
          attempts: inFlight.attempts,
          pausedReasons: normalizePausedReasons(inFlight),
          deferredAssigneeCheck: Boolean(inFlight.deferredAssigneeCheck),
        });
        const inboundQualifiesToResetMissingTs = shouldResetMissingTimestampRetries({
          rowExternalUpdatedAt: existingSync.externalUpdatedAt,
          fieldObservedUpdatedAt: existingObservedForReset,
          incomingMs,
          activeFields: inboundActiveFields,
        });

        // R10-P1-04, R11-P1-03, R11-P2-02: persist durable `pendingRefreshFields` in-tx before returning
        // `needsRefresh`, ALWAYS advance `remoteStateRevision` so any earlier in-flight GET cannot clear a
        // newer ambiguous event on the same field, and signal UI invalidation when state changes!
        const persistInboundPendingRefresh = async (ambiguousFields: readonly FeedbackGitLabSyncField[]) => {
          const existingPending = normalizeSyncFields(inFlight.pendingRefreshFields);
          const mergedPending = normalizeSyncFields([...existingPending, ...ambiguousFields]);
          const nextRemoteRev = currentRemoteRev + 1;
          const pendingLifecycle = deriveIssueSyncLifecycle({
            mode: "inbound",
            now: lockedNow,
            currentStatus: existingSync.syncStatus,
            currentNextAttemptAt: existingSync.nextAttemptAt,
            currentLastError: existingSync.lastError,
            currentAttempts: existingSync.attempts,
            currentSyncedRevision: existingSync.syncedRevision,
            localRevision: existingSync.localRevision,
            remainingDirty: normalizeSyncFields(existingSync.dirtyFields),
            hasConflicts: Object.keys(existingSync.conflictJson ?? {}).length > 0,
            nextAttempts: inFlight.attempts,
            nextPendingRefreshFields: mergedPending,
            nextPausedReasons: normalizePausedReasons(inFlight),
            nextFieldObservedUpdatedAt: inFlight.fieldObservedUpdatedAt,
            nextRowExternalUpdatedAt: existingSync.externalUpdatedAt,
            nextDeferredAssigneeCheck: Boolean(inFlight.deferredAssigneeCheck),
            nextRemoteStateRevision: nextRemoteRev,
            nextExternalAssigneesRevision: inFlight.externalAssigneesRevision,
            nextMaxConflictDetectedAtMs: inFlight.maxConflictDetectedAtMs,
            nextMissingTimestampRetries: inboundQualifiesToResetMissingTs ? 0 : inFlight.missingTimestampRetries,
            nextRateLimitedUntil: mergedRateLimitedUntil,
            hasUncertainAttempts: hasUncertainFieldAttempts(inFlight.attempts, existingSync.leaseToken),
            inboundAddedPendingRefresh: true,
          });
          await tx.update(feedbackGitLabIssues).set({
            inFlightJson: pendingLifecycle.inFlightJson,
            syncStatus: pendingLifecycle.syncStatus,
            nextAttemptAt: pendingLifecycle.nextAttemptAt,
            updatedAt: lockedNow,
          }).where(eq(feedbackGitLabIssues.feedbackId, target.id));
          return {
            nextRemoteRev,
            rateLimitedUntil: activeRateLimitedUntil(pendingLifecycle.inFlightJson.rateLimitedUntil) ?? null,
            stateChanged:
              JSON.stringify(existingPending) !== JSON.stringify(mergedPending) ||
              existingSync.syncStatus !== pendingLifecycle.syncStatus,
          };
        };

        // R3-P1-04 & R10-P1-04 & R11-P2-01: ANY non-authoritative event with missing timestamp on an existing row
        // persists pendingRefreshFields and requests authoritative refresh instead of applying an orderless snapshot.
        if (incomingMs === null && !input.authoritative) {
          const persisted = await persistInboundPendingRefresh(gitLabSyncFields);
          return {
            action: "needsRefresh",
            feedbackId: target.id,
            issueNumber: target.issueNumber,
            issueKey: feedbackIssueKey(target.issueNumber),
            stage: target.stage,
            metadataChanged: persisted.stateChanged,
            remoteStateRevision: persisted.nextRemoteRev,
            rateLimitedUntil: persisted.rateLimitedUntil,
          };
        }

        if (existingMs !== null && incomingMs !== null && incomingMs < existingMs) {
          // R25-P1-01 & R25-P2-02: never apply an older snapshot to business fields, yet DO extract causal
          // historical attempt evidence (`observedDifferentAt` / superseded `echo_verify`) and merge any 429!
          await persistEarlyRateLimitAndHistoricalEvidence({ recordHistoricalAttempts: true });
          return {
            action: "unchanged",
            feedbackId: target.id,
            issueNumber: target.issueNumber,
            issueKey: feedbackIssueKey(target.issueNumber),
            stage: target.stage,
            metadataChanged: false,
            remoteStateRevision: currentRemoteRev,
            rateLimitedUntil: mergedRateLimitedUntil ?? null,
          };
        }

        const existingObservedAt = normalizeFieldObservedUpdatedAt(inFlight.fieldObservedUpdatedAt, existingSync.externalUpdatedAt);
        const maxBaselineMs = maxEffectiveBaselineMs(existingSync.externalUpdatedAt, existingObservedAt);
        const strictlyNewerThanAllBaselines =
          incomingMs !== null && (maxBaselineMs === null || incomingMs > maxBaselineMs);

        // R15-P1-03: an authoritative GET with missing `updated_at` against an existing timestamped row/field
        // MUST return `needsRefresh` rather than skipping all 4 fields and falsely reporting `"unchanged"`
        // (which would advance historical import / incremental catch-up watermarks).
        if (incomingMs === null && maxBaselineMs !== null) {
          await persistEarlyRateLimitAndHistoricalEvidence({ recordHistoricalAttempts: false });
          return {
            action: "needsRefresh",
            feedbackId: target.id,
            issueNumber: target.issueNumber,
            issueKey: feedbackIssueKey(target.issueNumber),
            stage: target.stage,
            metadataChanged: false,
            remoteStateRevision: currentRemoteRev,
            rateLimitedUntil: mergedRateLimitedUntil ?? null,
          };
        }

        // R9-P1-02, R10-P1-03 & R15-P1-01: authoritative GETs carrying `expectedRemoteStateRevision` reject
        // stale overwrites if DB remoteStateRevision advanced AND incoming timestamp is NOT strictly newer
        // than EVERY effective field baseline (`max(externalUpdatedAt, fieldObservedUpdatedAt[*])`)!
        if (
          input.expectedRemoteStateRevision !== undefined &&
          !strictlyNewerThanAllBaselines &&
          currentRemoteRev !== input.expectedRemoteStateRevision
        ) {
          await persistEarlyRateLimitAndHistoricalEvidence({ recordHistoricalAttempts: false });
          return {
            action: "needsRefresh",
            feedbackId: target.id,
            issueNumber: target.issueNumber,
            issueKey: feedbackIssueKey(target.issueNumber),
            stage: target.stage,
            metadataChanged: false,
            remoteStateRevision: currentRemoteRev,
            rateLimitedUntil: mergedRateLimitedUntil ?? null,
          };
        }

        const titleTsRel = evaluateFieldTimestampRelation(existingSync.externalUpdatedAt, existingObservedAt.title, incomingMs);
        const descTsRel = evaluateFieldTimestampRelation(existingSync.externalUpdatedAt, existingObservedAt.description, incomingMs);
        const stateTsRel = evaluateFieldTimestampRelation(existingSync.externalUpdatedAt, existingObservedAt.state, incomingMs);
        const assigneeTsRel = evaluateFieldTimestampRelation(existingSync.externalUpdatedAt, existingObservedAt.assignee, incomingMs);
        // R15-P1-03: reject both `"older"` AND `"unknown"` (null updated_at) when field has a valid baseline!
        const titleOlderThanObserved = isTimestampUnqualifiedAgainstBaseline(existingSync.externalUpdatedAt, existingObservedAt.title, incomingMs);
        const descOlderThanObserved = isTimestampUnqualifiedAgainstBaseline(existingSync.externalUpdatedAt, existingObservedAt.description, incomingMs);
        const stateOlderThanObserved = isTimestampUnqualifiedAgainstBaseline(existingSync.externalUpdatedAt, existingObservedAt.state, incomingMs);
        const assigneeOlderThanObserved = isTimestampUnqualifiedAgainstBaseline(existingSync.externalUpdatedAt, existingObservedAt.assignee, incomingMs);

        // R9-P1-01, R10-P1-04, R14-P1-02, R23-P1-02 & R23-P1-03: same-timestamp non-authoritative ambiguity check
        // uses each field's effective baseline `max(externalUpdatedAt, fieldObservedUpdatedAt[field])` AND any
        // owned `echo_observed` attempt (compared by stored `leaseToken`, NOT `leaseExpiresAt`!). Even a stale
        // same-timestamp Base webhook (`D@T`) differing from `echo_observed(B)` is flagged ambiguous!
        const isOwnedEchoObserved = <T,>(
          attempt: FeedbackGitLabFieldAttempt<T> | undefined,
        ): attempt is FeedbackGitLabFieldAttempt<T> =>
          Boolean(
            existingSync.leaseToken &&
            attempt &&
            attempt.state === "echo_observed" &&
            attempt.leaseToken === existingSync.leaseToken,
          );
        const isSameTsFieldAmbiguous = <T,>(
          attempt: FeedbackGitLabFieldAttempt<T> | undefined,
          incomingVal: T,
          differsFromBaseOrConflict: boolean,
        ): boolean => {
          if (isOwnedEchoObserved(attempt)) {
            return incomingVal !== attempt.value;
          }
          return differsFromBaseOrConflict;
        };
        if (incomingMs !== null && !input.authoritative) {
          const existingConflicts = existingSync.conflictJson ?? {};
          const ambiguousFields: FeedbackGitLabSyncField[] = [];
          if (
            titleTsRel === "equal" &&
            hasValidRemoteTitle &&
            isSameTsFieldAmbiguous(
              inFlight.attempts?.title,
              remoteTitle,
              remoteTitle !== existingSync.baseTitle ||
                (existingConflicts.title !== undefined && remoteTitle !== existingConflicts.title.remote),
            )
          ) {
            ambiguousFields.push("title");
          }
          if (
            descTsRel === "equal" &&
            descriptionProvided &&
            isSameTsFieldAmbiguous(
              inFlight.attempts?.description,
              normalizedRemoteDesc,
              normalizedRemoteDesc !== existingSync.baseDescription ||
                (existingConflicts.description !== undefined && normalizedRemoteDesc !== existingConflicts.description.remote),
            )
          ) {
            ambiguousFields.push("description");
          }
          if (
            stateTsRel === "equal" &&
            isSameTsFieldAmbiguous(
              inFlight.attempts?.state,
              input.state,
              input.state !== existingSync.baseState ||
                (existingConflicts.state !== undefined && input.state !== existingConflicts.state.remote),
            )
          ) {
            ambiguousFields.push("state");
          }
          if (
            assigneeTsRel === "equal" &&
            assigneesProvided &&
            isSameTsFieldAmbiguous(
              inFlight.attempts?.assignee,
              effectiveAssigneeUserId,
              assigneeSnapshotDiffersFromDb({
                existingExternalAssigneeIds: existingSync.externalAssigneeIds,
                incomingExternalAssigneeIds: input.externalAssigneeIds,
                existingPrimaryGitLabAssigneeId: existingSync.primaryGitlabAssigneeId,
                incomingPrimaryGitLabAssigneeId: effectivePrimaryGitLabAssigneeId,
                existingBaseAssigneeUserId: existingSync.baseAssigneeUserId,
                incomingEffectiveAssigneeUserId: effectiveAssigneeUserId,
              }) ||
                (existingConflicts.assignee !== undefined && effectiveAssigneeUserId !== existingConflicts.assignee.remote),
            )
          ) {
            ambiguousFields.push("assignee");
          }
          if (ambiguousFields.length > 0) {
            // R24-P1-04: include any missing/incomplete fields from this same webhook in the unified
            // pendingRefresh set before early return so stale conflicts on missing fields are also fenced!
            const unifiedPending: FeedbackGitLabSyncField[] = [...ambiguousFields];
            if (!hasValidRemoteTitle) unifiedPending.push("title");
            if (!descriptionProvided) unifiedPending.push("description");
            if (!assigneesProvided) unifiedPending.push("assignee");
            const persisted = await persistInboundPendingRefresh(unifiedPending);
            return {
              action: "needsRefresh",
              feedbackId: target.id,
              issueNumber: target.issueNumber,
              issueKey: feedbackIssueKey(target.issueNumber),
              stage: target.stage,
              metadataChanged: persisted.stateChanged,
              remoteStateRevision: persisted.nextRemoteRev,
              rateLimitedUntil: persisted.rateLimitedUntil,
            };
          }
        }

        const dirty = new Set<FeedbackGitLabSyncField>(normalizeSyncFields(existingSync.dirtyFields));
        const conflicts: FeedbackGitLabConflictMap = { ...(existingSync.conflictJson ?? {}) };
        const pausedReasons = normalizePausedReasons(inFlight);
        const nextAttempts = cloneFieldAttempts(inFlight.attempts);
        const conflictHighWater = { ms: inFlight.maxConflictDetectedAtMs };
        let requeuedByStaleInFlightEcho = false;
        let unblockedDirtyByAttemptEcho = false;
        let deferredAssigneeCheck = Boolean(inFlight.deferredAssigneeCheck);
        let nextPrimaryGitLabAssigneeId = existingSync.primaryGitlabAssigneeId;

        const feedbackPatch: Partial<typeof feedback.$inferInsert> = {};
        let titleChanged = false;
        let descriptionChanged = false;
        let stageChanged = false;
        let assigneeChanged = false;

        const inboundExpectedRevMatched =
          input.expectedRemoteStateRevision === undefined ||
          currentRemoteRev === input.expectedRemoteStateRevision;
        // R12-P1-01/02, R14-P1-02 & R25-P1-02: separate observation eligibility (`authoritative || tsRel === "newer"`)
        // from concurrent `pendingRefresh` clearance (`inboundExpectedRevMatched`) so an authoritative snapshot with
        // strictly newer timestamp that updates business facts ALWAYS advances `observedDifferentAt` too!
        const inboundCanRecordObservation = (tsRel: FieldTimestampRelation) =>
          Boolean(input.authoritative || tsRel === "newer");
        const inboundCanConfirmField = (tsRel: FieldTimestampRelation) =>
          Boolean(inboundCanRecordObservation(tsRel) && inboundExpectedRevMatched);
        const titleCanRecordObservation = inboundCanRecordObservation(titleTsRel);
        const descCanRecordObservation = inboundCanRecordObservation(descTsRel);
        const stateCanRecordObservation = inboundCanRecordObservation(stateTsRel);
        const assigneeCanRecordObservation = inboundCanRecordObservation(assigneeTsRel);
        const titleInboundCanConfirm = inboundCanConfirmField(titleTsRel);
        const descInboundCanConfirm = inboundCanConfirmField(descTsRel);
        const stateInboundCanConfirm = inboundCanConfirmField(stateTsRel);
        const assigneeInboundCanConfirm = inboundCanConfirmField(assigneeTsRel);
        const historicalSupersededRefreshFields = new Set<FeedbackGitLabSyncField>();

        const applyHistoricalFieldEvidence = <T extends string | null>(
          field: FeedbackGitLabSyncField,
          remoteVal: T,
        ) => {
          const evidence = recordHistoricalAttemptEvidence({
            attempt: nextAttempts[field] as FeedbackGitLabFieldAttempt<T> | undefined,
            activeLeaseToken: existingSync.leaseToken,
            remoteVal,
            incomingUpdatedAt: input.externalUpdatedAt,
            incomingMs,
          });
          if (evidence.action === "delete") {
            delete nextAttempts[field];
            if (evidence.scheduleRefresh && !pausedReasons[field]) {
              historicalSupersededRefreshFields.add(field);
            }
          } else if (evidence.action === "update" && evidence.nextAttempt) {
            (nextAttempts as Record<string, unknown>)[field] = evidence.nextAttempt;
          }
        };

        // 1. Title (R13-P1-02, R14-P1-02, R22-P2-02 & R25-P1-01/02)
        let nextBaseTitle = existingSync.baseTitle;
        if (titleOlderThanObserved && hasValidRemoteTitle) {
          applyHistoricalFieldEvidence("title", remoteTitle);
        } else if (!titleOlderThanObserved && hasValidRemoteTitle) {
          const titleWasDirty = dirty.has("title");
          const prevTitleConflict = conflicts.title;
          const prevTitleAttemptState = nextAttempts.title
            ? effectiveAttemptState(nextAttempts.title, existingSync.leaseToken)
            : null;
          const titleResult = reconcileSingleField({
            field: "title",
            mode: "inbound",
            now: lockedNow,
            conflictHighWater,
            baseVal: existingSync.baseTitle,
            localVal: normalizeGitLabIssueTitle(target.title),
            remoteVal: remoteTitle,
            dirty,
            conflicts,
            attempt: nextAttempts.title,
            attemptState: prevTitleAttemptState,
            canAdoptCleanRemote: true,
            canUpdateConflict: true,
            canConfirmRefresh: titleInboundCanConfirm,
            incomingTimestampMs: incomingMs,
          });
          nextBaseTitle = titleResult.nextBase;
          const titleTransition = applyQualifiedInboundAttemptTransition({
            attempt: nextAttempts.title,
            prevAttemptState: prevTitleAttemptState,
            result: titleResult,
            canRecordObservation: titleCanRecordObservation,
            remoteVal: remoteTitle,
            incomingUpdatedAt: input.externalUpdatedAt,
            incomingMs,
          });
          if (titleTransition.nextAttempt) {
            nextAttempts.title = titleTransition.nextAttempt;
          } else {
            delete nextAttempts.title;
            if (titleTransition.deleted && dirty.has("title") && !pausedReasons.title) {
              unblockedDirtyByAttemptEcho = true;
            }
          }
          if (shouldReleasePausedField({
            canConfirm: titleInboundCanConfirm,
            wasDirty: titleWasDirty,
            isDirty: dirty.has("title"),
            conflictTransitioned: didConflictTransition(prevTitleConflict, conflicts.title),
            adoptedRemote: titleResult.adoptRemote,
          })) {
            delete pausedReasons.title;
          }
          if (titleResult.requeuedByEcho) requeuedByStaleInFlightEcho = true;
          if (titleResult.adoptRemote) {
            feedbackPatch.title = remoteTitle;
            titleChanged = true;
          }
        }

        // 2. Description (R23-P1-04 & R25-P1-01/02)
        let nextBaseDescription = existingSync.baseDescription;
        if (descOlderThanObserved && descriptionProvided) {
          applyHistoricalFieldEvidence("description", normalizedRemoteDesc);
        } else if (!descOlderThanObserved && descriptionProvided) {
          const descWasDirty = dirty.has("description");
          const prevDescConflict = conflicts.description;
          const uploadCacheMap = await loadGitLabUploadCacheInTx(tx, {
            teamId: input.teamId,
            instanceKey: input.instanceKey,
            gitlabProjectId: input.gitlabProjectId,
            markdown: target.description,
          });
          const normalizedLocalDesc = normalizeDescriptionForGitLab(target.description, uploadCacheMap);
          const prevDescAttemptState = nextAttempts.description
            ? effectiveAttemptState(nextAttempts.description, existingSync.leaseToken)
            : null;
          const descResult = reconcileSingleField({
            field: "description",
            mode: "inbound",
            now: lockedNow,
            conflictHighWater,
            baseVal: existingSync.baseDescription,
            localVal: normalizedLocalDesc,
            remoteVal: normalizedRemoteDesc,
            dirty,
            conflicts,
            attempt: nextAttempts.description,
            attemptState: prevDescAttemptState,
            canAdoptCleanRemote: true,
            canUpdateConflict: true,
            canConfirmRefresh: descInboundCanConfirm,
            incomingTimestampMs: incomingMs,
          });
          nextBaseDescription = descResult.nextBase;
          const descTransition = applyQualifiedInboundAttemptTransition({
            attempt: nextAttempts.description,
            prevAttemptState: prevDescAttemptState,
            result: descResult,
            canRecordObservation: descCanRecordObservation,
            remoteVal: normalizedRemoteDesc,
            incomingUpdatedAt: input.externalUpdatedAt,
            incomingMs,
          });
          if (descTransition.nextAttempt) {
            nextAttempts.description = descTransition.nextAttempt;
          } else {
            delete nextAttempts.description;
            if (descTransition.deleted && dirty.has("description") && !pausedReasons.description) {
              unblockedDirtyByAttemptEcho = true;
            }
          }
          if (shouldReleasePausedField({
            canConfirm: descInboundCanConfirm,
            wasDirty: descWasDirty,
            isDirty: dirty.has("description"),
            conflictTransitioned: didConflictTransition(prevDescConflict, conflicts.description),
            adoptedRemote: descResult.adoptRemote,
          })) {
            delete pausedReasons.description;
          }
          if (descResult.requeuedByEcho) requeuedByStaleInFlightEcho = true;
          if (descResult.adoptRemote) {
            feedbackPatch.description = mergeRemoteDescriptionPreservingOrfAttachments(target.description, remoteDescription, uploadCacheMap);
            descriptionChanged = true;
          }
        }

        // 3. State (opened/closed)
        let nextBaseState = existingSync.baseState;
        let nextStage: FeedbackStage = target.stage;
        if (stateOlderThanObserved) {
          applyHistoricalFieldEvidence("state", input.state);
        } else {
          const stateWasDirty = dirty.has("state");
          const prevStateConflict = conflicts.state;
          const localState: "opened" | "closed" = target.stage === "closed" ? "closed" : "opened";
          const prevStateAttemptState = nextAttempts.state
            ? effectiveAttemptState(nextAttempts.state, existingSync.leaseToken)
            : null;
          const stateResult = reconcileSingleField({
            field: "state",
            mode: "inbound",
            now: lockedNow,
            conflictHighWater,
            baseVal: existingSync.baseState,
            localVal: localState,
            remoteVal: input.state,
            dirty,
            conflicts,
            attempt: nextAttempts.state,
            attemptState: prevStateAttemptState,
            canAdoptCleanRemote: true,
            canUpdateConflict: true,
            canConfirmRefresh: stateInboundCanConfirm,
            incomingTimestampMs: incomingMs,
          });
          nextBaseState = stateResult.nextBase;
          const stateTransition = applyQualifiedInboundAttemptTransition({
            attempt: nextAttempts.state,
            prevAttemptState: prevStateAttemptState,
            result: stateResult,
            canRecordObservation: stateCanRecordObservation,
            remoteVal: input.state,
            incomingUpdatedAt: input.externalUpdatedAt,
            incomingMs,
          });
          if (stateTransition.nextAttempt) {
            nextAttempts.state = stateTransition.nextAttempt;
          } else {
            delete nextAttempts.state;
            if (stateTransition.deleted && dirty.has("state") && !pausedReasons.state) {
              unblockedDirtyByAttemptEcho = true;
            }
          }
          if (shouldReleasePausedField({
            canConfirm: stateInboundCanConfirm,
            wasDirty: stateWasDirty,
            isDirty: dirty.has("state"),
            conflictTransitioned: didConflictTransition(prevStateConflict, conflicts.state),
            adoptedRemote: stateResult.adoptRemote,
          })) {
            delete pausedReasons.state;
          }
          if (stateResult.requeuedByEcho) requeuedByStaleInFlightEcho = true;
          if (stateResult.adoptRemote) {
            if (input.state === "closed" && target.stage !== "closed") {
              nextStage = "closed";
              feedbackPatch.stage = "closed";
              feedbackPatch.resolution = "resolved";
              feedbackPatch.closedAt = input.closedAt ?? input.externalUpdatedAt ?? lockedNow;
              feedbackPatch.closedByUserId = input.closedByUserId ?? input.botUserId;
              stageChanged = true;
            } else if (input.state === "opened" && target.stage === "closed") {
              if (target.teamAdopted || Boolean(target.assigneeUserId)) {
                nextStage = "open";
              } else {
                nextStage = "triage";
              }
              feedbackPatch.stage = nextStage;
              feedbackPatch.resolution = null;
              feedbackPatch.closedAt = null;
              feedbackPatch.closedByUserId = null;
              stageChanged = true;
            }
          }
        }

        // 4. Assignee (R16-P1-02, R17-P1-02, R23-P1-04 & R25-P1-01/02)
        const existingPendingSet = new Set(normalizeSyncFields(inFlight.pendingRefreshFields));
        const unverifiedSameTsAssigneeSetDiff = Boolean(
          assigneesProvided &&
          !assigneeOlderThanObserved &&
          assigneeTsRel === "equal" &&
          assigneeSnapshotDiffersFromDb({
            existingExternalAssigneeIds: existingSync.externalAssigneeIds,
            incomingExternalAssigneeIds: input.externalAssigneeIds,
            existingPrimaryGitLabAssigneeId: existingSync.primaryGitlabAssigneeId,
            incomingPrimaryGitLabAssigneeId: effectivePrimaryGitLabAssigneeId,
            existingBaseAssigneeUserId: existingSync.baseAssigneeUserId,
            incomingEffectiveAssigneeUserId: effectiveAssigneeUserId,
          }) &&
          existingPendingSet.size > 0 &&
          !existingPendingSet.has("assignee"),
        );
        let nextBaseAssigneeUserId = existingSync.baseAssigneeUserId;
        if (assigneesProvided && assigneeOlderThanObserved) {
          applyHistoricalFieldEvidence("assignee", effectiveAssigneeUserId);
        } else if (assigneesProvided && !assigneeOlderThanObserved && !unverifiedSameTsAssigneeSetDiff) {
          const assigneeWasDirty = dirty.has("assignee");
          const assigneeWasDeferred = deferredAssigneeCheck;
          const prevAssigneeConflict = conflicts.assignee;
          const remoteAssignee = effectiveAssigneeUserId;
          const localAssignee = target.assigneeUserId ?? null;
          const prevAssigneeAttemptState = nextAttempts.assignee
            ? effectiveAttemptState(nextAttempts.assignee, existingSync.leaseToken)
            : null;
          const assigneeResult = reconcileSingleField({
            field: "assignee",
            mode: "inbound",
            now: lockedNow,
            conflictHighWater,
            baseVal: existingSync.baseAssigneeUserId,
            localVal: localAssignee,
            remoteVal: remoteAssignee,
            dirty,
            conflicts,
            attempt: nextAttempts.assignee,
            attemptState: prevAssigneeAttemptState,
            canAdoptCleanRemote: true,
            canUpdateConflict: true,
            canConfirmRefresh: assigneeInboundCanConfirm,
            incomingTimestampMs: incomingMs,
          });
          nextBaseAssigneeUserId = assigneeResult.nextBase;
          // R18-P1-02: stamp `remotePrimaryGitLabAssigneeId` onto `conflicts.assignee` so resolving keeps primary ID consistent!
          if (conflicts.assignee && conflicts.assignee.remote === remoteAssignee) {
            conflicts.assignee = {
              ...conflicts.assignee,
              remotePrimaryGitLabAssigneeId: effectivePrimaryGitLabAssigneeId,
            };
          }
          const assigneeTransition = applyQualifiedInboundAttemptTransition({
            attempt: nextAttempts.assignee,
            prevAttemptState: prevAssigneeAttemptState,
            result: assigneeResult,
            canRecordObservation: assigneeCanRecordObservation,
            remoteVal: remoteAssignee,
            incomingUpdatedAt: input.externalUpdatedAt,
            incomingMs,
          });
          if (assigneeTransition.nextAttempt) {
            nextAttempts.assignee = assigneeTransition.nextAttempt;
          } else {
            delete nextAttempts.assignee;
            if (assigneeTransition.deleted && dirty.has("assignee") && !pausedReasons.assignee) {
              unblockedDirtyByAttemptEcho = true;
            }
          }
          if (assigneeResult.requeuedByEcho) requeuedByStaleInFlightEcho = true;
          if (assigneeResult.clearDeferred) {
            deferredAssigneeCheck = false;
          }
          if (shouldReleasePausedField({
            canConfirm: assigneeInboundCanConfirm,
            wasDirty: assigneeWasDirty,
            isDirty: dirty.has("assignee"),
            conflictTransitioned: didConflictTransition(prevAssigneeConflict, conflicts.assignee),
            adoptedRemote: assigneeResult.adoptRemote,
            wasDeferred: assigneeWasDeferred,
            isDeferred: deferredAssigneeCheck,
          })) {
            delete pausedReasons.assignee;
          }
          if (nextBaseAssigneeUserId === remoteAssignee && !conflicts.assignee) {
            nextPrimaryGitLabAssigneeId = effectivePrimaryGitLabAssigneeId;
          }
          if (assigneeResult.adoptRemote) {
            feedbackPatch.assigneeUserId = remoteAssignee;
            assigneeChanged = true;
          }
        }

        const hasFeedbackChange = Object.keys(feedbackPatch).length > 0;
        if (hasFeedbackChange) {
          await applyExternalFeedbackChangesInTx(tx, {
            teamId: input.teamId,
            target,
            patch: feedbackPatch,
            titleChanged,
            descriptionChanged,
            stageChanged,
            assigneeChanged,
            nextStage,
            updatedBy: input.actorUserId ?? input.botUserId,
            activityActorUserId: input.actorUserId,
            actorDisplayName: input.externalAuthorName || "GitLab",
            nextAssigneeName: effectiveAssigneeName,
            sourceTag: "gitlab",
            suppressNotifications: input.suppressNotifications,
            now: lockedNow,
          });
        }

        const remainingDirty = Array.from(dirty);
        const hasConflicts = Object.keys(conflicts).length > 0;
        // R19-P1-02 & R23-P1-04: preserve DB assignees whenever omitted/incomplete in webhook OR unverified same-ts!
        const inboundCollaboratorSetUnverifiedSameTs = assigneesProvided && !assigneeOlderThanObserved && !unverifiedSameTsAssigneeSetDiff &&
          isCollaboratorSetUnverifiedSameTs({
            assigneeTsRel,
            existingExternalAssigneeIds: existingSync.externalAssigneeIds,
            incomingExternalAssigneeIds: input.externalAssigneeIds,
            existingPrimaryGitLabAssigneeId: existingSync.primaryGitlabAssigneeId,
            incomingPrimaryGitLabAssigneeId: effectivePrimaryGitLabAssigneeId,
            isDedicatedAssigneeRefresh: Boolean(
              input.authoritative && (existingPendingSet.size === 0 || existingPendingSet.has("assignee")),
            ),
            isOwnAssigneePut: false,
            hadActiveAssigneeAttempt: Boolean(inFlight.attempts?.assignee),
          });
        const preserveInboundAssignees =
          !assigneesProvided || assigneeOlderThanObserved || unverifiedSameTsAssigneeSetDiff || inboundCollaboratorSetUnverifiedSameTs;
        const nextExternalAssigneeIds = preserveInboundAssignees
          ? existingSync.externalAssigneeIds
          : input.externalAssigneeIds;
        const assigneesSetChanged = !sameNumberSet(existingSync.externalAssigneeIds, nextExternalAssigneeIds);
        const nextExternalAssigneesRevision = assigneesSetChanged
          ? (inFlight.externalAssigneesRevision ?? 0) + 1
          : inFlight.externalAssigneesRevision;
        const filteredPendingRefresh = normalizeSyncFields(inFlight.pendingRefreshFields).filter((f) => {
          if (f === "title") return !hasValidRemoteTitle || !titleInboundCanConfirm || titleOlderThanObserved;
          if (f === "description") return !descriptionProvided || !descInboundCanConfirm || descOlderThanObserved;
          if (f === "state") return !stateInboundCanConfirm || stateOlderThanObserved;
          if (f === "assignee") return !assigneesProvided || !assigneeInboundCanConfirm || assigneeOlderThanObserved;
          return true;
        });
        const requirePostInboundTitleRefresh = !pausedReasons.title && !hasValidRemoteTitle;
        const requirePostInboundDescRefresh = !pausedReasons.description && !descriptionProvided;
        const requirePostInboundAssigneeRefresh =
          !pausedReasons.assignee && (!assigneesProvided || unverifiedSameTsAssigneeSetDiff || inboundCollaboratorSetUnverifiedSameTs);
        const addedIncompleteFieldRefresh =
          requirePostInboundTitleRefresh || requirePostInboundDescRefresh || (!pausedReasons.assignee && !assigneesProvided);
        const addedAnyPostInboundRefresh =
          requirePostInboundTitleRefresh ||
          requirePostInboundDescRefresh ||
          requirePostInboundAssigneeRefresh ||
          historicalSupersededRefreshFields.size > 0;
        const nextPendingRefreshFields = addedAnyPostInboundRefresh
          ? normalizeSyncFields([
              ...filteredPendingRefresh,
              ...(requirePostInboundTitleRefresh ? (["title"] as const) : []),
              ...(requirePostInboundDescRefresh ? (["description"] as const) : []),
              ...(requirePostInboundAssigneeRefresh ? (["assignee"] as const) : []),
              ...Array.from(historicalSupersededRefreshFields),
            ])
          : filteredPendingRefresh;

        const nextAuthorName = input.externalAuthorKnown && input.externalAuthorName
          ? input.externalAuthorName
          : existingSync.externalAuthorName;
        const nextMilestoneTitle = input.milestoneTitleProvided
          ? input.milestoneTitle
          : existingSync.externalMilestoneTitle;
        const nextExternalState = stateOlderThanObserved ? existingSync.externalState : input.state;
        const nextExternalUpdatedAt = maxTimestampIso(existingSync.externalUpdatedAt, input.externalUpdatedAt);

        const remoteFactsChanged =
          nextBaseTitle !== existingSync.baseTitle ||
          nextBaseDescription !== existingSync.baseDescription ||
          nextBaseState !== existingSync.baseState ||
          nextBaseAssigneeUserId !== existingSync.baseAssigneeUserId ||
          existingSync.externalState !== nextExternalState ||
          existingSync.externalMilestoneTitle !== nextMilestoneTitle ||
          existingSync.externalAuthorName !== nextAuthorName ||
          existingSync.externalUpdatedAt !== nextExternalUpdatedAt ||
          assigneesSetChanged ||
          JSON.stringify(existingSync.conflictJson ?? {}) !== JSON.stringify(conflicts) ||
          JSON.stringify(normalizeSyncFields(inFlight.pendingRefreshFields)) !== JSON.stringify(nextPendingRefreshFields);
        // R24-P1-05: ALWAYS bump `remoteStateRevision` when a non-authoritative incomplete webhook requests
        // refresh (even if the same field was already in `pendingRefreshFields`) so an earlier in-flight GET
        // cannot clear the newer refresh obligation!
        const nextRemoteStateRevision =
          (remoteFactsChanged || (!input.authoritative && addedIncompleteFieldRefresh))
            ? currentRemoteRev + 1
            : currentRemoteRev;

        const nextLocalRevision = requeuedByStaleInFlightEcho
          ? existingSync.localRevision + 1
          : existingSync.localRevision;
        const assigneeStillInBackoff = Boolean(
          nextAttempts.assignee && (
            effectiveAttemptState(nextAttempts.assignee, existingSync.leaseToken) === "uncertain" ||
            effectiveAttemptState(nextAttempts.assignee, existingSync.leaseToken) === "committed_unverified"
          ),
        );
        const wakeImmediately =
          requeuedByStaleInFlightEcho ||
          unblockedDirtyByAttemptEcho ||
          (inboundCollaboratorSetUnverifiedSameTs && !assigneeStillInBackoff && !pausedReasons.assignee) ||
          addedIncompleteFieldRefresh ||
          historicalSupersededRefreshFields.size > 0;
        if (wakeImmediately && !mergedRateLimitedUntil) {
          wakeOutboundAfterCommit = true;
        }
        const lifecycle = deriveIssueSyncLifecycle({
          mode: "inbound",
          now: lockedNow,
          currentStatus: wakeImmediately ? "pending" : existingSync.syncStatus,
          currentNextAttemptAt: wakeImmediately ? lockedNow : existingSync.nextAttemptAt,
          currentLastError: wakeImmediately ? null : existingSync.lastError,
          currentAttempts: wakeImmediately ? 0 : existingSync.attempts,
          currentSyncedRevision: existingSync.syncedRevision,
          localRevision: nextLocalRevision,
          remainingDirty,
          hasConflicts,
          nextAttempts,
          nextPendingRefreshFields,
          nextPausedReasons: pausedReasons,
          nextFieldObservedUpdatedAt: existingObservedAt,
          nextRowExternalUpdatedAt: nextExternalUpdatedAt,
          nextDeferredAssigneeCheck: deferredAssigneeCheck,
          nextRemoteStateRevision,
          nextExternalAssigneesRevision,
          nextMaxConflictDetectedAtMs: conflictHighWater.ms,
          nextMissingTimestampRetries: inboundQualifiesToResetMissingTs ? 0 : inFlight.missingTimestampRetries,
          nextRateLimitedUntil: mergedRateLimitedUntil,
          hasUncertainAttempts: hasUncertainFieldAttempts(nextAttempts, existingSync.leaseToken),
          ...(addedAnyPostInboundRefresh ? { inboundAddedPendingRefresh: true } : {}),
        });

        const metadataChanged =
          existingSync.externalState !== nextExternalState ||
          existingSync.syncStatus !== lifecycle.syncStatus ||
          existingSync.externalMilestoneTitle !== nextMilestoneTitle ||
          existingSync.externalAuthorName !== nextAuthorName ||
          assigneesSetChanged ||
          JSON.stringify(existingSync.conflictJson ?? {}) !== JSON.stringify(conflicts) ||
          JSON.stringify(normalizeSyncFields(inFlight.pendingRefreshFields)) !== JSON.stringify(nextPendingRefreshFields) ||
          JSON.stringify(normalizePausedReasons(inFlight)) !== JSON.stringify(pausedReasons);

        await tx.update(feedbackGitLabIssues).set({
          gitlabProjectPath: input.gitlabProjectPath || existingSync.gitlabProjectPath,
          gitlabIssueId: input.gitlabIssueId || existingSync.gitlabIssueId,
          webUrl: input.webUrl || existingSync.webUrl,
          externalAuthorId: input.externalAuthorKnown ? (input.externalAuthorId ?? existingSync.externalAuthorId) : existingSync.externalAuthorId,
          externalAuthorName: nextAuthorName,
          externalState: nextExternalState,
          externalAssigneeIds: nextExternalAssigneeIds,
          primaryGitlabAssigneeId: nextPrimaryGitLabAssigneeId,
          externalLabels: input.labels,
          externalMilestoneTitle: nextMilestoneTitle,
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
          updatedAt: lockedNow,
        }).where(eq(feedbackGitLabIssues.feedbackId, target.id));

        return {
          action:
            !input.authoritative && addedIncompleteFieldRefresh
              ? "needsRefresh"
              : hasConflicts
                ? "conflict"
                : hasFeedbackChange
                  ? "updated"
                  : "unchanged",
          feedbackId: target.id,
          issueNumber: target.issueNumber,
          issueKey: feedbackIssueKey(target.issueNumber),
          stage: nextStage,
          metadataChanged: hasFeedbackChange || metadataChanged,
          remoteStateRevision: nextRemoteStateRevision,
          rateLimitedUntil: activeRateLimitedUntil(lifecycle.inFlightJson.rateLimitedUntil) ?? null,
        };
      });

      if (outcome.action !== "unchanged" && outcome.action !== "needsRefresh" && outcome.action !== "abortedUnbound" || outcome.metadataChanged) {
        if (outcome.feedbackId) {
          await ports.realtime.publishFeedbackChanged({
            affectsProjects: true,
            feedbackId: outcome.feedbackId,
            scope: { storageScopeId: input.teamId },
          });
        }
      }
      if (wakeOutboundAfterCommit) {
        ports.onGitLabOutboundQueued?.(input.teamId);
      }
      return outcome;
    },

    async upsertInboundGitLabNote(input: InboundGitLabNoteInput): Promise<{ feedbackId: string; noteId: string; changed: boolean; needsRefresh?: boolean } | null> {
      const now = feedbackNowIso();
      const result = await ports.database.transaction(async (tx) => {
        if (!(await checkRepoBindingInTx(
          tx,
          input.teamId,
          input.instanceKey,
          input.gitlabProjectId,
          input.expectedProjectId,
          input.expectedBindingCreatedAt,
        ))) {
          return null;
        }
        const [syncRow] = await tx
          .select({ feedbackId: feedbackGitLabIssues.feedbackId })
          .from(feedbackGitLabIssues)
          .where(and(
            eq(feedbackGitLabIssues.teamId, input.teamId),
            eq(feedbackGitLabIssues.instanceKey, input.instanceKey),
            eq(feedbackGitLabIssues.gitlabProjectId, input.gitlabProjectId),
            eq(feedbackGitLabIssues.issueIid, input.issueIid),
          ))
          .limit(1);
        if (!syncRow) return null;

        // R3-P1-05 & R4-P1-04: match a local ORF note ONLY if unbound (`gitlabNoteId === null`) OR bound to this EXACT `gitlabNoteId`;
        // on non-authoritative snapshots for already-bound notes, request single-note refresh when timestamp is missing or tied with differing body!
        if (input.matchedLocalNoteId) {
          const [localNote] = await tx
            .select()
            .from(feedbackGitLabNotes)
            .where(and(
              eq(feedbackGitLabNotes.id, input.matchedLocalNoteId),
              eq(feedbackGitLabNotes.feedbackId, syncRow.feedbackId),
            ))
            .limit(1)
            .for("update");
          if (localNote && (localNote.gitlabNoteId === null || localNote.gitlabNoteId === input.gitlabNoteId)) {
            const existingMs = parseMs(localNote.externalUpdatedAt);
            const incomingMs = parseMs(input.externalUpdatedAt);
            const nextBody = input.allowEditMatchedBody && localNote.gitlabNoteId !== null && input.body
              ? input.body
              : localNote.body;
            if (localNote.gitlabNoteId !== null) {
              if (existingMs !== null && incomingMs !== null && incomingMs < existingMs) {
                return { feedbackId: syncRow.feedbackId, noteId: localNote.id, changed: false };
              }
              if (!input.authoritative) {
                if (incomingMs === null) {
                  return { feedbackId: syncRow.feedbackId, noteId: localNote.id, changed: false, needsRefresh: true };
                }
                if (existingMs !== null && incomingMs === existingMs && nextBody !== localNote.body) {
                  return { feedbackId: syncRow.feedbackId, noteId: localNote.id, changed: false, needsRefresh: true };
                }
              }
            }
            const nextExtUpdated = maxTimestampIso(localNote.externalUpdatedAt, input.externalUpdatedAt);
            const changed =
              localNote.gitlabNoteId !== input.gitlabNoteId ||
              localNote.deliveryState !== "synced" ||
              localNote.body !== nextBody ||
              localNote.externalUpdatedAt !== nextExtUpdated;
            if (changed) {
              await tx.update(feedbackGitLabNotes).set({
                gitlabNoteId: input.gitlabNoteId,
                body: nextBody,
                deliveryState: "synced",
                lastError: null,
                nextAttemptAt: null,
                leaseToken: null,
                leaseExpiresAt: null,
                externalCreatedAt: input.externalCreatedAt ?? localNote.externalCreatedAt,
                externalUpdatedAt: nextExtUpdated,
                updatedAt: now,
              }).where(eq(feedbackGitLabNotes.id, localNote.id));
            }
            return { feedbackId: syncRow.feedbackId, noteId: localNote.id, changed };
          }
        }

        const noteId = randomUUID();
        const [insertedOrExisting] = await tx.insert(feedbackGitLabNotes).values({
          id: noteId,
          teamId: input.teamId,
          feedbackId: syncRow.feedbackId,
          gitlabNoteId: input.gitlabNoteId,
          authorUserId: input.authorUserId,
          gitlabAuthorId: input.gitlabAuthorId,
          authorName: input.authorName || "GitLab 用户",
          body: input.body,
          source: "gitlab",
          deliveryState: "synced",
          sendAttempted: false,
          lastError: null,
          attempts: 0,
          nextAttemptAt: null,
          leaseToken: null,
          leaseExpiresAt: null,
          externalCreatedAt: input.externalCreatedAt ?? null,
          externalUpdatedAt: input.externalUpdatedAt ?? null,
          createdAt: input.externalCreatedAt ?? now,
          updatedAt: now,
        }).onConflictDoNothing({
          target: [feedbackGitLabNotes.feedbackId, feedbackGitLabNotes.gitlabNoteId],
        }).returning({ id: feedbackGitLabNotes.id });

        if (insertedOrExisting) {
          if (!input.suppressNotifications) {
            const [target] = await tx
              .select({
                id: feedback.id,
                title: feedback.title,
                createdBy: feedback.createdBy,
                assigneeUserId: feedback.assigneeUserId,
                projectId: feedback.projectId,
              })
              .from(feedback)
              .where(and(eq(feedback.id, syncRow.feedbackId), eq(feedback.teamId, input.teamId)))
              .limit(1)
              .for("update");

            if (target) {
              await tx
                .update(feedback)
                .set({ updatedAt: now })
                .where(eq(feedback.id, target.id));

              if (input.authorUserId) {
                await upsertFeedbackParticipants(tx, {
                  teamId: input.teamId,
                  feedbackId: target.id,
                  userIds: [input.authorUserId],
                  participatedAt: now,
                });
              }

              const activityEventId = makeFeedbackActivityId();
              const authorDisplayName = input.authorName || "GitLab 用户";
              await tx.insert(feedbackActivityEvents).values({
                id: activityEventId,
                teamId: input.teamId,
                feedbackId: target.id,
                actorUserId: input.authorUserId,
                activityType: "feedback.comment.created",
                payload: {
                  channel: "gitlab",
                  gitlabNoteId: input.gitlabNoteId,
                  commentMessageId: insertedOrExisting.id,
                  externalAuthorName: authorDisplayName,
                  preview: input.body.slice(0, 160),
                },
                createdAt: now,
              });

              const scope = { storageScopeId: input.teamId };
              const members = await ports.userDirectory.listActiveMembers(scope, tx);
              const activeIds = new Set(members.map((member) => member.id));
              const allRecipients = await getFeedbackOrdinaryNotificationDispatchRecipients(
                tx,
                {
                  getActiveAdminUserIds: async () => members.filter((member) => member.role === "admin").map((member) => member.id),
                  getActiveMemberUserIdsByIds: async (_, ids) => ids.filter((id) => activeIds.has(id)),
                },
                {
                  teamId: input.teamId,
                  feedbackId: target.id,
                  createdBy: target.createdBy,
                  assigneeUserId: target.assigneeUserId,
                  includeCommentParticipants: true,
                },
              );
              const recipients = allRecipients.filter((recipient) => recipient.userId !== input.authorUserId);
              if (recipients.length > 0) {
                const project = target.projectId
                  ? await ports.projectDirectory.getById(scope, target.projectId, tx)
                  : null;
                const dispatch = buildFeedbackCommentCreatedNotificationDispatch({
                  actorName: authorDisplayName,
                  actorUserId: input.authorUserId ?? "",
                  body: input.body,
                  commentMessageId: insertedOrExisting.id,
                  commentMetadata: { channel: "gitlab" },
                  commentThreadId: `gitlab:${target.id}`,
                  feedbackId: target.id,
                  project,
                  recipients,
                  targetTitle: target.title,
                  teamId: input.teamId,
                });
                if (dispatch) {
                  await insertFeedbackNotificationDispatch(tx, {
                    activityEventId,
                    dispatch,
                  });
                }
              }
            }
          }
          return { feedbackId: syncRow.feedbackId, noteId: insertedOrExisting.id, changed: true };
        }

        const [existing] = await tx
          .select()
          .from(feedbackGitLabNotes)
          .where(and(
            eq(feedbackGitLabNotes.feedbackId, syncRow.feedbackId),
            eq(feedbackGitLabNotes.gitlabNoteId, input.gitlabNoteId),
          ))
          .limit(1)
          .for("update");
        if (!existing) return null;

        const existingMs = parseMs(existing.externalUpdatedAt);
        const incomingMs = parseMs(input.externalUpdatedAt);
        if (existingMs !== null && incomingMs !== null && incomingMs < existingMs) {
          return { feedbackId: syncRow.feedbackId, noteId: existing.id, changed: false };
        }

        const nextBody = existing.source === "orf" && !input.allowEditMatchedBody ? existing.body : input.body;
        if (!input.authoritative) {
          if (incomingMs === null) {
            return { feedbackId: syncRow.feedbackId, noteId: existing.id, changed: false, needsRefresh: true };
          }
          if (existingMs !== null && incomingMs === existingMs && nextBody !== existing.body) {
            return { feedbackId: syncRow.feedbackId, noteId: existing.id, changed: false, needsRefresh: true };
          }
        }

        const nextAuthorName = existing.source === "orf" ? existing.authorName : (input.authorName || existing.authorName);
        const nextExtUpdated = maxTimestampIso(existing.externalUpdatedAt, input.externalUpdatedAt);
        if (existing.body === nextBody && existing.authorName === nextAuthorName && existing.deliveryState === "synced" && existing.externalUpdatedAt === nextExtUpdated) {
          return { feedbackId: syncRow.feedbackId, noteId: existing.id, changed: false };
        }

        await tx.update(feedbackGitLabNotes).set({
          body: nextBody,
          authorName: nextAuthorName,
          authorUserId: existing.authorUserId ?? input.authorUserId,
          gitlabAuthorId: input.gitlabAuthorId ?? existing.gitlabAuthorId,
          deliveryState: "synced",
          lastError: null,
          leaseToken: null,
          leaseExpiresAt: null,
          externalUpdatedAt: nextExtUpdated,
          updatedAt: now,
        }).where(eq(feedbackGitLabNotes.id, existing.id));
        return { feedbackId: syncRow.feedbackId, noteId: existing.id, changed: true };
      });

      if (result?.changed) {
        await ports.realtime.publishFeedbackChanged({
          feedbackId: result.feedbackId,
          scope: { storageScopeId: input.teamId },
        });
      }
      return result;
    },

    async listSyncedGitLabNotesBeforeScan(input): Promise<SyncedGitLabNoteCandidate[]> {
      const [syncRow] = await ports.database
        .select({ feedbackId: feedbackGitLabIssues.feedbackId })
        .from(feedbackGitLabIssues)
        .where(and(
          eq(feedbackGitLabIssues.teamId, input.teamId),
          eq(feedbackGitLabIssues.instanceKey, input.instanceKey),
          eq(feedbackGitLabIssues.gitlabProjectId, input.gitlabProjectId),
          eq(feedbackGitLabIssues.issueIid, input.issueIid),
        ))
        .limit(1);
      if (!syncRow) return [];

      const rows = await ports.database
        .select({
          id: feedbackGitLabNotes.id,
          gitlabNoteId: feedbackGitLabNotes.gitlabNoteId,
          updatedAt: feedbackGitLabNotes.updatedAt,
        })
        .from(feedbackGitLabNotes)
        .where(and(
          eq(feedbackGitLabNotes.feedbackId, syncRow.feedbackId),
          eq(feedbackGitLabNotes.deliveryState, "synced"),
          isNotNull(feedbackGitLabNotes.gitlabNoteId),
        ));

      return rows
        .filter((row): row is { id: string; gitlabNoteId: number; updatedAt: string } => row.gitlabNoteId !== null)
        .map((row) => ({ id: row.id, gitlabNoteId: row.gitlabNoteId, updatedAt: row.updatedAt }));
    },

    async reconcileGitLabNotesForIssue(input) {
      if (!input.confirmedDeletedNotes.length) {
        return { deletedCount: 0, remainingUnreconciledCount: 0 };
      }

      let deletedFeedbackId: string | null = null;
      let deletedCount = 0;
      let remainingUnreconciledCount = 0;
      await ports.database.transaction(async (tx) => {
        if (!(await checkRepoBindingInTx(
          tx,
          input.teamId,
          input.instanceKey,
          input.gitlabProjectId,
          input.expectedProjectId,
          input.expectedBindingCreatedAt,
        ))) {
          return;
        }
        const [syncRow] = await tx
          .select({ feedbackId: feedbackGitLabIssues.feedbackId })
          .from(feedbackGitLabIssues)
          .where(and(
            eq(feedbackGitLabIssues.teamId, input.teamId),
            eq(feedbackGitLabIssues.instanceKey, input.instanceKey),
            eq(feedbackGitLabIssues.gitlabProjectId, input.gitlabProjectId),
            eq(feedbackGitLabIssues.issueIid, input.issueIid),
          ))
          .limit(1);
        if (!syncRow) return;
        deletedFeedbackId = syncRow.feedbackId;

        for (const candidate of input.confirmedDeletedNotes) {
          const deleted = await tx
            .delete(feedbackGitLabNotes)
            .where(and(
              eq(feedbackGitLabNotes.feedbackId, syncRow.feedbackId),
              eq(feedbackGitLabNotes.id, candidate.id),
              eq(feedbackGitLabNotes.gitlabNoteId, candidate.gitlabNoteId),
              eq(feedbackGitLabNotes.deliveryState, "synced"),
              eq(feedbackGitLabNotes.updatedAt, candidate.updatedAt),
            ))
            .returning({ id: feedbackGitLabNotes.id });
          if (deleted.length > 0) {
            deletedCount += deleted.length;
          } else {
            // R6-P2-01: distinguish "already deleted by another tx" from "still exists with newer updatedAt -> must keep watermark for retry".
            const [stillExists] = await tx
              .select({ id: feedbackGitLabNotes.id })
              .from(feedbackGitLabNotes)
              .where(and(
                eq(feedbackGitLabNotes.feedbackId, syncRow.feedbackId),
                eq(feedbackGitLabNotes.id, candidate.id),
              ))
              .limit(1);
            if (stillExists) {
              remainingUnreconciledCount += 1;
            }
          }
        }
      });

      if (deletedCount > 0 && deletedFeedbackId) {
        await ports.realtime.publishFeedbackChanged({
          feedbackId: deletedFeedbackId,
          scope: { storageScopeId: input.teamId },
        });
      }
      return { deletedCount, remainingUnreconciledCount };
    },
  };
}
