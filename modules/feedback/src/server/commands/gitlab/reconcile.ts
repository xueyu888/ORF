import { gitLabSyncFields, normalizeSyncFields } from "../../gitlabSyncFields";
import type {
  FeedbackGitLabConflictMap,
  FeedbackGitLabFieldAttempt,
  FeedbackGitLabFieldAttempts,
  FeedbackGitLabInFlightSnapshot,
  FeedbackGitLabSyncConflict,
  FeedbackGitLabSyncField,
} from "../../../contracts";
import {
  activeRateLimitedUntil,
  allocateConflictDetectedAt,
  applyRateLimitFloor,
  backoffIso,
  buildInFlightSnapshot,
  classifyFieldScheduleState,
  formatPausedReasonsMessage,
  MAX_RATE_LIMIT_DELAY_MS,
  MAX_UNKNOWN_TIMESTAMP_RETRIES,
  maxTimestampIso,
  MISSING_TIMESTAMP_MANUAL_ERROR,
  normalizePausedReasons,
  parseMs,
  pausedFieldList,
  type FeedbackGitLabObservedUpdatedAtMap,
  type FeedbackGitLabPausedReasonMap,
} from "./helpers";

type FieldRefreshDisposition = "preserve" | "request" | "confirmed";

export type FieldReconcileResult<T> = {
  nextBase: T;
  adoptRemote: boolean;
  requeuedByEcho: boolean;
  /** True when inbound matched an actively `"sending"` attempt with `remoteVal !== localVal`; caller transitions attempt to `"echo_observed"` instead of deleting it (R21-P1-01). */
  recordEchoObserved?: boolean;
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
export function reconcileSingleField<T extends string | null>(params: {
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
      clearDeferred: canConfirmRefresh,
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
      clearDeferred: true,
      needsRefresh: false,
      refreshDisposition: resolvedRefreshDisposition,
      deleteAttempt: Boolean(attempt),
      retainEchoVerify: false,
      uncertainUnconfirmed: false,
    };
  }

  if (canAdoptCleanRemote) {
    return {
      nextBase: remoteVal,
      adoptRemote: remoteVal !== localVal,
      requeuedByEcho: false,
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
export function shouldReleasePausedField(params: {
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

export function didConflictTransition(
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
 * - `synced` ALWAYS has empty `dirtyFields`, empty `conflicts`, no active deferred work,
 *   no uncertain attempts, no pending authoritative refreshes, null `lastError`, null `nextAttemptAt`.
 * - `conflict` ALWAYS has empty `dirtyFields`, non-empty `conflicts`, no active deferred work,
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
    inboundAddedPendingRefresh,
    completion,
  } = input;
  const nowMs = parseMs(now) ?? Date.now();
  const pendingRefresh = normalizeSyncFields(nextPendingRefreshFields);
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
  const hasAutoPendingWork = gitLabSyncFields.some((field) => {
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

