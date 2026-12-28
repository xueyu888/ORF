import { collectEffectiveOrfReferences } from "@orf/rich-text";
import type { FeedbackStage } from "./index";
import type { FeedbackGitLabNoteRecord, FeedbackGitLabSyncConflict, FeedbackGitLabSyncField } from "./readModel";

export const UNBOUND_REPO_SYNC_ERROR = "该仓库已解除绑定，同步已暂停";

// Date.parse alone drops PostgreSQL's last three fractional digits.
export function sameGitLabBindingGeneration(a: string, b: string) {
  if (a === b) return true;
  const submillis = (value: string) => (value.match(/\.(\d+)/)?.[1] ?? "").slice(3).replace(/0+$/, "");
  return Date.parse(a) === Date.parse(b) && submillis(a) === submillis(b);
}

export type BoundGitLabRepoTarget = {
  readonly teamId: string;
  readonly gitlabProjectId: string;
};

export type FeedbackGitLabConflictMap = Partial<Record<FeedbackGitLabSyncField, FeedbackGitLabSyncConflict>>;

export type FeedbackGitLabAttemptedValues = {
  title?: string;
  description?: string;
  state?: "opened" | "closed";
  assigneeUserId?: string | null;
};

export type FeedbackGitLabAdvancedBase = FeedbackGitLabAttemptedValues & {
  /** Paired GitLab primary assignee ID advanced atomically alongside `assigneeUserId` (R20-P2-01). */
  primaryGitlabAssigneeId?: number | null;
};

export type FeedbackGitLabFieldAttempt<T = string | null> = {
  value: T;
  /** Worker leaseToken that passed the pre-PUT gate and actually sent this field to GitLab. */
  leaseToken: string;
  /**
   * - "sending": PUT is currently on the wire under `leaseToken` (definite HTTP response not received yet).
   * - "echo_observed": While `leaseToken` was actively `"sending"`, an inbound snapshot matched `value` with
   *   `remoteVal !== localVal`; kept as pending evidence WITHOUT speculatively mutating `base` or `dirty` until
   *   `leaseToken`'s HTTP outcome settles (R21-P1-01, R22-P1-01/02/03).
   * - "uncertain": PUT timed out / 408 / 5xx / lease expired without definite response, so GitLab may still apply
   *   `value` in the future; bounded backoff checks verify before pausing (never cleared by an unrelated PUT).
   * - "committed_unverified": PUT definitely returned HTTP 2xx, yet snapshot parsing, `updated_at`, or local
   *   post-processing failed; retains bounded backoff verification against lagging GETs, while either a strictly
   *   newer snapshot (`T3 > committedAt`) OR a subsequent independent successful PUT causally concludes it.
   * - "echo_verify": PUT HTTP 200 definitely returned `value` with a valid timestamp while DB had a newer
   *   remote/local revision or binding change; single authoritative GET confirms or discards (R11-P1-01).
   */
  state: "sending" | "echo_observed" | "uncertain" | "committed_unverified" | "echo_verify";
  /** Number of authoritative GETs that observed remote !== value while uncertain/committed_unverified (R9-P1-04). */
  reconcileChecks?: number;
  /** Valid GitLab `updated_at` returned by HTTP 2xx when `state === "committed_unverified"` (R20-P1-01, R21-P1-05). */
  committedAt?: string | null;
  /** Latest remote `updated_at` where a valid non-missing snapshot proved this field's remote value differed from `value` (R24-P1-01/02). */
  observedDifferentAt?: string;
  /** Earliest timestamp for the next bounded reconcile check on this field (R20-P1-04, R21-P1-03). */
  nextCheckAt?: string;
};

export type FeedbackGitLabFieldAttempts = {
  title?: FeedbackGitLabFieldAttempt<string>;
  description?: FeedbackGitLabFieldAttempt<string>;
  state?: FeedbackGitLabFieldAttempt<"opened" | "closed">;
  assignee?: FeedbackGitLabFieldAttempt<string | null>;
};

/**
 * Tracks per-field outbound PUT attempts with explicit request ownership (`leaseToken`) and certainty
 * (`sending` | `uncertain` | `echo_verify`), durable pending authoritative refresh fields, per-field manual
 * pause reasons (`pausedReasons`), per-field GET observed baseline timestamps (`fieldObservedUpdatedAt`),
 * legacy deferred assignee flag, monotonic remote state / assignee revisions, and strictly monotonic
 * conflict version high-water mark.
 */
export type FeedbackGitLabInFlightSnapshot = {
  attempts?: FeedbackGitLabFieldAttempts;
  /** Fields whose remote snapshot had same-timestamp ambiguity and await durable authoritative verification (R9-P1-03). */
  pendingRefreshFields?: FeedbackGitLabSyncField[];
  /**
   * Per-field manual pause with its exact error/attention reason (R11-P1-04, R12-P2-02, R13-P2-05).
   * Unrelated transient errors (e.g. HTTP 503 on another field) never overwrite a paused field's stored reason.
   */
  pausedReasons?: Partial<Record<FeedbackGitLabSyncField, string>>;
  /** Legacy read fallback; newly persisted snapshots store `pausedReasons` and derive field lists from its keys. */
  pausedFields?: FeedbackGitLabSyncField[];
  /**
   * Per-field remote updated_at observed by a verified pre-PUT GET when newer than row `externalUpdatedAt` (R13-P1-02).
   * Prevents older historical Webhooks (`T2 < T3`) from falsely confirming or clearing a PUT built on GET `@T3`,
   * without filtering legitimate `@T2` Webhooks for other fields. Auto-pruned once row `externalUpdatedAt >= T3`.
   */
  fieldObservedUpdatedAt?: Partial<Record<FeedbackGitLabSyncField, string>>;
  deferredAssigneeCheck?: boolean;
  /** Monotonically incremented whenever any remote fact (base, conflict, metadata, or externalUpdatedAt) changes in DB (R9-P1-02). */
  remoteStateRevision?: number;
  /** Monotonically incremented whenever externalAssigneeIds changes in DB. */
  externalAssigneesRevision?: number;
  /** Highest conflict detectedAt ms ever allocated on this issue, ensuring strict monotonicity (R9-P2-02). */
  maxConflictDetectedAtMs?: number;
  /** Consecutive missing-timestamp responses against an existing baseline (R16-P2-03), isolated from generic retry attempts. */
  missingTimestampRetries?: number;
  /** Server-imposed HTTP 429 rate-limit deadline; constrains all outbound scheduling including later edits & manual retries (R22-P2-01). */
  rateLimitedUntil?: string;
};

export type GitLabAssigneeCandidate = {
  gitlabUserId: number;
  orfUserId: string;
};

export type InboundGitLabIssueInput = {
  teamId: string;
  projectId: string | null;
  expectedProjectId?: string | null;
  expectedBindingCreatedAt?: string | null;
  instanceKey: string;
  gitlabProjectId: string;
  gitlabProjectPath: string;
  issueIid: number;
  gitlabIssueId: number;
  webUrl: string;
  title: string;
  description: string;
  /** False when a non-authoritative webhook omitted `description` (distinct from explicit `""` or `null`, R23-P1-04). */
  descriptionProvided?: boolean;
  state: "opened" | "closed";
  externalAuthorId: number | null;
  externalAuthorName: string;
  externalAuthorKnown: boolean;
  authorUserId: string | null;
  actorUserId: string | null;
  closedByUserId: string | null;
  closedAt: string | null;
  botUserId: string;
  externalAssigneeIds: number[];
  /** False when a non-authoritative webhook omitted or had incomplete assignee details (R23-P1-04). */
  assigneesProvided?: boolean;
  primaryGitlabAssigneeId: number | null;
  primaryAssigneeUserId: string | null;
  /** Ordered ORF member candidates matching GitLab assignees for in-tx active fallback (R6-P2-03). */
  assigneeCandidates?: readonly GitLabAssigneeCandidate[];
  labels: string[];
  milestoneTitle: string;
  milestoneTitleProvided: boolean;
  externalUpdatedAt: string | null;
  authoritative?: boolean;
  /** Observed DB remoteStateRevision before starting an authoritative GET; rejects stale same-timestamp overwrites (R9-P1-02). */
  expectedRemoteStateRevision?: number;
  /** Durable HTTP 429 rate-limit deadline applied atomically on initial fallback creation (R24-P2-04). */
  initialRateLimitedUntil?: string | null;
  suppressNotifications?: boolean;
};

export type InboundGitLabIssueOutcome = {
  action: "created" | "updated" | "unchanged" | "conflict" | "needsRefresh" | "abortedUnbound";
  feedbackId: string;
  issueNumber: number;
  issueKey: string;
  stage: FeedbackStage;
  metadataChanged: boolean;
  remoteStateRevision?: number;
  /** Active server HTTP 429 rate-limit deadline if currently in effect (R23-P2-02). */
  rateLimitedUntil?: string | null;
};

export type InboundGitLabNoteInput = {
  teamId: string;
  expectedProjectId?: string | null;
  expectedBindingCreatedAt?: string | null;
  instanceKey: string;
  gitlabProjectId: string;
  issueIid: number;
  gitlabNoteId: number;
  matchedLocalNoteId: string | null;
  authorUserId: string | null;
  gitlabAuthorId: number | null;
  authorName: string;
  body: string;
  externalCreatedAt: string | null;
  externalUpdatedAt: string | null;
  allowEditMatchedBody?: boolean;
  authoritative?: boolean;
  suppressNotifications?: boolean;
};

export type ClaimedOutboundGitLabIssue = {
  feedbackId: string;
  teamId: string;
  issueKey: string;
  instanceKey: string;
  gitlabProjectId: string;
  gitlabProjectPath: string;
  issueIid: number;
  leaseToken: string;
  claimedRevision: number;
  dirtyFields: FeedbackGitLabSyncField[];
  localTitle: string;
  localDescription: string;
  /** Raw ORF description before attachment normalization so outbound sync can upload `orf-attachment:*` files to GitLab. */
  rawLocalDescription?: string;
  localState: "opened" | "closed";
  localAssigneeUserId: string | null;
  baseTitle: string;
  baseDescription: string;
  baseState: "opened" | "closed";
  baseAssigneeUserId: string | null;
  previousInFlightValues?: FeedbackGitLabAttemptedValues;
  pendingRefreshFields?: FeedbackGitLabSyncField[];
  pausedFields?: FeedbackGitLabSyncField[];
  deferredAssigneeCheck?: boolean;
  externalAssigneeIds: number[];
  primaryGitlabAssigneeId: number | null;
  claimedRemoteStateRevision: number;
  externalAssigneesRevision: number;
  externalUpdatedAt: string | null;
  attempts: number;
};

export type OutboundGitLabRemoteSnapshot = {
  gitlabProjectPath?: string;
  webUrl?: string;
  title: string;
  description: string;
  state: "opened" | "closed";
  externalAssigneeIds: number[];
  primaryGitlabAssigneeId: number | null;
  primaryAssigneeUserId: string | null;
  assigneeCandidates?: readonly GitLabAssigneeCandidate[];
  externalLabels?: string[];
  externalMilestoneTitle?: string;
  externalUpdatedAt: string | null;
  closedAt?: string | null;
  closedByUserId?: string | null;
  actorDisplayName?: string;
};

/**
 * Explicit outbound PUT execution outcome (R20-P1-01/02/03), cleanly separated from retry/pause policy:
 * - "not_attempted": GET-only reconciliation or pre-PUT failure.
 * - "rejected": GitLab explicitly rejected the PUT (4xx other than 408) without committing it -> clear attempt immediately.
 * - "uncertain": Network/timeout/408/5xx without definite response -> keep late-echo protection (`uncertain`).
 * - "committed_unverified": GitLab definitely returned HTTP 2xx, yet response parse or local post-processing failed.
 * - "committed_snapshot": GitLab definitely returned HTTP 2xx with a schema-valid `remoteSnapshot`.
 */
export type OutboundGitLabPutOutcome =
  | "not_attempted"
  | "rejected"
  | "uncertain"
  | "committed_unverified"
  | "committed_snapshot";

export type OutboundGitLabIssueCompletion = {
  leaseToken: string;
  claimedRevision: number;
  expectedProjectId?: string | null;
  expectedBindingCreatedAt?: string | null;
  /** DB remoteStateRevision valid when `remoteSnapshot` was observed (guards stale same-timestamp GETs: R9-P1-01/02). */
  observedRemoteStateRevision?: number;
  /** DB externalAssigneesRevision valid when `remoteSnapshot` was observed (guards stale assignee reads on both GET and other-field PUTs). */
  observedExternalAssigneesRevision?: number;
  /** Fields actually passed through pre-PUT gate and sent in the PUT request. */
  attemptedFields?: FeedbackGitLabSyncField[];
  /** Exact values pushed in PUT (so completion distinguishes stale PUT returns even after a Webhook consumed `inFlightJson.attempts`). */
  attemptedValues?: FeedbackGitLabAttemptedValues;
  /** Single authoritative remote issue snapshot (GET response if not_attempted, PUT response if committed_snapshot). Absent on HTTP/parse error. */
  remoteSnapshot?: OutboundGitLabRemoteSnapshot;
  /** Bot/actor metadata used when adopting clean remote updates (including deferred assignee) atomically in tx. */
  remoteActor?: {
    botUserId: string;
    actorDisplayName?: string;
  };
  /** Applied ONLY when `assignee` remains dirty AND still equals `assigneeMappingFailedUserId` (R14-P2-01/02). */
  assigneeMappingError?: string | null;
  assigneeMappingFailedUserId?: string | null;
  error?: string | null;
  permanentError?: boolean;
  /** True ONLY for issue-wide hard stops (unbound repo / changed instance / permanent GET 4xx) that block ALL fields (R13-P1-03, R14-P1-04). */
  issueWidePermanentError?: boolean;
  /** Single explicit PUT execution outcome (defaults to `"not_attempted"`). */
  putOutcome?: OutboundGitLabPutOutcome;
  /** Valid `updated_at` returned by a committed PUT HTTP 2xx even when snapshot validation or local post-processing failed (R19-P1-03, R20-P1-01, R21-P1-05). */
  putCommittedUpdatedAt?: string | null;
  /** True when GitLab explicitly rate-limited this request (HTTP 429); enforces backoff even if local edits occurred mid-flight (R21-P2-01). */
  rateLimited?: boolean;
  /** Optional server-provided retry delay in ms (from HTTP `Retry-After`) for rate-limited requests (R21-P2-01). */
  retryAfterMs?: number;
};

export type ClaimedOutboundGitLabNote = {
  id: string;
  teamId: string;
  feedbackId: string;
  instanceKey: string;
  gitlabProjectId: string;
  issueIid: number;
  leaseToken: string;
  sendAttempted: boolean;
  authorUserId: string | null;
  authorName: string;
  body: string;
  createdAt: string;
  attempts: number;
};

export type OutboundGitLabNoteCompletion =
  | {
      leaseToken: string;
      status: "synced";
      gitlabNoteId: number;
      externalCreatedAt: string | null;
      externalUpdatedAt: string | null;
    }
  | {
      leaseToken: string;
      status: "failed" | "uncertain";
      error: string;
      permanentError?: boolean;
    };

export type GitLabSyncDiagnosticIssue = {
  feedbackId: string;
  issueKey: string;
  title: string;
  gitlabProjectId: string;
  gitlabProjectPath: string;
  issueIid: number;
  webUrl: string;
  syncStatus: "synced" | "pending" | "failed" | "conflict";
  dirtyFields: FeedbackGitLabSyncField[];
  conflicts: FeedbackGitLabConflictMap;
  lastError: string | null;
  attempts: number;
  updatedAt: string;
};

export type GitLabSyncDiagnosticNote = {
  id: string;
  feedbackId: string;
  issueKey: string;
  authorName: string;
  bodyPreview: string;
  deliveryState: "pending" | "synced" | "failed" | "uncertain";
  lastError: string | null;
  attempts: number;
  updatedAt: string;
};

export type SyncedGitLabNoteCandidate = {
  id: string;
  gitlabNoteId: number;
  updatedAt: string;
};

export type GitLabSyncCommandPort = {
  upsertInboundGitLabIssue(input: InboundGitLabIssueInput): Promise<InboundGitLabIssueOutcome>;
  /** Captures existence, remoteStateRevision, and active HTTP 429 rate-limit deadline BEFORE an authoritative GET (R10-P1-03, R23-P2-02). */
  getGitLabIssueSyncAnchor(
    teamId: string,
    instanceKey: string,
    gitlabProjectId: string,
    issueIid: number,
  ): Promise<
    | { exists: false }
    | { exists: true; feedbackId: string; remoteStateRevision: number; rateLimitedUntil?: string | null }
  >;
  /** Persists a server HTTP 429 rate-limit window observed during webhook instant refresh so the Worker inherits it (R23-P2-02). */
  recordGitLabIssueRateLimit(input: {
    teamId: string;
    instanceKey: string;
    gitlabProjectId: string;
    issueIid: number;
    retryAfterMs?: number;
    error?: string;
  }): Promise<void>;
  upsertInboundGitLabNote(input: InboundGitLabNoteInput): Promise<{ feedbackId: string; noteId: string; changed: boolean; needsRefresh?: boolean } | null>;
  listSyncedGitLabNotesBeforeScan(input: {
    teamId: string;
    instanceKey: string;
    gitlabProjectId: string;
    issueIid: number;
  }): Promise<SyncedGitLabNoteCandidate[]>;
  reconcileGitLabNotesForIssue(input: {
    teamId: string;
    expectedProjectId?: string | null;
    expectedBindingCreatedAt?: string | null;
    instanceKey: string;
    gitlabProjectId: string;
    issueIid: number;
    confirmedDeletedNotes: readonly SyncedGitLabNoteCandidate[];
  }): Promise<{ deletedCount: number; remainingUnreconciledCount: number }>;
  queueOutboundGitLabNote(input: {
    teamId: string;
    idOrKey: string;
    actor: { id: string; name: string };
    body: string;
    clientRequestId?: string;
  }): Promise<
    | { status: "ok"; note: FeedbackGitLabNoteRecord; replayed?: boolean }
    | { status: "invalid" | "notFound" | "notSynced" | "unbound" }
  >;
  claimPendingGitLabIssues(input: {
    instanceKey: string;
    boundRepositories: readonly BoundGitLabRepoTarget[];
    limit?: number;
    leaseSeconds?: number;
  }): Promise<ClaimedOutboundGitLabIssue[]>;
  /** R25-P2-01: checks live HTTP 429 rate-limit deadline before each Worker GET and releases lease cleanly if active. */
  checkOutboundIssueRateLimitBeforeGet(
    feedbackId: string,
    leaseToken: string,
  ): Promise<{ allowed: true } | { allowed: false; reason: "rateLimited" | "leaseLost" }>;
  verifyOutboundIssueBeforeWrite(input: {
    feedbackId: string;
    leaseToken: string;
    claimedRevision: number;
    expectedProjectId?: string | null;
    expectedBindingCreatedAt?: string | null;
    fieldsToPush: readonly FeedbackGitLabSyncField[];
    pushedValues: FeedbackGitLabAttemptedValues;
    /** Base values already confirmed on remote via GET from a prior uncertain PUT (R4-P1-02 Scenario A, R20-P2-01). */
    advancedBase?: FeedbackGitLabAdvancedBase;
    /** Full remote field values observed by the pre-write GET so provably superseded `committed_unverified` attempts on non-pushed fields are cleared atomically before PUT (R21-P1-02). */
    observedRemoteValues?: FeedbackGitLabAttemptedValues;
    /** DB remoteStateRevision observed before GET started; rejects PUT if remote facts advanced during GET (R11-P1-02). */
    observedRemoteStateRevision?: number;
    /** Pending refresh fields already known before GET started so this GET can resolve them without spinning (R11-P1-02). */
    claimedPendingRefreshFields?: readonly FeedbackGitLabSyncField[];
    claimedExternalAssigneeIds?: readonly number[];
    claimedExternalAssigneesRevision?: number;
    claimedExternalUpdatedAt?: string | null;
    remoteExternalAssigneeIds?: readonly number[];
    remoteUpdatedAt: string | null;
    /** DB externalAssigneesRevision captured when 1st gate requested a single fresh re-read (R6-P1-02). */
    reverifiedAtAssigneesRevision?: number;
    leaseSeconds?: number;
  }): Promise<
    | { ok: true; remoteStateRevision: number; externalAssigneesRevision: number }
    | {
        ok: false;
        reason: "reverifyRemoteAssignees";
        currentExternalAssigneesRevision: number;
        currentRemoteStateRevision: number;
        currentPendingRefreshFields: FeedbackGitLabSyncField[];
      }
    | {
        ok: false;
        reason:
          | "notFound"
          | "unbound"
          | "rebound"
          | "leaseLost"
          | "superseded"
          | "conflicted"
          | "paused"
          | "rateLimited"
          | "staleRemoteState"
          | "staleRemoteAssignees";
      }
  >;
  completeOutboundGitLabIssueSync(
    feedbackId: string,
    outcome: OutboundGitLabIssueCompletion,
  ): Promise<{ needsRefresh: boolean; unbound?: boolean }>;
  claimPendingGitLabNotes(input: {
    instanceKey: string;
    boundRepositories: readonly BoundGitLabRepoTarget[];
    limit?: number;
    leaseSeconds?: number;
  }): Promise<ClaimedOutboundGitLabNote[]>;
  verifyOutboundNoteBeforePost(input: {
    noteId: string;
    leaseToken: string;
    expectedProjectId?: string | null;
    expectedBindingCreatedAt?: string | null;
    leaseSeconds?: number;
  }): Promise<{ ok: true } | { ok: false; reason: "notFound" | "unbound" | "rebound" | "leaseLost" | "alreadySynced" }>;
  completeOutboundGitLabNoteSync(noteId: string, outcome: OutboundGitLabNoteCompletion): Promise<void>;
  retryGitLabIssueSync(teamId: string, idOrKey: string): Promise<
    | { status: "ok"; feedbackId: string }
    | { status: "notFound" | "unbound" | "inProgress" }
  >;
  /** R15-P2-01: reactivates issues paused specifically by repo unbinding once those repos are bound again. */
  resumeUnboundGitLabIssuesForRepositories(input: {
    teamId: string;
    instanceKey: string;
    gitlabProjectIds: readonly string[];
  }): Promise<{ resumedCount: number }>;
  retryGitLabNoteDelivery(teamId: string, idOrKey: string, noteId: string): Promise<
    | { status: "ok"; feedbackId: string }
    | { status: "notFound" | "unbound" | "inProgress" }
  >;
  resolveGitLabIssueConflict(input: {
    teamId: string;
    idOrKey: string;
    field: FeedbackGitLabSyncField;
    resolution: "keep_orf" | "use_gitlab";
    expectedDetectedAt: string;
    actorUserId: string;
  }): Promise<{ status: "ok"; feedbackId: string } | { status: "notFound" | "noConflict" | "staleConflict" | "unbound" | "invalidAssignee" }>;
  listGitLabSyncDiagnostics(teamId: string): Promise<{
    issues: GitLabSyncDiagnosticIssue[];
    notes: GitLabSyncDiagnosticNote[];
    counts: { synced: number; pending: number; failed: number; conflict: number };
  }>;
};

/** Single canonical GitLab issue title normalization shared across API adapter, webhooks, outbound service, and sync commands (R23-P2-04). */
export function normalizeGitLabIssueTitle(title: string): string {
  return title.trim();
}

function privateAttachments(markdown: string) {
  const { source, attachments } = collectEffectiveOrfReferences(markdown, { includeAttachmentLinks: true });
  const tokens = attachments.flatMap(({ index, token, reference }) =>
    reference.kind === "attached" ? [{ index, token, id: reference.attachmentId }] : []);
  return { source, tokens };
}

export function extractOrfAttachmentIds(markdown: string): string[] {
  return [...new Set(privateAttachments(markdown).tokens.map(({ id }) => id))];
}

/**
 * Normalize ORF description for GitLab comparison/outbound sync:
 * - If `uploadedMarkdownByAttachmentId` provides a GitLab upload markdown for an `orf-attachment:<id>`,
 *   deterministically rewrite that token to the uploaded GitLab markdown so images/files sync cleanly.
 * - Otherwise strip private `orf-attachment:*` markdown tokens.
 * Markdown with no private attachments is returned verbatim.
 */
export function normalizeDescriptionForGitLab(
  markdown: string,
  uploadedMarkdownByAttachmentId?: ReadonlyMap<string, string>,
): string {
  const { source, tokens } = privateAttachments(markdown);
  if (!tokens.length) return markdown;
  const lines = source.split("\n");
  const kept: string[] = [];
  let removedStandalone = false;
  let offset = 0;
  let next = 0;
  for (let i = 0; i < lines.length; i++) {
    const end = offset + lines[i]!.length;
    let line = "";
    let removed = false;
    while (next < tokens.length && tokens[next]!.index < end) {
      const { index, id, token } = tokens[next++]!;
      const uploaded = uploadedMarkdownByAttachmentId?.get(id);
      line += source.slice(offset, index) + (uploaded ?? "");
      removed ||= !uploaded;
      offset = index + token.length;
    }
    line += source.slice(offset, end);
    offset = end + 1;
    if (removed && !line.trim()) {
      if (kept.at(-1) === "") kept.pop();
      else if (lines[i + 1] === "") {
        i++;
        offset++;
      }
      removedStandalone = true;
    } else {
      kept.push(line);
    }
  }
  const result = kept.join("\n");
  return removedStandalone ? result.replace(/^\n+|\n+$/g, "") : result;
}

/**
 * When applying an inbound GitLab description edit into ORF, preserve any existing ORF-private
 * attachment markdown tokens so local report attachments remain referenced.
 */
export function mergeRemoteDescriptionPreservingOrfAttachments(
  localDescription: string,
  remoteDescription: string,
  uploadedMarkdownByAttachmentId?: ReadonlyMap<string, string>,
): string {
  const unmatched: string[] = [];
  let body = remoteDescription;
  for (const { token, id } of privateAttachments(localDescription).tokens) {
    const uploaded = uploadedMarkdownByAttachmentId?.get(id);
    if (uploaded && body.includes(uploaded)) {
      body = body.replace(uploaded, () => token);
    } else {
      unmatched.push(token);
    }
  }
  return [body, ...unmatched].filter(Boolean).join("\n\n");
}
