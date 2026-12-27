import { gitLabSyncFields, normalizeSyncFields } from "../../gitlabSyncFields";
import { createHash } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import type {
  BoundGitLabRepoTarget,
  FeedbackGitLabAttemptedValues,
  FeedbackGitLabFieldAttempt,
  FeedbackGitLabFieldAttempts,
  FeedbackGitLabInFlightSnapshot,
  FeedbackGitLabSyncField,
} from "../../../contracts";
import { feedbackGitLabIssues } from "../../../infrastructure/database/schema";
import type { FieldReconcileResult } from "./reconcile";

export function backoffIso(attempts: number) {
  const seconds = Math.min(300, 5 * Math.pow(2, Math.max(0, attempts - 1)));
  return new Date(Date.now() + seconds * 1000).toISOString();
}

export function parseMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function maxTimestampIso(existing: string | null | undefined, incoming: string | null | undefined): string | null {
  const existingMs = parseMs(existing);
  const incomingMs = parseMs(incoming);
  if (existingMs === null) return incoming ?? null;
  if (incomingMs === null) return existing ?? null;
  return incomingMs > existingMs ? incoming! : existing!;
}

export function isLeaseActive(leaseExpiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  const exp = parseMs(leaseExpiresAt);
  return exp !== null && exp > nowMs;
}

export function sameNumberSet(left: readonly number[] | null | undefined, right: readonly number[] | null | undefined): boolean {
  const a = Array.from(new Set(left ?? []));
  const b = Array.from(new Set(right ?? []));
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

export function makeStableGitLabNoteId(teamId: string, feedbackId: string, actorUserId: string, clientRequestId: string): string {
  const digest = createHash("sha256")
    .update(`${teamId}\0${feedbackId}\0${actorUserId}\0${clientRequestId}`)
    .digest("hex")
    .slice(0, 32);
  return `gln_${digest}`;
}

export const MAX_UNCERTAIN_RECONCILE_CHECKS = 3;
export const MAX_UNKNOWN_TIMESTAMP_RETRIES = 5;
export const MAX_RATE_LIMIT_DELAY_MS = 24 * 60 * 60 * 1000;

export function activeRateLimitedUntil(value: string | null | undefined, nowMs = Date.now()): string | undefined {
  const ms = parseMs(value);
  return value && ms !== null && ms > nowMs ? new Date(ms).toISOString() : undefined;
}

export function applyRateLimitFloor(plannedIso: string, rateLimitedUntil: string | null | undefined): string {
  const plannedMs = parseMs(plannedIso);
  const rlMs = parseMs(rateLimitedUntil);
  if (rlMs !== null && (plannedMs === null || rlMs > plannedMs)) {
    return new Date(rlMs).toISOString();
  }
  return plannedIso;
}
export const MISSING_TIMESTAMP_MANUAL_ERROR =
  "GitLab 返回的远端问题持续缺少更新时间，无法安全核对最新状态，已暂停自动重试；请检查后点击「重试同步」";
export const DEFAULT_MANUAL_ATTENTION_ERROR =
  "先前超时的 GitLab 写回结果持续未确认，已暂停自动重试；请核对远端内容后点击「重试同步」";
export const UNVERIFIED_PUT_MANUAL_ERROR =
  "已提交的 GitLab 写回因缺少更新时间持续未核实，已暂停该字段自动同步；请核对远端内容后点击「重试同步」";

export function allocateConflictDetectedAt(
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
export function effectiveAttemptState(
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

export function hasUncertainFieldAttempts(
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
export function recordHistoricalAttemptEvidence<T>(params: {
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
export function applyQualifiedInboundAttemptTransition<T>(params: {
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

export type FieldScheduleState = "paused" | "backoff" | "immediate" | "done";

/**
 * R20-P1-04: single authoritative per-field schedule classification shared across lifecycle,
 * completion, and backoff preservation. A field has at most ONE effective schedule state:
 * `paused > backoff > immediate > done`, so same-field `pendingRefresh` / `dirty` / `deferred`
 * can NEVER bypass that field's pause or bounded uncertain backoff!
 */
export function classifyFieldScheduleState(params: {
  readonly field: FeedbackGitLabSyncField;
  readonly dirtySet: ReadonlySet<FeedbackGitLabSyncField>;
  readonly pendingRefreshSet: ReadonlySet<FeedbackGitLabSyncField>;
  readonly pausedSet: ReadonlySet<FeedbackGitLabSyncField>;
  readonly attemptState: "sending" | "echo_observed" | "uncertain" | "committed_unverified" | "echo_verify" | null;
  readonly deferredAssigneeCheck: boolean;
}): FieldScheduleState {
  if (params.pausedSet.has(params.field)) return "paused";
  if (params.attemptState === "uncertain" || params.attemptState === "committed_unverified") {
    return "backoff";
  }
  const hasActiveDeferred = params.field === "assignee" && params.deferredAssigneeCheck;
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

export function cloneFieldAttempts(attempts: FeedbackGitLabFieldAttempts | undefined): FeedbackGitLabFieldAttempts {
  if (!attempts) return {};
  const out: FeedbackGitLabFieldAttempts = {};
  if (attempts.title) out.title = { ...attempts.title };
  if (attempts.description) out.description = { ...attempts.description };
  if (attempts.state) out.state = { ...attempts.state };
  if (attempts.assignee) out.assignee = { ...attempts.assignee };
  return out;
}

export function extractAttemptValues(attempts: FeedbackGitLabFieldAttempts | undefined): FeedbackGitLabAttemptedValues | undefined {
  if (!attempts) return undefined;
  const values: FeedbackGitLabAttemptedValues = {};
  if (attempts.title) values.title = attempts.title.value;
  if (attempts.description) values.description = attempts.description.value;
  if (attempts.state) values.state = attempts.state.value;
  if (attempts.assignee) values.assigneeUserId = attempts.assignee.value;
  return Object.keys(values).length > 0 ? values : undefined;
}

export type FeedbackGitLabPausedReasonMap = Partial<Record<FeedbackGitLabSyncField, string>>;
export type FeedbackGitLabObservedUpdatedAtMap = Partial<Record<FeedbackGitLabSyncField, string>>;

export function normalizePausedReasons(inFlight: FeedbackGitLabInFlightSnapshot | null | undefined): FeedbackGitLabPausedReasonMap {
  const out: FeedbackGitLabPausedReasonMap = {};
  if (inFlight?.pausedReasons) {
    for (const field of gitLabSyncFields) {
      const reason = inFlight.pausedReasons[field];
      if (typeof reason === "string" && reason.trim()) {
        out[field] = reason.trim();
      }
    }
  }
  for (const field of normalizeSyncFields(inFlight?.pausedFields)) {
    if (!out[field]) {
      out[field] = DEFAULT_MANUAL_ATTENTION_ERROR;
    }
  }
  return out;
}

export function pausedFieldList(pausedReasons: FeedbackGitLabPausedReasonMap | undefined): FeedbackGitLabSyncField[] {
  if (!pausedReasons) return [];
  return gitLabSyncFields.filter((f) => Boolean(pausedReasons[f]));
}

export function formatPausedReasonsMessage(pausedReasons: FeedbackGitLabPausedReasonMap | undefined): string {
  const uniqueReasons = Array.from(new Set(
    pausedFieldList(pausedReasons)
      .map((field) => pausedReasons?.[field]?.trim())
      .filter((msg): msg is string => Boolean(msg)),
  ));
  return uniqueReasons.length > 0 ? uniqueReasons.join("；") : DEFAULT_MANUAL_ATTENTION_ERROR;
}

export function normalizeFieldObservedUpdatedAt(
  map: FeedbackGitLabObservedUpdatedAtMap | null | undefined,
  rowExternalUpdatedAt?: string | null,
): FeedbackGitLabObservedUpdatedAtMap {
  const out: FeedbackGitLabObservedUpdatedAtMap = {};
  if (!map) return out;
  const rowMs = parseMs(rowExternalUpdatedAt);
  for (const field of gitLabSyncFields) {
    const ts = map[field];
    const tsMs = parseMs(ts);
    if (ts && tsMs !== null && (rowMs === null || tsMs > rowMs)) {
      out[field] = ts;
    }
  }
  return out;
}

export type FieldTimestampRelation = "older" | "equal" | "newer" | "unknown";

export function effectiveFieldBaselineMs(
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
export function evaluateFieldTimestampRelation(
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
export function isTimestampUnqualifiedAgainstBaseline(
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

export function maxEffectiveBaselineMs(
  rowExternalUpdatedAt: string | null | undefined,
  fieldObserved: FeedbackGitLabObservedUpdatedAtMap | undefined,
): number | null {
  let maxMs = parseMs(rowExternalUpdatedAt);
  if (fieldObserved) {
    for (const field of gitLabSyncFields) {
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
export function assigneeSnapshotDiffersFromDb(params: {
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
export function isCollaboratorSetUnverifiedSameTs(params: {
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

export function collectActiveSyncFields(params: {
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
    for (const field of gitLabSyncFields) {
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
export function shouldResetMissingTimestampRetries(params: {
  readonly rowExternalUpdatedAt: string | null | undefined;
  readonly fieldObservedUpdatedAt: FeedbackGitLabObservedUpdatedAtMap | undefined;
  readonly incomingMs: number | null;
  readonly activeFields?: readonly FeedbackGitLabSyncField[];
}): boolean {
  if (params.incomingMs === null) return false;
  const fieldsToCheck = params.activeFields?.length
    ? params.activeFields
    : gitLabSyncFields;
  return fieldsToCheck.every(
    (field) =>
      !isTimestampUnqualifiedAgainstBaseline(
        params.rowExternalUpdatedAt,
        params.fieldObservedUpdatedAt?.[field],
        params.incomingMs,
      ),
  );
}

export function buildBoundRepositoriesCondition(boundRepositories: readonly BoundGitLabRepoTarget[]) {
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

export function buildInFlightSnapshot(input: {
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
  const pendingRefresh = normalizeSyncFields(input.pendingRefreshFields);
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

