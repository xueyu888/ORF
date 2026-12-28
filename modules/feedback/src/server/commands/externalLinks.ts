import { randomUUID } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import {
  feedbackNumberFromKey,
  type FeedbackExternalEvent,
  type FeedbackExternalPipelineStatus,
} from "../../contracts";
import { automaticStartDate } from "../../domain";
import { deriveMrAutoTransition } from "../../domain/externalWorkflow";
import { domainResolution, storedResolution } from "../../infrastructure/database/feedbackSnapshot";
import {
  feedback,
  feedbackActivityEvents,
  feedbackExternalLinks as links,
  feedbackGitLabIssues,
} from "../../infrastructure/database/schema";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import { feedbackNowIso, makeFeedbackActivityId } from "../ids";
import { enqueueMrVerificationNotification } from "../outbox/dispatchCoordinator";
import { markFeedbackGitLabDirtyInTx } from "./gitlabSync";
import type { FeedbackWriteClient, FeedbackWriteDatabase } from "./types";

type CodeEvent = FeedbackExternalEvent & { readonly pipelineUpdatedAt?: string | null };

type Delivery = {
  teamId: string;
  instanceKey: string;
  repoExternalId: string;
  repoPath: string;
  events: readonly CodeEvent[];
  actorUserId?: string | null;
  botUserId?: string | null;
};

type UpdateGitLabPipelineStatusInput = {
  readonly instanceKey: string;
  readonly repoExternalId: string;
  readonly branchName: string;
  readonly pipelineStatus: FeedbackExternalPipelineStatus;
  readonly updatedAt?: string;
  readonly teamId: string;
};

type RemoveFeedbackExternalLinkInput = {
  readonly teamId: string;
  readonly feedbackId: string;
  readonly linkId: string;
  readonly actorUserId?: string | null;
};

type VerificationPorts = Pick<FeedbackServerApplicationPorts, "userDirectory" | "projectDirectory">;

export function createExternalLinkCommands(
  ports: VerificationPorts & Pick<FeedbackServerApplicationPorts, "unitOfWork" | "realtime" | "database" | "onGitLabOutboundQueued">,
) {
  return {
    syncExternalLinks(token: OrfUnitOfWorkToken, input: Delivery) {
      return ports.unitOfWork.use(token, async (db) => {
        let changed = false;
        let queuedGitLabOutbound = false;
        for (const event of input.events) {
          const outcome = await syncEvent(db, ports, input, event);
          if (outcome.changed) changed = true;
          if (outcome.queuedGitLabOutbound) queuedGitLabOutbound = true;
        }
        if (queuedGitLabOutbound) {
          ports.onGitLabOutboundQueued?.(input.teamId);
        }
        return changed;
      });
    },
    updateGitLabPipelineStatus(input: UpdateGitLabPipelineStatusInput) {
      return updateGitLabPipelineStatus(ports.database, input);
    },
    removeFeedbackExternalLink(input: RemoveFeedbackExternalLinkInput) {
      return removeFeedbackExternalLink(ports.database, input);
    },
    publishExternalLinksChanged(
      teamId: string,
      options?: { readonly feedbackId?: string | null; readonly affectsProjects?: boolean },
    ) {
      return ports.realtime.publishFeedbackChanged({
        scope: { storageScopeId: teamId },
        feedbackId: options?.feedbackId,
        affectsProjects: options?.affectsProjects,
      });
    },
  };
}

// Use PostgreSQL precision for both webhook sources. A newer observation of the
// same status must advance the clock, but an exact replay changes nothing.
function pipelineChange(status: FeedbackExternalPipelineStatus, at: string | null) {
  return sql<boolean>`(${links.pipelineUpdatedAt} is null or ${at}::timestamptz >= ${links.pipelineUpdatedAt})
    and (${links.pipelineStatus}, ${links.pipelineUpdatedAt}) is distinct from (${status}::text, ${at}::timestamptz)`;
}

async function updateGitLabPipelineStatus(database: FeedbackWriteClient, input: UpdateGitLabPipelineStatusInput) {
  const { teamId, instanceKey, repoExternalId, pipelineStatus, updatedAt: pipelineUpdatedAt = null } = input;
  const branchName = input.branchName.trim();
  if (!instanceKey || !repoExternalId || !branchName) return [];
  const updated = await database.update(links)
    .set({ pipelineStatus, pipelineUpdatedAt, updatedAt: feedbackNowIso() })
    .where(and(
      eq(links.teamId, teamId),
      eq(links.provider, "gitlab"),
      eq(links.instanceKey, instanceKey),
      eq(links.repoExternalId, repoExternalId),
      eq(links.linkKind, "merge_request"),
      eq(links.branchName, branchName),
      eq(links.state, "opened"),
      isNull(links.dismissedAt),
      pipelineChange(pipelineStatus, pipelineUpdatedAt),
    ))
    .returning({ feedbackId: links.feedbackId });
  return [...new Set(updated.map(row => row.feedbackId))].map(feedbackId => ({ teamId, feedbackId }));
}

export function removeFeedbackExternalLink(
  database: FeedbackWriteDatabase,
  input: RemoveFeedbackExternalLinkInput,
): Promise<{
  readonly deleted: boolean;
  readonly link?: { readonly id: string; readonly displayRef: string; readonly linkKind: "merge_request" | "commit" };
}> {
  return database.transaction(async (tx) => {
    const [removed] = await tx.update(links)
      .set({
        dismissedAt: sql`now()`,
        updatedAt: sql`to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`,
      })
      .where(and(
        eq(links.teamId, input.teamId),
        eq(links.feedbackId, input.feedbackId),
        eq(links.id, input.linkId),
        isNull(links.dismissedAt),
      ))
      .returning({
        id: links.id,
        updatedAt: links.updatedAt,
        provider: links.provider,
        instanceKey: links.instanceKey,
        repoExternalId: links.repoExternalId,
        linkKind: links.linkKind,
        displayRef: links.displayRef,
        state: links.state,
      });
    if (!removed) return { deleted: false };

    await tx.insert(feedbackActivityEvents).values({
      id: makeFeedbackActivityId(),
      teamId: input.teamId,
      feedbackId: input.feedbackId,
      actorUserId: input.actorUserId ?? null,
      activityType: "feedback.metadata.changed",
      payload: {
        field: "externalLink",
        event: "unlinked",
        provider: removed.provider,
        instanceKey: removed.instanceKey,
        repoExternalId: removed.repoExternalId,
        linkKind: removed.linkKind,
        displayRef: removed.displayRef,
        state: removed.state,
      },
      createdAt: removed.updatedAt,
    });

    return {
      deleted: true,
      link: {
        id: removed.id,
        displayRef: removed.displayRef,
        linkKind: removed.linkKind,
      },
    };
  });
}

function sameMetadata<T extends object>(stored: T, incoming: Partial<T>) {
  for (const key in incoming) {
    if (stored[key] !== incoming[key]) return false;
  }
  return true;
}

// Preserve earlier targets even if a later revision no longer mentions their keys.
async function syncEvent(
  db: FeedbackWriteClient,
  ports: VerificationPorts,
  input: Delivery,
  event: CodeEvent,
): Promise<{ changed: boolean; queuedGitLabOutbound: boolean }> {
  const { teamId, instanceKey, repoExternalId } = input;
  const { linkKind, externalKey, displayRef, externalUpdatedAt } = event;
  const lockKey = `gitlab-extlink:${teamId}:${instanceKey}:${repoExternalId}:${linkKind}:${externalKey}`;
  if ("execute" in db && typeof db.execute === "function") {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  }
  const identity = { provider: "gitlab" as const, teamId, instanceKey, repoExternalId, linkKind, externalKey };

  const numbers = [...new Set(event.issueKeys.flatMap((key) => feedbackNumberFromKey(key) ?? []))];
  const closingNumberSet = new Set((event.closingIssueKeys ?? []).flatMap((key) => feedbackNumberFromKey(key) ?? []));
  const mentionedByKey = numbers.length
    ? await db.select({ id: feedback.id, issueNumber: feedback.issueNumber }).from(feedback)
        .where(and(eq(feedback.teamId, teamId), sql`${feedback.issueNumber} = any(${sql.param(numbers)}::integer[])`))
    : [];

  const nativeIids = [...new Set((event.gitlabIssueIids ?? []).filter((iid) => Number.isInteger(iid) && iid > 0))];
  const closingIidSet = new Set((event.closingGitlabIssueIids ?? []).filter((iid) => Number.isInteger(iid) && iid > 0));
  const mentionedByNativeIid = nativeIids.length
    ? await db.select({ feedbackId: feedbackGitLabIssues.feedbackId, issueIid: feedbackGitLabIssues.issueIid })
        .from(feedbackGitLabIssues)
        .where(and(
          eq(feedbackGitLabIssues.teamId, teamId),
          eq(feedbackGitLabIssues.instanceKey, instanceKey),
          eq(feedbackGitLabIssues.gitlabProjectId, repoExternalId),
          sql`${feedbackGitLabIssues.issueIid} = any(${sql.param(nativeIids)}::integer[])`,
        ))
    : [];

  const closingTargetIds = new Set<string>();
  for (const row of mentionedByKey) {
    if (closingNumberSet.has(row.issueNumber)) closingTargetIds.add(row.id);
  }
  for (const row of mentionedByNativeIid) {
    if (closingIidSet.has(row.issueIid)) closingTargetIds.add(row.feedbackId);
  }
  const explicitClosingListsProvided =
    event.closingIssueKeys !== undefined || event.closingGitlabIssueIids !== undefined;

  const pipeline = event.pipelineStatus && {
    pipelineStatus: event.pipelineStatus,
    pipelineUpdatedAt: event.pipelineUpdatedAt ?? externalUpdatedAt,
  };
  // Hold these rows through the lifecycle decision so CI writes and manual
  // dismissals cannot invalidate a snapshot after it has been checked.
  const previous = await db.select({
    row: {
      id: links.id,
      feedbackId: links.feedbackId,
      displayRef: links.displayRef,
      repoPath: links.repoPath,
      title: links.title,
      url: links.url,
      state: links.state,
      isDraft: links.isDraft,
      branchName: links.branchName,
      targetBranch: links.targetBranch,
      dismissedAt: links.dismissedAt,
      pipelineStatus: links.pipelineStatus,
      pipelineUpdatedAt: links.pipelineUpdatedAt,
      approvalCount: links.approvalCount,
      approvalsRequired: links.approvalsRequired,
      mergeStatus: links.mergeStatus,
      hasClosingKeyword: links.hasClosingKeyword,
      authorName: links.authorName,
      externalUpdatedAt: links.externalUpdatedAt,
    },
    changePipeline: pipeline ? pipelineChange(pipeline.pipelineStatus, pipeline.pipelineUpdatedAt) : sql<boolean>`false`,
    newer: sql<boolean>`${links.externalUpdatedAt} is not null and (${externalUpdatedAt}::timestamptz is null
      or ${links.externalUpdatedAt} > ${externalUpdatedAt}::timestamptz)`,
    sameTime: sql<boolean>`${links.externalUpdatedAt} is not distinct from ${externalUpdatedAt}::timestamptz`,
  }).from(links).where(and(
    eq(links.teamId, teamId),
    eq(links.instanceKey, instanceKey),
    eq(links.repoExternalId, repoExternalId),
    eq(links.provider, identity.provider),
    eq(links.linkKind, linkKind),
    eq(links.externalKey, externalKey),
  )).orderBy(sql`${links.externalUpdatedAt} desc nulls last`, desc(links.updatedAt)).for("update");

  const targets = new Set([
    ...mentionedByKey.map((row) => row.id),
    ...mentionedByNativeIid.map((row) => row.feedbackId),
    ...previous.map(({ row }) => row.feedbackId),
  ]);

  const existing = new Map(previous.map(item => [item.row.feedbackId, item]));
  const latest = previous.find(({ row }) => !row.dismissedAt);
  const keep = latest && (latest.newer || (latest.row.state === "merged" && event.state !== "merged"));
  const source = keep ? latest.row : event;
  const { state, isDraft } = source;
  const metadata = {
    state,
    isDraft,
    displayRef,
    repoPath: keep ? latest.row.repoPath || input.repoPath : input.repoPath,
    title: source.title || event.title,
    branchName: source.branchName || event.branchName,
    targetBranch: keep ? (latest.row.targetBranch || event.targetBranch || "") : (event.targetBranch ?? latest?.row.targetBranch ?? ""),
    authorName: source.authorName || event.authorName,
    url: source.url || event.url,
  };
  const now = feedbackNowIso();
  const timestamps = { externalUpdatedAt: source.externalUpdatedAt, updatedAt: now };
  let changed = false;
  let queuedGitLabOutbound = false;

  for (const feedbackId of [...targets].sort()) {
    const prior = existing.get(feedbackId);
    const old = prior?.row;
    if (old?.dismissedAt) continue;
    const id = old?.id ?? randomUUID();
    const incomingHasClosing =
      closingTargetIds.has(feedbackId) || (!explicitClosingListsProvided && Boolean(event.hasClosingKeyword));
    const rowHasClosingKeyword = keep ? (old?.hasClosingKeyword ?? incomingHasClosing) : incomingHasClosing;
    function mrField<K extends "approvalCount" | "approvalsRequired" | "mergeStatus">(key: K) {
      const stored = old?.[key] ?? latest?.row[key];
      return (keep ? stored ?? event[key] : event[key] ?? stored) ?? null;
    }
    const values = {
      ...metadata,
      approvalCount: mrField("approvalCount"),
      approvalsRequired: mrField("approvalsRequired"),
      mergeStatus: mrField("mergeStatus"),
      hasClosingKeyword: rowHasClosingKeyword,
    };

    if (prior) {
      if (!prior.changePipeline && (keep || prior.sameTime) && sameMetadata(prior.row, values)) continue;
      await db.update(links).set({
        ...values, ...timestamps, ...(prior.changePipeline ? pipeline : {}),
      }).where(eq(links.id, id));
    } else {
      const ci = latest && !latest.changePipeline
        ? { pipelineStatus: latest.row.pipelineStatus, pipelineUpdatedAt: latest.row.pipelineUpdatedAt }
        : pipeline;
      await db.insert(links).values({ ...identity, ...values, ...timestamps, ...ci, id, feedbackId, createdAt: now });
    }
    changed = true;
    const events: string[] = [];
    if (!old) events.push("linked");
    if (state === "merged" && old?.state !== "merged") events.push("merged");
    for (const action of events) {
      await db.insert(feedbackActivityEvents).values({
        id: `gitlab-${id}-${action}`,
        feedbackId,
        teamId,
        createdAt: now,
        activityType: "feedback.metadata.changed",
        payload: {
          field: "externalLink",
          event: action,
          provider: identity.provider,
          instanceKey,
          repoExternalId,
          linkKind,
          displayRef,
          state,
        },
      }).onConflictDoNothing({ target: feedbackActivityEvents.id });
    }

    const shouldEvaluateAutoTransition =
      linkKind === "merge_request" &&
      !keep &&
      (!old || old.state !== state || (state === "merged" && !old.hasClosingKeyword && rowHasClosingKeyword));
    if (!shouldEvaluateAutoTransition) continue;

    const [target] = await db
      .select({
        title: feedback.title,
        projectId: feedback.projectId,
        stage: feedback.stage,
        startDate: feedback.startDate,
        resolution: feedback.resolution,
        selfCloseEligible: feedback.selfCloseEligible,
        assigneeUserId: feedback.assigneeUserId,
        createdBy: feedback.createdBy,
        updatedBy: feedback.updatedBy,
        version: feedback.version,
      })
      .from(feedback)
      .where(and(eq(feedback.teamId, teamId), eq(feedback.id, feedbackId)))
      .limit(1)
      .for("no key update");
    if (!target) continue;

    // Read after locking the issue in a separate statement. A concurrent merger
    // may have committed while we waited. This MR is already marked merged.
    const [openClosingMr] = state === "merged" && rowHasClosingKeyword && event.targetsDefaultBranch
      ? await db.select({ id: links.id }).from(links).where(and(
          eq(links.teamId, teamId), eq(links.feedbackId, feedbackId), isNull(links.dismissedAt),
          eq(links.linkKind, "merge_request"), eq(links.state, "opened"), eq(links.hasClosingKeyword, true),
        )).limit(1)
      : [];
    const decision = deriveMrAutoTransition({
      currentStage: target.stage,
      hasOpenClosingMr: Boolean(openClosingMr),
      linkKind,
      state,
      hasClosingKeyword: rowHasClosingKeyword,
      targetsDefaultBranch: Boolean(event.targetsDefaultBranch),
    });
    if (!decision) continue;

    const nextResolution = storedResolution({ stage: decision.stage, resolution: decision.resolution });
    const nextClosedAt = decision.stage === "closed" ? now : null;
    const nextClosedByUserId =
      decision.stage === "closed"
        ? (input.actorUserId ?? input.botUserId ?? target.assigneeUserId ?? target.createdBy)
        : null;
    const nextSelfCloseEligible = decision.stage === "pending_verification" ? false : target.selfCloseEligible;
    const [updatedIssue] = await db
      .update(feedback)
      .set({
        stage: decision.stage,
        startDate: automaticStartDate(decision.stage, now, target),
        resolution: nextResolution,
        teamAdopted: true,
        selfCloseEligible: nextSelfCloseEligible,
        closedAt: nextClosedAt,
        closedByUserId: nextClosedByUserId,
        updatedAt: now,
        updatedBy: input.actorUserId ?? target.updatedBy,
        version: target.version + 1,
      })
      .where(and(
        eq(feedback.id, feedbackId),
        eq(feedback.teamId, teamId),
        eq(feedback.version, target.version),
      ))
      .returning({ id: feedback.id });
    if (!updatedIssue) continue;

    const activityEventId = makeFeedbackActivityId();
    await db.insert(feedbackActivityEvents).values({
      id: activityEventId,
      teamId,
      feedbackId,
      actorUserId: input.actorUserId ?? null,
      activityType: "feedback.lifecycle.changed",
      payload: {
        source: "gitlab_mr",
        reason: decision.reason,
        provider: identity.provider,
        instanceKey,
        repoExternalId,
        linkKind,
        displayRef,
        externalKey,
        previousStage: target.stage,
        previousResolution: domainResolution(target),
        nextStage: decision.stage,
        nextResolution: decision.resolution,
      },
      createdAt: now,
    });

    if (decision.stage === "pending_verification") {
      await enqueueMrVerificationNotification(db, ports, {
        activityEventId, teamId, feedbackId, title: target.title, projectId: target.projectId,
        createdByUserId: target.createdBy, assigneeUserId: target.assigneeUserId,
        verificationSubmittedBy: input.actorUserId ?? null, botUserId: input.botUserId,
      });
    }
    if ((target.stage === "closed") !== (decision.stage === "closed")) {
      const marked = await markFeedbackGitLabDirtyInTx(db, feedbackId, ["state"]);
      if (marked) queuedGitLabOutbound = true;
    }
  }

  return { changed, queuedGitLabOutbound };
}
