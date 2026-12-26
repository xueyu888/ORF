import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import {
  feedbackIssueKey,
  feedbackNumberFromKey,
  mergeRemoteDescriptionPreservingOrfAttachments,
  normalizeDescriptionForGitLab,
  normalizeGitLabIssueTitle,
  UNBOUND_REPO_SYNC_ERROR,
  type BoundGitLabRepoTarget,
  type ClaimedOutboundGitLabIssue,
  type ClaimedOutboundGitLabNote,
  type FeedbackGitLabAttemptedValues,
  type FeedbackGitLabConflictMap,
  type FeedbackGitLabFieldAttempt,
  type FeedbackGitLabFieldAttempts,
  type FeedbackGitLabInFlightSnapshot,
  type FeedbackGitLabNoteRecord,
  type FeedbackGitLabSyncConflict,
  type FeedbackGitLabSyncField,
  type FeedbackStage,
  type GitLabSyncCommandPort,
  type GitLabSyncDiagnosticIssue,
  type GitLabSyncDiagnosticNote,
  type InboundGitLabIssueInput,
  type InboundGitLabIssueOutcome,
  type InboundGitLabNoteInput,
  type OutboundGitLabIssueCompletion,
  type OutboundGitLabNoteCompletion,
  type OutboundGitLabPutOutcome,
  type SyncedGitLabNoteCandidate,
} from "../../contracts";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackGitLabIssues,
  feedbackGitLabNotes,
} from "../../infrastructure/database/schema";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import { feedbackNowIso, makeFeedbackActivityId, makeFeedbackId } from "../ids";
import {
  buildFeedbackAssigneeChangedNotificationDispatch,
  buildFeedbackCreatedNotificationDispatch,
} from "../outbox/dispatchPlans";
import { insertFeedbackNotificationDispatch } from "../outbox/dispatchStore";
import { getFeedbackTriageRecipients } from "../outbox/recipients";
import { normalizeCauseCategories, upsertFeedbackParticipants } from "./shared";
import type { FeedbackWriteClient } from "./types";

const VALID_DIRTY_FIELDS = new Set<FeedbackGitLabSyncField>(["title", "description", "state", "assignee"]);

function backoffIso(attempts: number) {
  const seconds = Math.min(300, 5 * Math.pow(2, Math.max(0, attempts - 1)));
  return new Date(Date.now() + seconds * 1000).toISOString();
}

function normalizeDirtyFields(values: readonly string[] | null | undefined): FeedbackGitLabSyncField[] {
  const out: FeedbackGitLabSyncField[] = [];
  for (const item of values ?? []) {
    if (VALID_DIRTY_FIELDS.has(item as FeedbackGitLabSyncField) && !out.includes(item as FeedbackGitLabSyncField)) {
      out.push(item as FeedbackGitLabSyncField);
    }
  }
  return out;
}

function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function maxTimestampIso(existing: string | null | undefined, incoming: string | null | undefined): string | null {
  const existingMs = parseMs(existing);
  const incomingMs = parseMs(incoming);
  if (existingMs === null) return incoming ?? null;
  if (incomingMs === null) return existing ?? null;
  return incomingMs > existingMs ? incoming! : existing!;
}

function isLeaseActive(leaseExpiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  const exp = parseMs(leaseExpiresAt);
  return exp !== null && exp > nowMs;
}

function sameNumberSet(left: readonly number[] | null | undefined, right: readonly number[] | null | undefined): boolean {
  const a = Array.from(new Set(left ?? []));
  const b = Array.from(new Set(right ?? []));
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

function makeStableGitLabNoteId(teamId: string, feedbackId: string, actorUserId: string, clientRequestId: string): string {
  const digest = createHash("sha256")
    .update(`${teamId}\0${feedbackId}\0${actorUserId}\0${clientRequestId}`)
    .digest("hex")
    .slice(0, 32);
  return `gln_${digest}`;
}

const MAX_UNCERTAIN_RECONCILE_CHECKS = 3;
const MAX_UNKNOWN_TIMESTAMP_RETRIES = 5;
const MAX_RATE_LIMIT_DELAY_MS = 24 * 60 * 60 * 1000;

function activeRateLimitedUntil(value: string | null | undefined, nowMs = Date.now()): string | undefined {
  const ms = parseMs(value);
  return value && ms !== null && ms > nowMs ? new Date(ms).toISOString() : undefined;
}

function applyRateLimitFloor(plannedIso: string, rateLimitedUntil: string | null | undefined): string {
  const plannedMs = parseMs(plannedIso);
  const rlMs = parseMs(rateLimitedUntil);
  if (rlMs !== null && (plannedMs === null || rlMs > plannedMs)) {
    return new Date(rlMs).toISOString();
  }
  return plannedIso;
}
const MISSING_TIMESTAMP_MANUAL_ERROR =
  "GitLab 返回的远端问题持续缺少更新时间，无法安全核对最新状态，已暂停自动重试；请检查后点击「重试同步」";
const DEFAULT_MANUAL_ATTENTION_ERROR =
  "先前超时的 GitLab 写回结果持续未确认，已暂停自动重试；请核对远端内容后点击「重试同步」";
const UNVERIFIED_PUT_MANUAL_ERROR =
  "已提交的 GitLab 写回因缺少更新时间持续未核实，已暂停该字段自动同步；请核对远端内容后点击「重试同步」";

function allocateConflictDetectedAt(
  prevDetectedAt: string | undefined,
  highWater: { ms: number | undefined },
  nowIso: string,
): string {
  const nowMs = parseMs(nowIso) ?? Date.now();
  const prevMs = parseMs(prevDetectedAt);
  const nextMs = Math.max(
    nowMs,
    prevMs !== null ? prevMs + 1 : 0,
    typeof highWater.ms === "number" && Number.isFinite(highWater.ms) ? highWater.ms + 1 : 0,
  );
  highWater.ms = nextMs;
  return new Date(nextMs).toISOString();
}

// R23-P1-03: separate lease expiry (takeover eligibility) from leaseToken ownership!
// While the row's stored `leaseToken` still matches `attempt.leaseToken`, that request has NOT been
// taken over yet and its `completeOutboundGitLabIssueSync` can still commit, so `"sending"` and
// `"echo_observed"` keep their pending evidence state until completion or actual Worker takeover!
function effectiveAttemptState(
  attempt: FeedbackGitLabFieldAttempt<unknown>,
  activeLeaseToken: string | null | undefined,
): "sending" | "echo_observed" | "uncertain" | "committed_unverified" | "echo_verify" {
  if (attempt.state === "echo_verify" || attempt.state === "committed_unverified") {
    return attempt.state;
  }
  if (
    (attempt.state === "sending" || attempt.state === "echo_observed") &&
    Boolean(activeLeaseToken) &&
    activeLeaseToken === attempt.leaseToken
  ) {
    return attempt.state;
  }
  return "uncertain";
}

function hasUncertainFieldAttempts(
  attempts: FeedbackGitLabFieldAttempts | undefined,
  activeLeaseToken: string | null | undefined,
): boolean {
  if (!attempts) return false;
  for (const attempt of Object.values(attempts)) {
    if (!attempt) continue;
    const state = effectiveAttemptState(attempt, activeLeaseToken);
    if (state === "uncertain" || state === "committed_unverified") {
      return true;
    }
  }
  return false;
}

/**
 * R25-P1-01: records causal historical observation evidence from an older/out-of-order inbound snapshot
 * WITHOUT mutating any business fields, `base*`, or `externalUpdatedAt`:
 * - For `sending` / `echo_observed`: records `observedDifferentAt = max(..., incomingUpdatedAt)` so a late
 *   PUT commit at `T2 < T3` knows it was superseded by `E@T3`.
 * - For `echo_verify` / `committed_unverified`: if `committedAt` is known and `incomingMs > committedAt`,
 *   immediately deletes the superseded echo identity and requests authoritative refresh!
 */
function recordHistoricalAttemptEvidence<T>(params: {
  readonly attempt: FeedbackGitLabFieldAttempt<T> | undefined;
  readonly activeLeaseToken: string | null | undefined;
  readonly remoteVal: T;
  readonly incomingUpdatedAt: string | null;
  readonly incomingMs: number | null;
}): {
  readonly action: "none" | "update" | "delete";
  readonly nextAttempt?: FeedbackGitLabFieldAttempt<T>;
  readonly scheduleRefresh?: boolean;
} {
  const { attempt, activeLeaseToken, remoteVal, incomingUpdatedAt, incomingMs } = params;
  if (!attempt || incomingMs === null || !incomingUpdatedAt || remoteVal === attempt.value) {
    return { action: "none" };
  }
  const state = effectiveAttemptState(attempt, activeLeaseToken);
  if (state === "echo_verify" || state === "committed_unverified") {
    const committedMs = parseMs(attempt.committedAt);
    if (committedMs !== null && incomingMs > committedMs) {
      return { action: "delete", scheduleRefresh: true };
    }
    const nextObservedDiffAt = maxTimestampIso(attempt.observedDifferentAt, incomingUpdatedAt);
    if (nextObservedDiffAt && nextObservedDiffAt !== attempt.observedDifferentAt) {
      return { action: "update", nextAttempt: { ...attempt, observedDifferentAt: nextObservedDiffAt } };
    }
    return { action: "none" };
  }
  if (state === "sending" || state === "echo_observed") {
    const nextObservedDiffAt = maxTimestampIso(attempt.observedDifferentAt, incomingUpdatedAt);
    if (nextObservedDiffAt && nextObservedDiffAt !== attempt.observedDifferentAt) {
      return { action: "update", nextAttempt: { ...attempt, observedDifferentAt: nextObservedDiffAt } };
    }
  }
  return { action: "none" };
}

/**
 * R25-P1-02: single 4-field transition helper for qualified inbound reconciliation updates.
 * Separates field observation eligibility (`canRecordObservation = authoritative || tsRel === "newer"`)
 * from pending-refresh clearance (`inboundExpectedRevMatched`), so an authoritative GET whose timestamp is
 * strictly newer than all baselines ALWAYS records `observedDifferentAt` when it updates business facts!
 */
function applyQualifiedInboundAttemptTransition<T>(params: {
  readonly attempt: FeedbackGitLabFieldAttempt<T> | undefined;
  readonly prevAttemptState: "sending" | "echo_observed" | "uncertain" | "committed_unverified" | "echo_verify" | null;
  readonly result: FieldReconcileResult<T>;
  readonly canRecordObservation: boolean;
  readonly remoteVal: T;
  readonly incomingUpdatedAt: string | null;
  readonly incomingMs: number | null;
}): {
  readonly nextAttempt: FeedbackGitLabFieldAttempt<T> | undefined;
  readonly deleted: boolean;
} {
  const { attempt, prevAttemptState, result, canRecordObservation, remoteVal, incomingUpdatedAt, incomingMs } = params;
  if (result.recordEchoObserved && attempt) {
    return {
      nextAttempt: {
        value: attempt.value,
        leaseToken: attempt.leaseToken,
        state: "echo_observed",
        ...(attempt.observedDifferentAt ? { observedDifferentAt: attempt.observedDifferentAt } : {}),
      },
      deleted: false,
    };
  }
  if (result.deleteAttempt) {
    return { nextAttempt: undefined, deleted: Boolean(attempt) };
  }
  if (
    attempt &&
    canRecordObservation &&
    (prevAttemptState === "sending" || prevAttemptState === "echo_observed") &&
    remoteVal !== attempt.value
  ) {
    const observedDiffAt =
      incomingMs !== null
        ? maxTimestampIso(attempt.observedDifferentAt, incomingUpdatedAt)
        : attempt.observedDifferentAt;
    return {
      nextAttempt: {
        value: attempt.value,
        leaseToken: attempt.leaseToken,
        state: "sending",
        ...(observedDiffAt ? { observedDifferentAt: observedDiffAt } : {}),
      },
      deleted: false,
    };
  }
  return { nextAttempt: attempt, deleted: false };
}

type FieldScheduleState = "paused" | "backoff" | "immediate" | "done";

/**
 * R20-P1-04: single authoritative per-field schedule classification shared across lifecycle,
 * completion, and backoff preservation. A field has at most ONE effective schedule state:
 * `paused > backoff > immediate > done`, so same-field `pendingRefresh` / `dirty` / `deferred`
 * can NEVER bypass that field's pause or bounded uncertain backoff!
 */
function classifyFieldScheduleState(params: {
  readonly field: FeedbackGitLabSyncField;
  readonly dirtySet: ReadonlySet<FeedbackGitLabSyncField>;
  readonly pendingRefreshSet: ReadonlySet<FeedbackGitLabSyncField>;
  readonly pausedSet: ReadonlySet<FeedbackGitLabSyncField>;
  readonly attemptState: "sending" | "echo_observed" | "uncertain" | "committed_unverified" | "echo_verify" | null;
  readonly deferredAssigneeCheck: boolean;
  readonly deferredParkedFrozen: boolean;
}): FieldScheduleState {
  if (params.pausedSet.has(params.field)) return "paused";
  if (params.attemptState === "uncertain" || params.attemptState === "committed_unverified") {
    return "backoff";
  }
  const hasActiveDeferred = params.field === "assignee" && params.deferredAssigneeCheck && !params.deferredParkedFrozen;
  if (
    params.dirtySet.has(params.field) ||
    hasActiveDeferred ||
    params.attemptState === "echo_verify" ||
    params.pendingRefreshSet.has(params.field)
  ) {
    return "immediate";
  }
  return "done";
}

function cloneFieldAttempts(attempts: FeedbackGitLabFieldAttempts | undefined): FeedbackGitLabFieldAttempts {
  if (!attempts) return {};
  const out: FeedbackGitLabFieldAttempts = {};
  if (attempts.title) out.title = { ...attempts.title };
  if (attempts.description) out.description = { ...attempts.description };
  if (attempts.state) out.state = { ...attempts.state };
  if (attempts.assignee) out.assignee = { ...attempts.assignee };
  return out;
}

function extractAttemptValues(attempts: FeedbackGitLabFieldAttempts | undefined): FeedbackGitLabAttemptedValues | undefined {
  if (!attempts) return undefined;
  const values: FeedbackGitLabAttemptedValues = {};
  if (attempts.title) values.title = attempts.title.value;
  if (attempts.description) values.description = attempts.description.value;
  if (attempts.state) values.state = attempts.state.value;
  if (attempts.assignee) values.assigneeUserId = attempts.assignee.value;
  return Object.keys(values).length > 0 ? values : undefined;
}

function normalizePendingRefreshFields(values: readonly string[] | null | undefined): FeedbackGitLabSyncField[] {
  return normalizeDirtyFields(values);
}

type FeedbackGitLabPausedReasonMap = Partial<Record<FeedbackGitLabSyncField, string>>;
type FeedbackGitLabObservedUpdatedAtMap = Partial<Record<FeedbackGitLabSyncField, string>>;

function normalizePausedReasons(inFlight: FeedbackGitLabInFlightSnapshot | null | undefined): FeedbackGitLabPausedReasonMap {
  const out: FeedbackGitLabPausedReasonMap = {};
  if (inFlight?.pausedReasons) {
    for (const field of ["title", "description", "state", "assignee"] as const) {
      const reason = inFlight.pausedReasons[field];
      if (typeof reason === "string" && reason.trim()) {
        out[field] = reason.trim();
      }
    }
  }
  for (const field of normalizeDirtyFields(inFlight?.pausedFields)) {
    if (!out[field]) {
      out[field] = DEFAULT_MANUAL_ATTENTION_ERROR;
    }
  }
  return out;
}

function pausedFieldList(pausedReasons: FeedbackGitLabPausedReasonMap | undefined): FeedbackGitLabSyncField[] {
  if (!pausedReasons) return [];
  return (["title", "description", "state", "assignee"] as const).filter((f) => Boolean(pausedReasons[f]));
}

function formatPausedReasonsMessage(pausedReasons: FeedbackGitLabPausedReasonMap | undefined): string {
  const uniqueReasons = Array.from(new Set(
    pausedFieldList(pausedReasons)
      .map((field) => pausedReasons?.[field]?.trim())
      .filter((msg): msg is string => Boolean(msg)),
  ));
  return uniqueReasons.length > 0 ? uniqueReasons.join("；") : DEFAULT_MANUAL_ATTENTION_ERROR;
}

function normalizeFieldObservedUpdatedAt(
  map: FeedbackGitLabObservedUpdatedAtMap | null | undefined,
  rowExternalUpdatedAt?: string | null,
): FeedbackGitLabObservedUpdatedAtMap {
  const out: FeedbackGitLabObservedUpdatedAtMap = {};
  if (!map) return out;
  const rowMs = parseMs(rowExternalUpdatedAt);
  for (const field of ["title", "description", "state", "assignee"] as const) {
    const ts = map[field];
    const tsMs = parseMs(ts);
    if (ts && tsMs !== null && (rowMs === null || tsMs > rowMs)) {
      out[field] = ts;
    }
  }
  return out;
}

type FieldTimestampRelation = "older" | "equal" | "newer" | "unknown";

function effectiveFieldBaselineMs(
  rowExternalUpdatedAt: string | null | undefined,
  fieldObservedAt: string | null | undefined,
): number | null {
  const rowMs = parseMs(rowExternalUpdatedAt);
  const fieldMs = parseMs(fieldObservedAt);
  if (rowMs === null) return fieldMs;
  if (fieldMs === null) return rowMs;
  return Math.max(rowMs, fieldMs);
}

/**
 * R14-P1-01, R14-P1-02 & R15-P1-03: single shared per-field remote timestamp baseline comparator used across
 * inbound Webhooks, pre-PUT gate, and outbound completion. Effective lower bound for a field is
 * `max(rowExternalUpdatedAt, fieldObservedUpdatedAt[field])`.
 */
function evaluateFieldTimestampRelation(
  rowExternalUpdatedAt: string | null | undefined,
  fieldObservedAt: string | null | undefined,
  incomingMs: number | null,
): FieldTimestampRelation {
  if (incomingMs === null) return "unknown";
  const baselineMs = effectiveFieldBaselineMs(rowExternalUpdatedAt, fieldObservedAt);
  if (baselineMs === null) return "newer";
  if (incomingMs < baselineMs) return "older";
  if (incomingMs === baselineMs) return "equal";
  return "newer";
}

/**
 * R15-P1-03: once a field has a reliable timestamp baseline (`max(row, field) !== null`), both strictly
 * older timestamps (`"older"`) AND timestamp-less snapshots (`"unknown"`) are unqualified to confirm dirty,
 * clear pauses, consume attempts, overwrite externalState, or replace full assignee lists!
 * Records that have NEVER observed any remote timestamp (`baselineMs === null`) keep compatibility.
 */
function isTimestampUnqualifiedAgainstBaseline(
  rowExternalUpdatedAt: string | null | undefined,
  fieldObservedAt: string | null | undefined,
  incomingMs: number | null,
): boolean {
  const rel = evaluateFieldTimestampRelation(rowExternalUpdatedAt, fieldObservedAt, incomingMs);
  if (rel === "older") return true;
  if (rel === "unknown") {
    return effectiveFieldBaselineMs(rowExternalUpdatedAt, fieldObservedAt) !== null;
  }
  return false;
}

function maxEffectiveBaselineMs(
  rowExternalUpdatedAt: string | null | undefined,
  fieldObserved: FeedbackGitLabObservedUpdatedAtMap | undefined,
): number | null {
  let maxMs = parseMs(rowExternalUpdatedAt);
  if (fieldObserved) {
    for (const field of ["title", "description", "state", "assignee"] as const) {
      const ms = parseMs(fieldObserved[field]);
      if (ms !== null && (maxMs === null || ms > maxMs)) {
        maxMs = ms;
      }
    }
  }
  return maxMs;
}

/**
 * R17-P1-02: compare assignee snapshots by BOTH collaborator set AND chosen primary assignee identity.
 * Swapping non-primary collaborators stays equivalent; changing primary order (`[A,C]` vs `[C,A]`) is detected!
 */
function assigneeSnapshotDiffersFromDb(params: {
  readonly existingExternalAssigneeIds: readonly number[];
  readonly incomingExternalAssigneeIds: readonly number[];
  readonly existingPrimaryGitLabAssigneeId: number | null;
  readonly incomingPrimaryGitLabAssigneeId: number | null;
  readonly existingBaseAssigneeUserId: string | null;
  readonly incomingEffectiveAssigneeUserId: string | null;
}): boolean {
  return (
    !sameNumberSet(params.existingExternalAssigneeIds, params.incomingExternalAssigneeIds) ||
    params.incomingPrimaryGitLabAssigneeId !== params.existingPrimaryGitLabAssigneeId ||
    params.incomingEffectiveAssigneeUserId !== params.existingBaseAssigneeUserId
  );
}

/**
 * R18-P1-03 & R19-P1-02: shared collaborator-set qualification across BOTH inbound and outbound paths!
 * At the same timestamp (`assigneeTsRel === "equal"`), preserve DB's `externalAssigneeIds` and require
 * a dedicated post-attempt authoritative verification whenever:
 * 1. An active assignee attempt was present on this turn and the non-primary external collaborators differ
 *    (e.g. lagging `[B]@T0` dropping collaborator `C` after PUT `[B,C]` — R19-05 & R20-03/04), OR
 * 2. The full collaborator set differs on a read that is neither our own assignee PUT nor a dedicated
 *    authoritative assignee refresh (R17-03).
 */
function isCollaboratorSetUnverifiedSameTs(params: {
  readonly assigneeTsRel: FieldTimestampRelation;
  readonly existingExternalAssigneeIds: readonly number[];
  readonly incomingExternalAssigneeIds: readonly number[];
  readonly existingPrimaryGitLabAssigneeId: number | null;
  readonly incomingPrimaryGitLabAssigneeId: number | null;
  readonly isDedicatedAssigneeRefresh: boolean;
  readonly isOwnAssigneePut: boolean;
  readonly hadActiveAssigneeAttempt: boolean;
}): boolean {
  if (params.assigneeTsRel !== "equal" || params.isOwnAssigneePut) return false;
  if (sameNumberSet(params.existingExternalAssigneeIds, params.incomingExternalAssigneeIds)) return false;
  if (params.hadActiveAssigneeAttempt) {
    const existingNonPrimary = params.existingExternalAssigneeIds.filter(
      (id) => id !== params.existingPrimaryGitLabAssigneeId,
    );
    const incomingNonPrimary = params.incomingExternalAssigneeIds.filter(
      (id) => id !== params.incomingPrimaryGitLabAssigneeId,
    );
    if (!sameNumberSet(existingNonPrimary, incomingNonPrimary)) {
      return true;
    }
  }
  return !params.isDedicatedAssigneeRefresh;
}

function collectActiveSyncFields(params: {
  readonly dirtyFields?: readonly FeedbackGitLabSyncField[];
  readonly pendingRefreshFields?: readonly FeedbackGitLabSyncField[];
  readonly attempts?: FeedbackGitLabFieldAttempts;
  readonly pausedReasons?: FeedbackGitLabPausedReasonMap;
  readonly deferredAssigneeCheck?: boolean;
}): FeedbackGitLabSyncField[] {
  const fields = new Set<FeedbackGitLabSyncField>();
  for (const field of params.dirtyFields ?? []) fields.add(field);
  for (const field of params.pendingRefreshFields ?? []) fields.add(field);
  if (params.attempts) {
    for (const field of ["title", "description", "state", "assignee"] as const) {
      if (params.attempts[field]) fields.add(field);
    }
  }
  if (params.pausedReasons) {
    for (const field of pausedFieldList(params.pausedReasons)) fields.add(field);
  }
  if (params.deferredAssigneeCheck) fields.add("assignee");
  return Array.from(fields);
}

/**
 * R17-P2-03: reset `missingTimestampRetries` ONLY when the incoming snapshot carries a valid timestamp
 * that qualifies against every currently active field's effective baseline (`max(row, fieldObserved)`).
 */
function shouldResetMissingTimestampRetries(params: {
  readonly rowExternalUpdatedAt: string | null | undefined;
  readonly fieldObservedUpdatedAt: FeedbackGitLabObservedUpdatedAtMap | undefined;
  readonly incomingMs: number | null;
  readonly activeFields?: readonly FeedbackGitLabSyncField[];
}): boolean {
  if (params.incomingMs === null) return false;
  const fieldsToCheck = params.activeFields?.length
    ? params.activeFields
    : (["title", "description", "state", "assignee"] as const);
  return fieldsToCheck.every(
    (field) =>
      !isTimestampUnqualifiedAgainstBaseline(
        params.rowExternalUpdatedAt,
        params.fieldObservedUpdatedAt?.[field],
        params.incomingMs,
      ),
  );
}

function buildBoundRepositoriesCondition(boundRepositories: readonly BoundGitLabRepoTarget[]) {
  const uniquePairs = new Map<string, BoundGitLabRepoTarget>();
  for (const item of boundRepositories) {
    if (!item.teamId || !item.gitlabProjectId) continue;
    uniquePairs.set(`${item.teamId}\0${item.gitlabProjectId}`, item);
  }
  const pairs = Array.from(uniquePairs.values());
  if (!pairs.length) return null;
  const predicates = pairs.map((pair) =>
    and(
      eq(feedbackGitLabIssues.teamId, pair.teamId),
      eq(feedbackGitLabIssues.gitlabProjectId, pair.gitlabProjectId),
    )!,
  );
  return predicates.length === 1 ? predicates[0]! : or(...predicates)!;
}

function buildInFlightSnapshot(input: {
  readonly attempts?: FeedbackGitLabFieldAttempts;
  readonly pendingRefreshFields?: readonly FeedbackGitLabSyncField[];
  readonly pausedReasons?: FeedbackGitLabPausedReasonMap;
  readonly fieldObservedUpdatedAt?: FeedbackGitLabObservedUpdatedAtMap;
  readonly rowExternalUpdatedAt?: string | null;
  readonly deferredAssigneeCheck?: boolean;
  readonly remoteStateRevision?: number;
  readonly externalAssigneesRevision?: number;
  readonly maxConflictDetectedAtMs?: number;
  readonly missingTimestampRetries?: number;
  readonly rateLimitedUntil?: string | null;
  readonly nowMs?: number;
}): FeedbackGitLabInFlightSnapshot {
  const hasAttempts = Boolean(input.attempts && Object.keys(input.attempts).length > 0);
  const pendingRefresh = normalizePendingRefreshFields(input.pendingRefreshFields);
  const pausedReasons = normalizePausedReasons({ pausedReasons: input.pausedReasons });
  const hasPausedReasons = Object.keys(pausedReasons).length > 0;
  const fieldObserved = normalizeFieldObservedUpdatedAt(input.fieldObservedUpdatedAt, input.rowExternalUpdatedAt);
  const hasFieldObserved = Object.keys(fieldObserved).length > 0;
  const deferred = Boolean(input.deferredAssigneeCheck);
  const remoteRev = typeof input.remoteStateRevision === "number" && input.remoteStateRevision > 0
    ? input.remoteStateRevision
    : undefined;
  const assigneesRev = typeof input.externalAssigneesRevision === "number" && input.externalAssigneesRevision > 0
    ? input.externalAssigneesRevision
    : undefined;
  const maxConflictMs = typeof input.maxConflictDetectedAtMs === "number" && Number.isFinite(input.maxConflictDetectedAtMs)
    ? input.maxConflictDetectedAtMs
    : undefined;
  const missingTsRetries =
    typeof input.missingTimestampRetries === "number" && Number.isFinite(input.missingTimestampRetries) && input.missingTimestampRetries > 0
      ? Math.floor(input.missingTimestampRetries)
      : undefined;
  const rateLimitedUntil = activeRateLimitedUntil(input.rateLimitedUntil, input.nowMs);
  if (
    !hasAttempts &&
    !pendingRefresh.length &&
    !hasPausedReasons &&
    !hasFieldObserved &&
    !deferred &&
    remoteRev === undefined &&
    assigneesRev === undefined &&
    maxConflictMs === undefined &&
    missingTsRetries === undefined &&
    rateLimitedUntil === undefined
  ) {
    return {};
  }
  return {
    ...(hasAttempts ? { attempts: input.attempts } : {}),
    ...(pendingRefresh.length ? { pendingRefreshFields: pendingRefresh } : {}),
    ...(hasPausedReasons ? { pausedReasons } : {}),
    ...(hasFieldObserved ? { fieldObservedUpdatedAt: fieldObserved } : {}),
    ...(deferred ? { deferredAssigneeCheck: true } : {}),
    ...(remoteRev !== undefined ? { remoteStateRevision: remoteRev } : {}),
    ...(assigneesRev !== undefined ? { externalAssigneesRevision: assigneesRev } : {}),
    ...(maxConflictMs !== undefined ? { maxConflictDetectedAtMs: maxConflictMs } : {}),
    ...(missingTsRetries !== undefined ? { missingTimestampRetries: missingTsRetries } : {}),
    ...(rateLimitedUntil !== undefined ? { rateLimitedUntil } : {}),
  };
}

type FieldRefreshDisposition = "preserve" | "request" | "confirmed";

type FieldReconcileResult<T> = {
  nextBase: T;
  adoptRemote: boolean;
  requeuedByEcho: boolean;
  /** True when inbound matched an actively `"sending"` attempt with `remoteVal !== localVal`; caller transitions attempt to `"echo_observed"` instead of deleting it (R21-P1-01). */
  recordEchoObserved?: boolean;
  deferredFrozen: boolean;
  clearDeferred: boolean;
  needsRefresh: boolean;
  refreshDisposition: FieldRefreshDisposition;
  deleteAttempt: boolean;
  retainEchoVerify: boolean;
  uncertainUnconfirmed: boolean;
};

/**
 * Single authoritative 3-way field reconciliation engine shared by `upsertInboundGitLabIssue`
 * and `completeOutboundGitLabIssueSync`. Always checks remote snapshot validity BEFORE updating
 * or clearing conflicts, adopting remote values, consuming `echo_verify`, clearing `pendingRefresh`,
 * or clearing dirty fields.
 */
function reconcileSingleField<T extends string | null>(params: {
  readonly field: FeedbackGitLabSyncField;
  readonly mode: "inbound" | "outbound";
  readonly now: string;
  readonly conflictHighWater: { ms: number | undefined };
  readonly baseVal: T;
  readonly localVal: T;
  readonly remoteVal: T;
  readonly dirty: Set<FeedbackGitLabSyncField>;
  readonly conflicts: FeedbackGitLabConflictMap;
  readonly attempt: FeedbackGitLabFieldAttempt<T> | undefined;
  readonly attemptState: "sending" | "echo_observed" | "uncertain" | "committed_unverified" | "echo_verify" | null;
  readonly canAdoptCleanRemote: boolean;
  readonly canUpdateConflict: boolean;
  /** True ONLY when this input is qualified to confirm/clear existing `pendingRefresh` or un-matched `echo_verify` (R12-P1-01/02). */
  readonly canConfirmRefresh: boolean;
  /** Valid incoming remote `updated_at` timestamp (ms), used to causally clear superseded `committed_unverified` (`T3 > committedAt`, R20-P1-01). */
  readonly incomingTimestampMs?: number | null;
  /** True ONLY when a subsequent independent successful PUT returned a valid full primary snapshot, causally concluding `committed_unverified` (R18-P1-01). */
  readonly causalWriteConfirmed?: boolean;
  readonly canConfirmDirty?: boolean;
  readonly deferIfFrozen?: boolean;
  readonly wasPushed?: boolean;
  readonly hasPushedVal?: boolean;
  readonly pushedVal?: T;
  readonly canRecordNewConflict?: boolean;
  readonly currentLeaseToken?: string | null;
}): FieldReconcileResult<T> {
  const {
    field,
    mode,
    now,
    conflictHighWater,
    baseVal,
    localVal,
    remoteVal,
    dirty,
    conflicts,
    attempt,
    attemptState,
    canAdoptCleanRemote,
    canUpdateConflict,
    canConfirmRefresh,
    incomingTimestampMs = null,
    causalWriteConfirmed = false,
    canConfirmDirty = true,
    deferIfFrozen,
    wasPushed,
    hasPushedVal,
    pushedVal,
    canRecordNewConflict,
    currentLeaseToken,
  } = params;

  // R22-P1-01/02/03: while an owning PUT lease is actively in flight and has already observed a matching
  // value (`echo_observed`), duplicate or unrelated inbound snapshots carrying that same value are an
  // idempotent no-op — NEVER delete `echo_observed` prematurely and NEVER mutate `base` or `dirty`!
  if (
    mode === "inbound" &&
    attemptState === "echo_observed" &&
    attempt &&
    attempt.value === remoteVal &&
    remoteVal !== localVal
  ) {
    return {
      nextBase: baseVal,
      adoptRemote: false,
      requeuedByEcho: false,
      deferredFrozen: false,
      clearDeferred: false,
      needsRefresh: false,
      refreshDisposition: "preserve",
      deleteAttempt: false,
      retainEchoVerify: false,
      uncertainUnconfirmed: false,
    };
  }

  const existingConflict = conflicts[field];
  const ownedByCurrentLease = Boolean(
    mode === "outbound" && attempt && currentLeaseToken && attempt.leaseToken === currentLeaseToken,
  );
  // R13-P1-01 & R22-P1-01: persisted `attempts[field]` is the SOLE authority for echo identity.
  // An active inbound `"echo_observed"` only defers to its owning PUT (`ownedByCurrentLease` on outbound);
  // if a newer differing remote value `E` arrives inbound, `attemptMatchedValue` is false so `E` reconciles cleanly!
  const attemptMatchedValue = Boolean(
    attempt &&
    (attemptState !== "echo_observed" || ownedByCurrentLease) &&
    attempt.value === remoteVal,
  );
  const matchesAttempt = attemptMatchedValue;
  // R20-P1-01: once a `committed_unverified` PUT carries a valid `committedAt` (T2), ANY strictly newer
  // remote snapshot (T3 > T2 via GET OR Webhook) with a differing value causally proves the committed PUT
  // is already in the past and ends its echo identity! Real-timeout `uncertain` never uses this shortcut.
  const committedAtMs = attemptState === "committed_unverified" ? parseMs(attempt?.committedAt) : null;
  const committedSupersededByTimestamp = Boolean(
    committedAtMs !== null &&
    incomingTimestampMs !== null &&
    incomingTimestampMs > committedAtMs &&
    !attemptMatchedValue,
  );
  const effectiveCausalWriteConfirmed = Boolean(causalWriteConfirmed || committedSupersededByTimestamp);
  // R11-P1-01, R12-P1-01, R13-P1-01, R18-P1-01 & R20-P1-01:
  // - Only a STILL-OWNED attempt (`ownedByCurrentLease && attemptMatchedValue`) may transition to `"echo_verify"`.
  // - Un-matched `"echo_verify"` is consumed by a qualified refresh (`canConfirmRefresh`).
  // - Un-matched `"committed_unverified"` stays protected against lagging GETs, yet IS causally concluded by
  //   either a subsequent independent successful PUT's valid full snapshot OR a strictly newer snapshot (`T3 > committedAt`).
  // - Un-matched `"uncertain"` (real PUT timeout/408/5xx) is NEVER deleted unless its own echo value is observed (bounded 3 checks).
  const canRetainEchoVerify = Boolean(mode === "outbound" && ownedByCurrentLease && attemptMatchedValue);
  const resolvedRefreshDisposition: FieldRefreshDisposition = canConfirmRefresh ? "confirmed" : "preserve";
  const shouldDeleteAttempt = (deferredToRefresh: boolean): boolean => {
    if (!attempt) return false;
    // R22-P1-01: active `"echo_observed"` belongs exclusively to the in-flight PUT lease until it finishes!
    if (mode === "inbound" && attemptState === "echo_observed") return false;
    // R19-P1-01 & R20-P1-01: once causally proven in the past, clear `committed_unverified` even if the field
    // itself still requests a same-timestamp refresh!
    if (attemptState === "committed_unverified" && effectiveCausalWriteConfirmed) return true;
    if (deferredToRefresh) {
      if (canRetainEchoVerify) return false;
      return ownedByCurrentLease;
    }
    if (ownedByCurrentLease) return true;
    if (attemptState === "echo_verify") return attemptMatchedValue || canConfirmRefresh;
    if (attemptState === "committed_unverified") return attemptMatchedValue;
    // R9-P1-04 & R19-02: never delete a foreign `"uncertain"` attempt unless its own echo value was actually observed!
    return attemptMatchedValue;
  };
  const isUncertainUnconfirmed = (deferredToRefresh: boolean): boolean =>
    Boolean(
      mode === "outbound" &&
      !deferredToRefresh &&
      attempt &&
      !ownedByCurrentLease &&
      (
        attemptState === "uncertain" ||
        (attemptState === "committed_unverified" && !effectiveCausalWriteConfirmed)
      ) &&
      !attemptMatchedValue,
    );

  if (existingConflict) {
    if (remoteVal === localVal) {
      // R9-P1-01: same-timestamp stale GET matching localVal MUST NOT clear an existing conflict!
      if (!canUpdateConflict) {
        return {
          nextBase: baseVal,
          adoptRemote: false,
          requeuedByEcho: false,
          deferredFrozen: false,
          clearDeferred: false,
          needsRefresh: true,
          refreshDisposition: "request",
          deleteAttempt: shouldDeleteAttempt(true),
          retainEchoVerify: canRetainEchoVerify,
          uncertainUnconfirmed: false,
        };
      }
      dirty.delete(field);
      delete conflicts[field];
      return {
        nextBase: remoteVal,
        adoptRemote: false,
        requeuedByEcho: false,
        deferredFrozen: false,
        clearDeferred: true,
        needsRefresh: false,
        refreshDisposition: resolvedRefreshDisposition,
        deleteAttempt: shouldDeleteAttempt(false),
        retainEchoVerify: false,
        uncertainUnconfirmed: isUncertainUnconfirmed(false),
      };
    }
    if (existingConflict.remote !== remoteVal || existingConflict.local !== localVal) {
      if (canUpdateConflict) {
        conflicts[field] = {
          ...existingConflict,
          local: localVal,
          remote: remoteVal,
          detectedAt: allocateConflictDetectedAt(existingConflict.detectedAt, conflictHighWater, now),
        };
        return {
          nextBase: baseVal,
          adoptRemote: false,
          requeuedByEcho: false,
          deferredFrozen: false,
          clearDeferred: false,
          needsRefresh: false,
          refreshDisposition: resolvedRefreshDisposition,
          deleteAttempt: shouldDeleteAttempt(false),
          retainEchoVerify: false,
          uncertainUnconfirmed: isUncertainUnconfirmed(false),
        };
      }
      return {
        nextBase: baseVal,
        adoptRemote: false,
        requeuedByEcho: false,
        deferredFrozen: false,
        clearDeferred: false,
        needsRefresh: true,
        refreshDisposition: "request",
        deleteAttempt: shouldDeleteAttempt(true),
        retainEchoVerify: canRetainEchoVerify,
        uncertainUnconfirmed: false,
      };
    }
    return {
      nextBase: baseVal,
      adoptRemote: false,
      requeuedByEcho: false,
      deferredFrozen: false,
      clearDeferred: false,
      needsRefresh: false,
      refreshDisposition: resolvedRefreshDisposition,
      deleteAttempt: shouldDeleteAttempt(false),
      retainEchoVerify: false,
      uncertainUnconfirmed: isUncertainUnconfirmed(false),
    };
  }

  if (dirty.has(field)) {
    if (remoteVal === localVal) {
      // R10-P1-01, R11-P1-01, R12-P1-02: same-timestamp delayed PUT response after newer remote/local decision MUST NOT clear dirty!
      if (!canConfirmDirty) {
        return {
          nextBase: baseVal,
          adoptRemote: false,
          requeuedByEcho: false,
          deferredFrozen: false,
          clearDeferred: false,
          needsRefresh: true,
          refreshDisposition: "request",
          deleteAttempt: shouldDeleteAttempt(true),
          retainEchoVerify: canRetainEchoVerify,
          uncertainUnconfirmed: false,
        };
      }
      dirty.delete(field);
      return {
        nextBase: remoteVal,
        adoptRemote: false,
        requeuedByEcho: false,
        deferredFrozen: false,
        clearDeferred: true,
        needsRefresh: false,
        refreshDisposition: resolvedRefreshDisposition,
        deleteAttempt: shouldDeleteAttempt(false),
        retainEchoVerify: false,
        uncertainUnconfirmed: isUncertainUnconfirmed(false),
      };
    }
    if (remoteVal === baseVal) {
      if (mode === "outbound" && wasPushed && hasPushedVal && pushedVal === localVal && canConfirmDirty) {
        conflicts[field] = {
          base: baseVal,
          local: localVal,
          remote: remoteVal,
          detectedAt: allocateConflictDetectedAt(undefined, conflictHighWater, now),
        };
        dirty.delete(field);
        return {
          nextBase: baseVal,
          adoptRemote: false,
          requeuedByEcho: false,
          deferredFrozen: false,
          clearDeferred: true,
          needsRefresh: false,
          refreshDisposition: resolvedRefreshDisposition,
          deleteAttempt: shouldDeleteAttempt(false),
          retainEchoVerify: false,
          uncertainUnconfirmed: isUncertainUnconfirmed(false),
        };
      }
      return {
        nextBase: baseVal,
        adoptRemote: false,
        requeuedByEcho: false,
        deferredFrozen: false,
        clearDeferred: false,
        needsRefresh: false,
        refreshDisposition: resolvedRefreshDisposition,
        deleteAttempt: shouldDeleteAttempt(false),
        retainEchoVerify: false,
        uncertainUnconfirmed: isUncertainUnconfirmed(false),
      };
    }
    if (matchesAttempt) {
      if (mode === "outbound" && !canConfirmDirty) {
        return {
          nextBase: baseVal,
          adoptRemote: false,
          requeuedByEcho: false,
          deferredFrozen: false,
          clearDeferred: false,
          needsRefresh: true,
          refreshDisposition: "request",
          deleteAttempt: shouldDeleteAttempt(true),
          retainEchoVerify: canRetainEchoVerify,
          uncertainUnconfirmed: false,
        };
      }
      if (mode === "inbound" && attemptState === "sending") {
        // R22-P1-01/02/03: record pending echo evidence ONLY — keep `base` and `dirty` 100% pure until PUT settles!
        return {
          nextBase: baseVal,
          adoptRemote: false,
          requeuedByEcho: false,
          recordEchoObserved: true,
          deferredFrozen: false,
          clearDeferred: false,
          needsRefresh: false,
          refreshDisposition: "preserve",
          deleteAttempt: false,
          retainEchoVerify: false,
          uncertainUnconfirmed: false,
        };
      }
      return {
        nextBase: remoteVal,
        adoptRemote: false,
        requeuedByEcho: false,
        deferredFrozen: false,
        clearDeferred: false,
        needsRefresh: false,
        refreshDisposition: resolvedRefreshDisposition,
        deleteAttempt: Boolean(attempt),
        retainEchoVerify: false,
        uncertainUnconfirmed: false,
      };
    }
    if (canRecordNewConflict !== false) {
      conflicts[field] = {
        base: baseVal,
        local: localVal,
        remote: remoteVal,
        detectedAt: allocateConflictDetectedAt(undefined, conflictHighWater, now),
      };
      dirty.delete(field);
      return {
        nextBase: baseVal,
        adoptRemote: false,
        requeuedByEcho: false,
        deferredFrozen: false,
        clearDeferred: true,
        needsRefresh: false,
        refreshDisposition: resolvedRefreshDisposition,
        deleteAttempt: shouldDeleteAttempt(false),
        retainEchoVerify: false,
        uncertainUnconfirmed: isUncertainUnconfirmed(false),
      };
    }
    return {
      nextBase: baseVal,
      adoptRemote: false,
      requeuedByEcho: false,
      deferredFrozen: false,
      clearDeferred: false,
      needsRefresh: true,
      refreshDisposition: "request",
      deleteAttempt: shouldDeleteAttempt(true),
      retainEchoVerify: canRetainEchoVerify,
      uncertainUnconfirmed: false,
    };
  }

  if (remoteVal === baseVal) {
    return {
      nextBase: baseVal,
      adoptRemote: false,
      requeuedByEcho: false,
      deferredFrozen: false,
      // R18-P2-01: never clear a parked `deferredAssigneeCheck` while still in a frozen stage (`pending_verification` / `closed`);
      // keep it parked until unfreeze so a lagging same-timestamp GET cannot erase a real remote reassignment!
      clearDeferred: !deferIfFrozen && canConfirmRefresh,
      needsRefresh: false,
      refreshDisposition: resolvedRefreshDisposition,
      deleteAttempt: shouldDeleteAttempt(false),
      retainEchoVerify: false,
      uncertainUnconfirmed: isUncertainUnconfirmed(false),
    };
  }

  if (matchesAttempt && remoteVal !== localVal) {
    if (mode === "outbound" && !canConfirmDirty) {
      return {
        nextBase: baseVal,
        adoptRemote: false,
        requeuedByEcho: false,
        deferredFrozen: false,
        clearDeferred: false,
        needsRefresh: true,
        refreshDisposition: "request",
        deleteAttempt: shouldDeleteAttempt(true),
        retainEchoVerify: canRetainEchoVerify,
        uncertainUnconfirmed: false,
      };
    }
    if (mode === "inbound" && attemptState === "sending") {
      // R22-P1-01/02/03: never pollute `dirty` or `base` speculatively while PUT lease is active!
      // Record `"echo_observed"` as pending evidence until the owning PUT returns HTTP 2xx / 422 / 429 / timeout.
      return {
        nextBase: baseVal,
        adoptRemote: false,
        requeuedByEcho: false,
        recordEchoObserved: true,
        deferredFrozen: false,
        clearDeferred: false,
        needsRefresh: false,
        refreshDisposition: "preserve",
        deleteAttempt: false,
        retainEchoVerify: false,
        uncertainUnconfirmed: false,
      };
    }
    dirty.add(field);
    return {
      nextBase: remoteVal,
      adoptRemote: false,
      requeuedByEcho: true,
      deferredFrozen: false,
      clearDeferred: true,
      needsRefresh: false,
      refreshDisposition: resolvedRefreshDisposition,
      deleteAttempt: Boolean(attempt),
      retainEchoVerify: false,
      uncertainUnconfirmed: false,
    };
  }

  if (deferIfFrozen) {
    return {
      nextBase: baseVal,
      adoptRemote: false,
      requeuedByEcho: false,
      deferredFrozen: true,
      clearDeferred: false,
      needsRefresh: false,
      refreshDisposition: resolvedRefreshDisposition,
      deleteAttempt: shouldDeleteAttempt(false),
      retainEchoVerify: false,
      uncertainUnconfirmed: isUncertainUnconfirmed(false),
    };
  }

  if (canAdoptCleanRemote) {
    return {
      nextBase: remoteVal,
      adoptRemote: remoteVal !== localVal,
      requeuedByEcho: false,
      deferredFrozen: false,
      clearDeferred: true,
      needsRefresh: false,
      refreshDisposition: resolvedRefreshDisposition,
      deleteAttempt: shouldDeleteAttempt(false),
      retainEchoVerify: false,
      uncertainUnconfirmed: isUncertainUnconfirmed(false),
    };
  }

  return {
    nextBase: baseVal,
    adoptRemote: false,
    requeuedByEcho: false,
    deferredFrozen: false,
    clearDeferred: false,
    needsRefresh: true,
    refreshDisposition: "request",
    deleteAttempt: shouldDeleteAttempt(true),
    retainEchoVerify: canRetainEchoVerify,
    uncertainUnconfirmed: false,
  };
}

/**
 * R12-P2-01 & R13-P2-03: only release a per-field manual pause automatically when a qualified remote snapshot
 * actually resolved/transitioned THAT field (converged dirty, adopted real remote change, created or changed
 * a conflict in THIS turn, or completed deferred adoption) — never on duplicate or unrelated snapshots!
 */
function shouldReleasePausedField(params: {
  readonly canConfirm: boolean;
  readonly wasDirty: boolean;
  readonly isDirty: boolean;
  readonly conflictTransitioned: boolean;
  readonly adoptedRemote: boolean;
  readonly wasDeferred?: boolean;
  readonly isDeferred?: boolean;
}): boolean {
  if (!params.canConfirm) return false;
  return (
    (params.wasDirty && !params.isDirty) ||
    params.conflictTransitioned ||
    params.adoptedRemote ||
    Boolean(params.wasDeferred && !params.isDeferred)
  );
}

function didConflictTransition(
  prev: FeedbackGitLabSyncConflict | undefined,
  next: FeedbackGitLabSyncConflict | undefined,
): boolean {
  // R13-P2-03 & R14-P2-03: release pause when a conflict is newly created, updated, OR genuinely resolved/converged;
  // preserve pause when an existing conflict is completely unchanged by an unrelated event!
  if (!prev && !next) return false;
  if (!prev || !next) return true;
  return prev.detectedAt !== next.detectedAt || prev.remote !== next.remote;
}

/**
 * Single authoritative state-transition function for `feedback_gitlab_issues`.
 * Enforces:
 * - `pending` ALWAYS has a non-null `nextAttemptAt`.
 * - `synced` ALWAYS has empty `dirtyFields`, empty `conflicts`, no active unfrozen deferred work,
 *   no uncertain attempts, no pending authoritative refreshes, null `lastError`, null `nextAttemptAt`.
 * - `conflict` ALWAYS has empty `dirtyFields`, non-empty `conflicts`, no active unfrozen deferred work,
 *   no uncertain attempts, no pending authoritative refreshes, null `nextAttemptAt`.
 * - Permanent failure (`failed` + `nextAttemptAt = null`) is NEVER turned into unscheduled `pending`.
 * - Newer local edits (`!revisionUnchanged`) are NEVER frozen by an old request's failure.
 */
export function deriveIssueSyncLifecycle(input: {
  readonly mode: "inbound" | "completion" | "resolve";
  readonly now: string;
  readonly currentStatus: "synced" | "pending" | "failed" | "conflict";
  readonly currentNextAttemptAt: string | null;
  readonly currentLastError: string | null;
  readonly currentAttempts: number;
  readonly currentSyncedRevision: number;
  readonly localRevision: number;
  readonly remainingDirty: readonly FeedbackGitLabSyncField[];
  readonly hasConflicts: boolean;
  readonly nextAttempts: FeedbackGitLabFieldAttempts | undefined;
  readonly nextPendingRefreshFields?: readonly FeedbackGitLabSyncField[];
  readonly nextPausedReasons?: FeedbackGitLabPausedReasonMap;
  readonly nextFieldObservedUpdatedAt?: FeedbackGitLabObservedUpdatedAtMap;
  readonly nextRowExternalUpdatedAt?: string | null;
  readonly nextDeferredAssigneeCheck: boolean;
  readonly nextRemoteStateRevision?: number;
  readonly nextExternalAssigneesRevision?: number;
  readonly nextMaxConflictDetectedAtMs?: number;
  readonly nextMissingTimestampRetries?: number;
  readonly nextRateLimitedUntil?: string | null;
  /** True when `nextAttempts` contains at least one `"uncertain"` attempt requiring bounded verification. */
  readonly hasUncertainAttempts: boolean;
  /** True when `deferredAssigneeCheck` is parked because issue is currently frozen (`pending_verification`/`closed`). */
  readonly deferredParkedFrozen?: boolean;
  /** R15-P2-03: true ONLY when this inbound event genuinely requested new pendingRefresh verification. */
  readonly inboundAddedPendingRefresh?: boolean;
  readonly completion?: {
    readonly revisionUnchanged: boolean;
    readonly snapshotIsStale: boolean;
    readonly laggingRemoteBackoff?: boolean;
    readonly missingTimestampUnqualified?: boolean;
    readonly error: string | null;
    readonly permanentError: boolean;
    /** True ONLY for issue-wide hard stops (unbound repo / changed GitLab instance) blocking ALL fields (R13-P1-03). */
    readonly issueWidePermanentError?: boolean;
    /** True when GitLab explicitly rate-limited this request (HTTP 429); takes precedence over local revision changes (R21-P2-01). */
    readonly rateLimited?: boolean;
    readonly retryAfterMs?: number;
    readonly uncertainBackoff?: boolean;
    readonly hasImmediateReadyWork?: boolean;
    /** Preserved earliest per-field backoff timestamp when an unrelated field ran before backoff elapsed (R20-P1-04). */
    readonly preservedBackoffAt?: string | null;
    /** When true, keep `attempts` unchanged because this run did not consume a backoff check. */
    readonly preserveBackoffAttempts?: boolean;
    readonly manualAttentionError?: string | null;
  };
}): {
  readonly syncStatus: "synced" | "pending" | "failed" | "conflict";
  readonly nextAttemptAt: string | null;
  readonly lastError: string | null;
  readonly attempts: number;
  readonly syncedRevision: number;
  readonly inFlightJson: FeedbackGitLabInFlightSnapshot;
} {
  const {
    mode,
    now,
    currentStatus,
    currentNextAttemptAt,
    currentLastError,
    currentAttempts,
    currentSyncedRevision,
    localRevision,
    remainingDirty,
    hasConflicts,
    nextAttempts,
    nextPendingRefreshFields,
    nextPausedReasons,
    nextFieldObservedUpdatedAt,
    nextRowExternalUpdatedAt,
    nextDeferredAssigneeCheck,
    nextRemoteStateRevision,
    nextExternalAssigneesRevision,
    nextMaxConflictDetectedAtMs,
    nextMissingTimestampRetries,
    nextRateLimitedUntil,
    hasUncertainAttempts,
    deferredParkedFrozen,
    inboundAddedPendingRefresh,
    completion,
  } = input;
  const nowMs = parseMs(now) ?? Date.now();
  const pendingRefresh = normalizePendingRefreshFields(nextPendingRefreshFields);
  const pausedReasons = normalizePausedReasons({ pausedReasons: nextPausedReasons });
  const paused = pausedFieldList(pausedReasons);
  const pausedSet = new Set(paused);
  // R22-P2-01: compute durable server rate-limit deadline independently of business retry scheduling.
  const incomingRateLimitAt =
    mode === "completion" && completion?.rateLimited && !completion.snapshotIsStale
      ? (
          typeof completion.retryAfterMs === "number" &&
          Number.isFinite(completion.retryAfterMs) &&
          completion.retryAfterMs > 0
            ? new Date(nowMs + Math.min(MAX_RATE_LIMIT_DELAY_MS, Math.max(1_000, completion.retryAfterMs))).toISOString()
            : backoffIso(currentAttempts + 1)
        )
      : null;
  const effectiveRateLimitedUntil = activeRateLimitedUntil(
    maxTimestampIso(nextRateLimitedUntil, incomingRateLimitAt),
    nowMs,
  );
  const nextInFlight = buildInFlightSnapshot({
    attempts: nextAttempts,
    pendingRefreshFields: pendingRefresh,
    pausedReasons,
    fieldObservedUpdatedAt: nextFieldObservedUpdatedAt,
    rowExternalUpdatedAt: nextRowExternalUpdatedAt,
    deferredAssigneeCheck: nextDeferredAssigneeCheck,
    remoteStateRevision: nextRemoteStateRevision,
    externalAssigneesRevision: nextExternalAssigneesRevision,
    maxConflictDetectedAtMs: nextMaxConflictDetectedAtMs,
    missingTimestampRetries: nextMissingTimestampRetries,
    rateLimitedUntil: effectiveRateLimitedUntil,
    nowMs,
  });
  const dirtySet = new Set(remainingDirty);
  const pendingRefreshSet = new Set(pendingRefresh);
  const hasAutoPendingWork = (["title", "description", "state", "assignee"] as const).some((field) => {
    const attempt = nextAttempts?.[field];
    const attemptState = attempt
      ? (
          attempt.state === "sending"
            ? (hasUncertainAttempts ? "uncertain" : "sending")
            : attempt.state
        )
      : null;
    const state = classifyFieldScheduleState({
      field,
      dirtySet,
      pendingRefreshSet,
      pausedSet,
      attemptState,
      deferredAssigneeCheck: nextDeferredAssigneeCheck,
      deferredParkedFrozen: Boolean(deferredParkedFrozen),
    });
    return state === "immediate" || state === "backoff";
  });
  const hasPausedWork = paused.length > 0;
  // R13-P2-05: derive paused error directly from per-field `pausedReasons` so an unrelated transient
  // error (e.g. HTTP 503 on description) NEVER overwrites or leaks after recovery!
  const pausedError = formatPausedReasonsMessage(pausedReasons);

  if (!hasAutoPendingWork) {
    // R11-P1-04 & R12-P2-02: per-field manual pause (exhausted uncertain checks OR permanent PUT/mapping errors)
    // ALWAYS stops automatic retries regardless of conflicts on other fields!
    if (hasPausedWork) {
      const incrementAttempts =
        mode === "completion" &&
        Boolean(completion?.manualAttentionError || (completion?.error && !completion.snapshotIsStale));
      return {
        syncStatus: "failed",
        nextAttemptAt: null,
        lastError: pausedError,
        attempts: incrementAttempts ? currentAttempts + 1 : currentAttempts,
        syncedRevision: currentSyncedRevision,
        inFlightJson: nextInFlight,
      };
    }
    if (!hasConflicts) {
      return {
        syncStatus: "synced",
        nextAttemptAt: null,
        lastError: null,
        attempts: 0,
        syncedRevision: localRevision,
        inFlightJson: nextInFlight,
      };
    }
    return {
      syncStatus: "conflict",
      nextAttemptAt: null,
      lastError: null,
      attempts: 0,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  if (mode === "inbound") {
    if (currentStatus === "failed") {
      const plannedNext = inboundAddedPendingRefresh ? (currentNextAttemptAt ?? now) : currentNextAttemptAt;
      return {
        syncStatus: "failed",
        // R15-P2-03 & R22-P2-01: ONLY wake a permanently failed issue when THIS inbound event genuinely registered
        // new ambiguity (`inboundAddedPendingRefresh`), and always respect any active rate-limit deadline!
        nextAttemptAt: plannedNext ? applyRateLimitFloor(plannedNext, effectiveRateLimitedUntil) : null,
        lastError: currentLastError ?? (hasPausedWork ? pausedError : null),
        attempts: currentAttempts,
        syncedRevision: currentSyncedRevision,
        inFlightJson: nextInFlight,
      };
    }
    return {
      syncStatus: "pending",
      nextAttemptAt: applyRateLimitFloor(currentNextAttemptAt ?? now, effectiveRateLimitedUntil),
      lastError: currentLastError ?? (hasPausedWork ? pausedError : null),
      attempts: currentAttempts,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  if (mode === "resolve") {
    return {
      syncStatus: "pending",
      nextAttemptAt: applyRateLimitFloor(now, effectiveRateLimitedUntil),
      lastError: hasPausedWork ? pausedError : null,
      attempts: 0,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  // R13-P1-03: ONLY issue-wide hard stops (unbound repo / changed instance) may veto scheduling of other fields!
  if (completion?.issueWidePermanentError && completion.error && !completion.snapshotIsStale) {
    return {
      syncStatus: "failed",
      nextAttemptAt: null,
      lastError: completion.error,
      attempts: currentAttempts + 1,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  if (completion?.uncertainBackoff && !completion.hasImmediateReadyWork && hasUncertainAttempts) {
    const nextAttemptsCount = completion.preserveBackoffAttempts ? currentAttempts : currentAttempts + 1;
    const preservedMs = parseMs(completion.preservedBackoffAt);
    const nextAt =
      completion.preservedBackoffAt && preservedMs !== null && preservedMs > nowMs
        ? completion.preservedBackoffAt
        : backoffIso(Math.max(1, nextAttemptsCount));
    return {
      syncStatus: "pending",
      nextAttemptAt: applyRateLimitFloor(nextAt, effectiveRateLimitedUntil),
      lastError: completion.error ?? (hasPausedWork ? pausedError : null),
      attempts: nextAttemptsCount,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  // R21-P2-01 & R22-P2-01: explicit HTTP 429 rate-limit backoff MUST take precedence over concurrent local revision
  // changes AND persist `rateLimitedUntil` so later edits/retries stay inside the rate-limit window!
  if (completion?.rateLimited && !completion.snapshotIsStale) {
    const nextAttemptsCount = currentAttempts + 1;
    const retryAt = effectiveRateLimitedUntil ?? backoffIso(nextAttemptsCount);
    return {
      syncStatus: "failed",
      nextAttemptAt: retryAt,
      lastError: completion.error ?? (hasPausedWork ? pausedError : null),
      attempts: nextAttemptsCount,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  if (!completion?.revisionUnchanged) {
    return {
      syncStatus: "pending",
      nextAttemptAt: applyRateLimitFloor(now, effectiveRateLimitedUntil),
      lastError: hasPausedWork ? pausedError : null,
      attempts: 0,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  if (completion.error && !completion.snapshotIsStale) {
    // R13-P1-03: for field-level permanent errors, the failed field is already in `pausedReasons`;
    // because `hasAutoPendingWork === true`, independent fields MUST keep an active `nextAttemptAt`!
    if (completion.permanentError) {
      return {
        syncStatus: "pending",
        nextAttemptAt: applyRateLimitFloor(now, effectiveRateLimitedUntil),
        lastError: hasPausedWork ? pausedError : completion.error,
        attempts: currentAttempts + 1,
        syncedRevision: currentSyncedRevision,
        inFlightJson: nextInFlight,
      };
    }
    const nextAttemptsCount = currentAttempts + 1;
    return {
      syncStatus: "failed",
      nextAttemptAt: applyRateLimitFloor(backoffIso(nextAttemptsCount), effectiveRateLimitedUntil),
      lastError: completion.error,
      attempts: nextAttemptsCount,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  if (completion.snapshotIsStale && completion.laggingRemoteBackoff) {
    const nextAttemptsCount = currentAttempts + 1;
    // R15-P1-03 & R16-P2-03: track consecutive missing-timestamp retries independently from generic
    // HTTP 503 / lagging-timestamp attempts; halt into visible manual-attention `failed` at budget exhaustion.
    if (completion.missingTimestampUnqualified && (nextMissingTimestampRetries ?? 0) >= MAX_UNKNOWN_TIMESTAMP_RETRIES) {
      return {
        syncStatus: "failed",
        nextAttemptAt: null,
        lastError: MISSING_TIMESTAMP_MANUAL_ERROR,
        attempts: nextAttemptsCount,
        syncedRevision: currentSyncedRevision,
        inFlightJson: buildInFlightSnapshot({
          attempts: nextAttempts,
          pendingRefreshFields: pendingRefresh,
          pausedReasons,
          fieldObservedUpdatedAt: nextFieldObservedUpdatedAt,
          rowExternalUpdatedAt: nextRowExternalUpdatedAt,
          deferredAssigneeCheck: nextDeferredAssigneeCheck,
          remoteStateRevision: nextRemoteStateRevision,
          externalAssigneesRevision: nextExternalAssigneesRevision,
          maxConflictDetectedAtMs: nextMaxConflictDetectedAtMs,
          missingTimestampRetries: 0,
          rateLimitedUntil: effectiveRateLimitedUntil,
          nowMs,
        }),
      };
    }
    return {
      syncStatus: "pending",
      nextAttemptAt: applyRateLimitFloor(backoffIso(nextAttemptsCount), effectiveRateLimitedUntil),
      lastError: currentLastError ?? (hasPausedWork ? pausedError : null),
      attempts: nextAttemptsCount,
      syncedRevision: currentSyncedRevision,
      inFlightJson: nextInFlight,
    };
  }

  return {
    syncStatus: "pending",
    nextAttemptAt: applyRateLimitFloor(now, effectiveRateLimitedUntil),
    lastError: completion.snapshotIsStale ? (currentLastError ?? (hasPausedWork ? pausedError : null)) : (hasPausedWork ? pausedError : null),
    attempts: completion.snapshotIsStale ? currentAttempts : 0,
    syncedRevision: currentSyncedRevision,
    inFlightJson: nextInFlight,
  };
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
  const nextDirty = normalizeDirtyFields([...syncRow.dirtyFields, ...changedFields]);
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

// R4-P1-03 & R11-P1-04: when an issue leaves a frozen stage (`pending_verification` / `closed`) and a remote
// reassignment occurred while frozen, schedule deferred reconciliation WITHOUT marking `assignee`
// in `dirtyFields` and WITHOUT unpausing a manually paused `assignee` field.
export async function reconcileGitLabAssigneeOnUnfreezeInTx(
  tx: FeedbackWriteClient,
  feedbackId: string,
): Promise<boolean> {
  const [syncRow] = await tx
    .select({
      feedbackId: feedbackGitLabIssues.feedbackId,
      localRevision: feedbackGitLabIssues.localRevision,
      dirtyFields: feedbackGitLabIssues.dirtyFields,
      conflictJson: feedbackGitLabIssues.conflictJson,
      inFlightJson: feedbackGitLabIssues.inFlightJson,
    })
    .from(feedbackGitLabIssues)
    .where(eq(feedbackGitLabIssues.feedbackId, feedbackId))
    .limit(1)
    .for("update");
  if (!syncRow || syncRow.feedbackId !== feedbackId || !Array.isArray(syncRow.dirtyFields)) return false;
  if (!syncRow.inFlightJson?.deferredAssigneeCheck) return false;
  if (syncRow.dirtyFields.includes("assignee") || syncRow.conflictJson?.assignee) return false;
  const pausedReasons = normalizePausedReasons(syncRow.inFlightJson);
  if (pausedReasons.assignee) return false;

  const now = feedbackNowIso();
  const rateLimitedUntil = activeRateLimitedUntil(syncRow.inFlightJson?.rateLimitedUntil);
  const hasRemainingPaused = pausedFieldList(pausedReasons).length > 0;
  await tx.update(feedbackGitLabIssues).set({
    localRevision: syncRow.localRevision + 1,
    syncStatus: "pending",
    lastError: hasRemainingPaused ? formatPausedReasonsMessage(pausedReasons) : null,
    attempts: 0,
    nextAttemptAt: applyRateLimitFloor(now, rateLimitedUntil),
    updatedAt: now,
  }).where(eq(feedbackGitLabIssues.feedbackId, feedbackId));
  return true;
}

export async function isGitLabSyncedFeedbackInTx(tx: FeedbackWriteClient, feedbackId: string): Promise<boolean> {
  const [row] = await tx
    .select({ feedbackId: feedbackGitLabIssues.feedbackId })
    .from(feedbackGitLabIssues)
    .where(eq(feedbackGitLabIssues.feedbackId, feedbackId))
    .limit(1);
  return Boolean(row && row.feedbackId === feedbackId);
}

async function resolveFeedbackIdByKeyOrId(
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

export function createGitLabSyncCommands(
  ports: Pick<
    FeedbackServerApplicationPorts,
    "database" | "realtime" | "userDirectory" | "projectDirectory" | "discussion" | "onGitLabOutboundQueued" | "getGitLabRepoBinding"
  >,
): GitLabSyncCommandPort {
  // R3-P1-08, R3-P1-09, R4-P2-01, R5-P1-03: always execute binding check inside caller's transaction `tx` (ZERO extra pool connections!),
  // distinguishing "ok", "unbound" (pause sync), and "rebound" (stale binding generation -> release & retry).
  async function inspectRepoBindingInTx(
    tx: FeedbackWriteClient,
    teamId: string,
    instanceKey: string,
    gitlabProjectId: string,
    expectedProjectId?: string | null,
    expectedBindingCreatedAt?: string | null,
  ): Promise<"ok" | "unbound" | "rebound"> {
    if (!ports.getGitLabRepoBinding) return "ok";
    const binding = await ports.getGitLabRepoBinding(teamId, instanceKey, gitlabProjectId, tx);
    if (!binding) return "unbound";
    if (expectedProjectId && binding.projectId !== expectedProjectId) return "rebound";
    if (expectedBindingCreatedAt && binding.createdAt !== expectedBindingCreatedAt) {
      const a = parseMs(binding.createdAt);
      const b = parseMs(expectedBindingCreatedAt);
      if (a === null || b === null || a !== b) return "rebound";
    }
    return "ok";
  }

  async function checkRepoBindingInTx(
    tx: FeedbackWriteClient,
    teamId: string,
    instanceKey: string,
    gitlabProjectId: string,
    expectedProjectId?: string | null,
    expectedBindingCreatedAt?: string | null,
  ): Promise<boolean> {
    return (await inspectRepoBindingInTx(tx, teamId, instanceKey, gitlabProjectId, expectedProjectId, expectedBindingCreatedAt)) === "ok";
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
    async hasSyncedGitLabIssue(teamId, instanceKey, gitlabProjectId, issueIid) {
      const [row] = await ports.database
        .select({ feedbackId: feedbackGitLabIssues.feedbackId })
        .from(feedbackGitLabIssues)
        .where(and(
          eq(feedbackGitLabIssues.teamId, teamId),
          eq(feedbackGitLabIssues.instanceKey, instanceKey),
          eq(feedbackGitLabIssues.gitlabProjectId, gitlabProjectId),
          eq(feedbackGitLabIssues.issueIid, issueIid),
        ))
        .limit(1);
      return Boolean(row);
    },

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
          normalizePendingRefreshFields(row.inFlightJson?.pendingRefreshFields).length > 0 ||
          normalizeDirtyFields(row.dirtyFields).length > 0;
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
        const bindingValid = await checkRepoBindingInTx(
          tx,
          input.teamId,
          input.instanceKey,
          input.gitlabProjectId,
          input.expectedProjectId,
          input.expectedBindingCreatedAt,
        );
        if (!bindingValid) {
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
            externalId: `gitlab:${input.instanceKey}:${input.gitlabProjectId}:${input.issueIid}`,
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
            normalizePendingRefreshFields(inFlight.pendingRefreshFields),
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
            normalizeDirtyFields(existingSync.dirtyFields).length > 0;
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
        const snapshotStrictlyNewer = existingMs === null
          ? incomingMs !== null
          : (incomingMs !== null && incomingMs > existingMs);

        const existingObservedForReset = normalizeFieldObservedUpdatedAt(inFlight.fieldObservedUpdatedAt, existingSync.externalUpdatedAt);
        const inboundActiveFields = collectActiveSyncFields({
          dirtyFields: normalizeDirtyFields(existingSync.dirtyFields),
          pendingRefreshFields: normalizePendingRefreshFields(inFlight.pendingRefreshFields),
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
          const existingPending = normalizePendingRefreshFields(inFlight.pendingRefreshFields);
          const mergedPending = normalizePendingRefreshFields([...existingPending, ...ambiguousFields]);
          const nextRemoteRev = currentRemoteRev + 1;
          const isFrozenForPending = target.stage === "pending_verification" || target.stage === "closed";
          const pendingLifecycle = deriveIssueSyncLifecycle({
            mode: "inbound",
            now: lockedNow,
            currentStatus: existingSync.syncStatus,
            currentNextAttemptAt: existingSync.nextAttemptAt,
            currentLastError: existingSync.lastError,
            currentAttempts: existingSync.attempts,
            currentSyncedRevision: existingSync.syncedRevision,
            localRevision: existingSync.localRevision,
            remainingDirty: normalizeDirtyFields(existingSync.dirtyFields),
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
            deferredParkedFrozen: isFrozenForPending,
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
          const persisted = await persistInboundPendingRefresh(["title", "description", "state", "assignee"]);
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

        const dirty = new Set<FeedbackGitLabSyncField>(normalizeDirtyFields(existingSync.dirtyFields));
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
          const normalizedLocalDesc = normalizeDescriptionForGitLab(target.description);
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
            feedbackPatch.description = mergeRemoteDescriptionPreservingOrfAttachments(target.description, remoteDescription);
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
              // R17-P2-01: decide reopen adoption using ONLY already-confirmed local facts (`teamAdopted` or
              // existing `target.assigneeUserId`), identical to Worker completion! If Step 4 below genuinely
              // adopts a qualified remote assignee, Step 4 atomically upgrades `triage -> open` + `teamAdopted = true`.
              if (target.teamAdopted || Boolean(target.assigneeUserId)) {
                nextStage = "open";
                if (!target.teamAdopted) feedbackPatch.teamAdopted = true;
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
        const existingPendingSet = new Set(normalizePendingRefreshFields(inFlight.pendingRefreshFields));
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
          const isFrozenStageAfterState = nextStage === "pending_verification" || nextStage === "closed";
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
            deferIfFrozen: isFrozenStageAfterState,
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
          if (assigneeResult.deferredFrozen) {
            deferredAssigneeCheck = true;
          } else if (assigneeResult.clearDeferred) {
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
          if (
            !assigneeResult.deferredFrozen &&
            (nextBaseAssigneeUserId === remoteAssignee || effectivePrimaryGitLabAssigneeId !== existingSync.primaryGitlabAssigneeId) &&
            !conflicts.assignee
          ) {
            if (nextBaseAssigneeUserId === remoteAssignee) {
              nextPrimaryGitLabAssigneeId = effectivePrimaryGitLabAssigneeId;
            }
          }
          if (assigneeResult.adoptRemote) {
            feedbackPatch.assigneeUserId = remoteAssignee;
            assigneeChanged = true;
            if (nextStage === "triage" && remoteAssignee) {
              nextStage = "open";
              feedbackPatch.stage = "open";
              feedbackPatch.teamAdopted = true;
              stageChanged = true;
            } else if (nextStage === "in_progress") {
              nextStage = "open";
              feedbackPatch.stage = "open";
              stageChanged = true;
            }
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
        const isFrozenStage = nextStage === "pending_verification" || nextStage === "closed";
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
        const filteredPendingRefresh = normalizePendingRefreshFields(inFlight.pendingRefreshFields).filter((f) => {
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
          ? normalizePendingRefreshFields([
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
          JSON.stringify(normalizePendingRefreshFields(inFlight.pendingRefreshFields)) !== JSON.stringify(nextPendingRefreshFields);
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
          deferredParkedFrozen: isFrozenStage,
          ...(addedAnyPostInboundRefresh ? { inboundAddedPendingRefresh: true } : {}),
        });

        const metadataChanged =
          existingSync.externalState !== nextExternalState ||
          existingSync.syncStatus !== lifecycle.syncStatus ||
          existingSync.externalMilestoneTitle !== nextMilestoneTitle ||
          existingSync.externalAuthorName !== nextAuthorName ||
          assigneesSetChanged ||
          JSON.stringify(existingSync.conflictJson ?? {}) !== JSON.stringify(conflicts) ||
          JSON.stringify(normalizePendingRefreshFields(inFlight.pendingRefreshFields)) !== JSON.stringify(nextPendingRefreshFields) ||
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
              and(
                inArray(feedbackGitLabIssues.syncStatus, ["pending", "failed"]),
                or(
                  sql`EXISTS (
                    SELECT 1 FROM unnest(${feedbackGitLabIssues.dirtyFields}) AS f
                    WHERE f NOT IN (
                      SELECT jsonb_object_keys(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedReasons', '{}'::jsonb))
                      UNION
                      SELECT jsonb_array_elements_text(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedFields', '[]'::jsonb))
                    )
                  )`,
                  sql`coalesce((${feedbackGitLabIssues.inFlightJson}->>'deferredAssigneeCheck')::boolean, false) = true
                    AND ${feedback.stage} NOT IN ('pending_verification', 'closed')
                    AND 'assignee' NOT IN (
                      SELECT jsonb_object_keys(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedReasons', '{}'::jsonb))
                      UNION
                      SELECT jsonb_array_elements_text(coalesce(${feedbackGitLabIssues.inFlightJson}->'pausedFields', '[]'::jsonb))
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
          const dirtyFields = normalizeDirtyFields(row.sync.dirtyFields);
          const localDescription = normalizeDescriptionForGitLab(row.description);
          const localState: "opened" | "closed" = row.stage === "closed" ? "closed" : "opened";

          // R23-P1-03: when a new Worker actually takes over an expired lease, convert any prior worker's
          // unfinished `"sending"` / `"echo_observed"` attempts to `"uncertain"` atomically with the new leaseToken!
          let updatedInFlightJson: FeedbackGitLabInFlightSnapshot | undefined;
          if (row.sync.inFlightJson?.attempts) {
            const clonedAttempts = cloneFieldAttempts(row.sync.inFlightJson.attempts);
            let converted = false;
            for (const field of ["title", "description", "state", "assignee"] as const) {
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
            localState,
            localAssigneeUserId: row.assigneeUserId ?? null,
            baseTitle: row.sync.baseTitle,
            baseDescription: row.sync.baseDescription,
            baseState: row.sync.baseState,
            baseAssigneeUserId: row.sync.baseAssigneeUserId ?? null,
            previousInFlightValues: extractAttemptValues(row.sync.inFlightJson?.attempts),
            pendingRefreshFields: normalizePendingRefreshFields(row.sync.inFlightJson?.pendingRefreshFields),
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
        const currentDirty = new Set(normalizeDirtyFields(current.dirtyFields));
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
        const currentPendingList = normalizePendingRefreshFields(current.inFlightJson?.pendingRefreshFields);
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
          dirtyFields: normalizeDirtyFields(current.dirtyFields),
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
          ? new Set(normalizePendingRefreshFields(input.claimedPendingRefreshFields))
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
          for (const field of ["title", "description", "state", "assignee"] as const) {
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

        const dirty = new Set<FeedbackGitLabSyncField>(normalizeDirtyFields(current.dirtyFields));
        const conflicts: FeedbackGitLabConflictMap = { ...(current.conflictJson ?? {}) };
        const pendingRefresh = new Set<FeedbackGitLabSyncField>(
          normalizePendingRefreshFields(current.inFlightJson?.pendingRefreshFields),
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
        let finalStage: FeedbackStage | null = lockedFeedback?.stage ?? null;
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

        for (const field of ["title", "description", "state", "assignee"] as const) {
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
          const normalizedLocalDesc = normalizeDescriptionForGitLab(lockedFeedback.description);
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
                if (adopt && !lockedFeedback.teamAdopted) feedbackPatch.teamAdopted = true;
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
              const isFrozenAfterState = nextStage === "pending_verification" || nextStage === "closed";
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
                deferIfFrozen: isFrozenAfterState,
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
              if (assigneeRes.deferredFrozen) {
                nextDeferredCheck = true;
              } else if (assigneeRes.clearDeferred) {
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
              if (!assigneeRes.deferredFrozen && !conflicts.assignee && nextBaseAssigneeUserId === effectiveRemoteAssignee) {
                nextPrimaryGitLabAssigneeId = effectiveRemotePrimaryGitLabId;
              }
              if (assigneeRes.adoptRemote) {
                feedbackPatch.assigneeUserId = effectiveRemoteAssignee;
                assigneeChanged = true;
                if (nextStage === "triage" && effectiveRemoteAssignee) {
                  nextStage = "open";
                  feedbackPatch.stage = "open";
                  feedbackPatch.teamAdopted = true;
                  stageChanged = true;
                } else if (nextStage === "in_progress") {
                  nextStage = "open";
                  feedbackPatch.stage = "open";
                  stageChanged = true;
                }
              }
            }
          }

          finalStage = nextStage;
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
            for (const field of outcome.attemptedFields) {
              // R23-P2-01: if `echo_observed + rejected` queued authoritative GET for this field, defer pausing
              // until GET verifies whether remote already matches the user's current intent (e.g. D -> B + 422)!
              if (rejectedEchoRefreshFields.has(field)) continue;
              if (!dirty.has(field)) continue;
              const localStillMatchesAttempted = !lockedFeedback || (
                field === "title"
                  ? (!outcome.attemptedValues || outcome.attemptedValues.title === normalizeGitLabIssueTitle(lockedFeedback.title))
                  : field === "description"
                    ? (!outcome.attemptedValues || outcome.attemptedValues.description === normalizeDescriptionForGitLab(lockedFeedback.description))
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
          JSON.stringify(normalizePendingRefreshFields(current.inFlightJson?.pendingRefreshFields)) !== JSON.stringify(remainingPendingRefresh);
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

        // R19-P2-01: derive frozen parking directly from final business stage rather than a mutable branch flag!
        const deferredParkedFrozen = finalStage === "pending_verification" || finalStage === "closed";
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
            deferredParkedFrozen,
          }),
          description: classifyFieldScheduleState({
            field: "description",
            dirtySet: dirty,
            pendingRefreshSet: pendingRefresh,
            pausedSet: remainingPausedSet,
            attemptState: nextAttempts.description ? effectiveAttemptState(nextAttempts.description, null) : null,
            deferredAssigneeCheck: nextDeferredCheck,
            deferredParkedFrozen,
          }),
          state: classifyFieldScheduleState({
            field: "state",
            dirtySet: dirty,
            pendingRefreshSet: pendingRefresh,
            pausedSet: remainingPausedSet,
            attemptState: nextAttempts.state ? effectiveAttemptState(nextAttempts.state, null) : null,
            deferredAssigneeCheck: nextDeferredCheck,
            deferredParkedFrozen,
          }),
          assignee: classifyFieldScheduleState({
            field: "assignee",
            dirtySet: dirty,
            pendingRefreshSet: pendingRefresh,
            pausedSet: remainingPausedSet,
            attemptState: nextAttempts.assignee ? effectiveAttemptState(nextAttempts.assignee, null) : null,
            deferredAssigneeCheck: nextDeferredCheck,
            deferredParkedFrozen,
          }),
        };
        const hasUncertainAttempts = (["title", "description", "state", "assignee"] as const).some(
          (f) => finalFieldStates[f] === "backoff",
        );
        const hasImmediateReadyWork = (["title", "description", "state", "assignee"] as const).some(
          (f) => finalFieldStates[f] === "immediate",
        );
        const hasAutoDirty = remainingDirty.some((f) => !remainingPausedSet.has(f));
        const earliestBackoffAt = (() => {
          let bestIso: string | null = null;
          let bestMs: number | null = null;
          for (const f of ["title", "description", "state", "assignee"] as const) {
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
          dirtyFields: normalizeDirtyFields(current.dirtyFields),
          pendingRefreshFields: normalizePendingRefreshFields(current.inFlightJson?.pendingRefreshFields),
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
          deferredParkedFrozen,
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
          feedbackId: target.feedbackId,
          scope: { storageScopeId: target.teamId },
        });
      }
    },

    async retryGitLabIssueSync(teamId: string, idOrKey: string) {
      const now = feedbackNowIso();
      let shouldWake = false;

      const result = await ports.database.transaction(async (tx) => {
        const feedbackId = await resolveFeedbackIdByKeyOrId(tx, teamId, idOrKey);
        if (!feedbackId) return { status: "notFound" as const };
        const [targetFeedback] = await tx
          .select({ id: feedback.id, stage: feedback.stage })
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
        const nextDirty = normalizeDirtyFields(syncRow.dirtyFields).filter((field) => !conflictKeys.has(field));
        const isFrozen = Boolean(
          targetFeedback && (targetFeedback.stage === "pending_verification" || targetFeedback.stage === "closed"),
        );
        const existingPendingRefresh = normalizePendingRefreshFields(syncRow.inFlightJson?.pendingRefreshFields);
        const existingPaused = pausedFieldList(normalizePausedReasons(syncRow.inFlightJson));
        const hasActiveDeferred = Boolean(syncRow.inFlightJson?.deferredAssigneeCheck) && !isFrozen;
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
            deferredParkedFrozen: isFrozen,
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
        const nextPendingRefresh = normalizePendingRefreshFields([...existingPendingRefresh, ...existingPaused]);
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
          const dirtySet = new Set(normalizeDirtyFields(sync.dirtyFields));
          const pendingRefreshSet = new Set(normalizePendingRefreshFields(sync.inFlightJson?.pendingRefreshFields));
          const isFrozen = lockedFeedback.stage === "pending_verification" || lockedFeedback.stage === "closed";
          const hasAutoWork = (["title", "description", "state", "assignee"] as const).some((field) => {
            const attempt = sync.inFlightJson?.attempts?.[field];
            const state = classifyFieldScheduleState({
              field,
              dirtySet,
              pendingRefreshSet,
              pausedSet,
              attemptState: attempt ? effectiveAttemptState(attempt, null) : null,
              deferredAssigneeCheck: Boolean(sync.inFlightJson?.deferredAssigneeCheck),
              deferredParkedFrozen: isFrozen,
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
        const pendingRefresh = normalizePendingRefreshFields(syncRow.inFlightJson?.pendingRefreshFields);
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
        if (input.resolution === "use_gitlab" && input.field === "assignee" && (target.stage === "pending_verification" || target.stage === "closed")) {
          return { status: "frozen" as const };
        }

        // R4-P1-06, R18-P1-02 & R19-P2-02: check legacy missing `remotePrimaryGitLabAssigneeId` at the shared
        // entry for BOTH `use_gitlab` AND `keep_orf` so neither resolution can write non-null `baseAssigneeUserId`
        // paired with null `primaryGitlabAssigneeId`; trigger authoritative refresh and return `staleConflict`!
        let validatedRemoteAssigneeName: string | null = null;
        if (input.field === "assignee") {
          const remoteAssignee = typeof conflict.remote === "string" ? conflict.remote : null;
          if (remoteAssignee && conflict.remotePrimaryGitLabAssigneeId === undefined) {
            const nextPendingForMissingId = normalizePendingRefreshFields([...pendingRefresh, "assignee"]);
            const nextRemoteRevForMissingId = (syncRow.inFlightJson?.remoteStateRevision ?? 0) + 1;
            const isFrozenMissing = target.stage === "pending_verification" || target.stage === "closed";
            const missingIdLifecycle = deriveIssueSyncLifecycle({
              mode: "inbound",
              now,
              currentStatus: syncRow.syncStatus,
              currentNextAttemptAt: syncRow.nextAttemptAt,
              currentLastError: syncRow.lastError,
              currentAttempts: syncRow.attempts,
              currentSyncedRevision: syncRow.syncedRevision,
              localRevision: syncRow.localRevision,
              remainingDirty: normalizeDirtyFields(syncRow.dirtyFields),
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
              deferredParkedFrozen: isFrozenMissing,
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
        const dirty = new Set<FeedbackGitLabSyncField>(normalizeDirtyFields(syncRow.dirtyFields));

        let nextBaseTitle = syncRow.baseTitle;
        let nextBaseDescription = syncRow.baseDescription;
        let nextBaseState = syncRow.baseState;
        let nextBaseAssigneeUserId = syncRow.baseAssigneeUserId;
        let nextPrimaryGitlabAssigneeId = syncRow.primaryGitlabAssigneeId;
        let effectiveStageAfterResolve: FeedbackStage = target.stage;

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
            const mergedDesc = mergeRemoteDescriptionPreservingOrfAttachments(target.description, conflict.remote);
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
              if (adopt && !target.teamAdopted) feedbackPatch.teamAdopted = true;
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
              if (target.stage === "triage" && remoteAssignee) {
                nextStage = "open";
                feedbackPatch.stage = "open";
                feedbackPatch.teamAdopted = true;
                stageChanged = true;
              } else if (target.stage === "in_progress") {
                nextStage = "open";
                feedbackPatch.stage = "open";
                stageChanged = true;
              }
            }
          }

          effectiveStageAfterResolve = nextStage;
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
        const isFrozenAfterResolve = effectiveStageAfterResolve === "pending_verification" || effectiveStageAfterResolve === "closed";
        const hasUncertainAttempts = hasUncertainFieldAttempts(
          syncRow.inFlightJson?.attempts,
          syncRow.leaseToken,
        );
        if (
          (nextDeferredAfterResolve && !isFrozenAfterResolve && !nextPausedReasons.assignee) ||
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
          deferredParkedFrozen: isFrozenAfterResolve,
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
          actorUserId: input.actorUserId,
          feedbackId: result.feedbackId,
          scope: { storageScopeId: input.teamId },
        });
        if (queueOutbound) ports.onGitLabOutboundQueued?.(input.teamId);
      } else if (queuedRefreshFeedbackId) {
        await ports.realtime.publishFeedbackChanged({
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
          dirtyFields: normalizeDirtyFields(sync.dirtyFields),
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
