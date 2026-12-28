import { storedResolution, entitySnapshot, feedbackSchedule } from "../../infrastructure/database/feedbackSnapshot";
import { commitFeedbackFollowUp } from "./lifecycleAndFollowUp";
import { markFeedbackGitLabDirtyInTx } from "./gitlabSync";
import { checkFeedbackAssignmentMembers } from "../membership";
import { and, eq, max, sql } from "drizzle-orm";
import { invalidIssueParent } from "../../domain/subIssues";
import { feedbackClosedAtSchema } from "../../contracts";
import { automaticStartDate, deriveFeedbackCapabilities, initialIssueState } from "../../domain";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackReportAttachments,
} from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId, makeFeedbackId } from "../ids";
import type { FeedbackProjectDirectoryPort, FeedbackUserDirectoryPort } from "../applicationPorts";
import { getFeedbackTriageRecipients } from "../outbox/recipients";
import { insertFeedbackNotificationDispatch } from "../outbox/dispatchStore";
import {
  invalidReportAttachment,
  lockFeedbackRows,
  normalizeCauseCategories,
  normalizeTeamId,
  sameStringList,
  upsertFeedbackParticipants,
} from "./shared";
import type {
  CreateFeedbackIssueWriteInput,
  CreateFeedbackIssueWriteResult,
  FeedbackEditWriteResult,
  FeedbackCreateDraft,
  FeedbackCreateReportAttachmentInput,
  FeedbackWriteClient,
  FeedbackWriteActor,
  FeedbackWriteDatabase,
  FeedbackWriteHost,
  UpdateFeedbackAssigneeWriteInput,
  UpdateFeedbackMetadataWriteInput,
  UpdateFeedbackReportWriteInput,
} from "./types";

export function createFeedbackDraft(request?: Parameters<typeof makeFeedbackId>[0]): FeedbackCreateDraft {
  return {
    id: makeFeedbackId(request),
    replayScope: request && "externalId" in request ? "team" : "author",
    createdAt: feedbackNowIso(),
  };
}

type MilestoneCheck = FeedbackProjectDirectoryPort["hasActiveMilestone"];
const invalidMilestone = { status: "invalid", message: "里程碑不存在、已归档或不属于所选项目。" } as const;

export async function createFeedbackIssue(
  database: FeedbackWriteDatabase,
  input: CreateFeedbackIssueWriteInput,
  actor: FeedbackWriteActor,
  listActiveMembers: FeedbackUserDirectoryPort["listActiveMembers"],
  hasActiveMilestone?: MilestoneCheck,
): Promise<CreateFeedbackIssueWriteResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const id = input.draft.id.trim();
  const createdAt = input.draft.createdAt.trim();
  const title = input.title.trim();
  const description = input.description.trim();
  const causeCategories = normalizeCauseCategories(input.causeCategories) ?? [];
  const assigneeUserId = input.assigneeUserId?.trim() || null;
  const parentId = input.parentId ?? null;
  const reportAttachments = input.reportAttachments ?? [];

  if (!id || !createdAt || !title || reportAttachments.some(invalidReportAttachment)) {
    return { status: "invalid" };
  }

  return database.transaction(async (tx): Promise<CreateFeedbackIssueWriteResult> => {
    const parent = parentId ? (await lockFeedbackRows(tx, teamId, [parentId])).get(parentId) : null;
    if (parentId && !parent) return { status: "notFound" };
    const membership = await checkFeedbackAssignmentMembers(tx, actor, [assigneeUserId], listActiveMembers);
    if (membership.status !== "ok") return membership;
    const createIntent = input.createIntent;
    const state = initialIssueState(membership.actor, createIntent, assigneeUserId, input.stage);
    const teamReplay = input.draft.replayScope === "team";
    if (teamReplay) {
      // Number allocation precedes INSERT, so serialize imports and resolve retries first.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${id}, 0))`);
    }
    const replayKey = and(eq(feedback.id, id), eq(feedback.teamId, teamId), teamReplay ? undefined : eq(feedback.createdBy, actor.id));
    if (teamReplay || (parent && input.requestId)) {
      // A successful retry stays valid even if the parent has since closed.
      const [existing] = await tx.select({ issueNumber: feedback.issueNumber }).from(feedback).where(replayKey);
      if (existing) return { status: "ok", feedbackId: id, issueNumber: existing.issueNumber, replayed: true };
    }
    if (parent) {
      const message = invalidIssueParent(id, parent, false);
      if (message) return { status: "invalid", message };
    }
    const projectId = input.projectId === undefined ? parent?.projectId ?? null : input.projectId?.trim() || null;
    const milestoneId = input.milestoneId ?? null;
    if (milestoneId && (!projectId || !await hasActiveMilestone?.({ storageScopeId: teamId }, projectId, milestoneId, tx))) {
      return invalidMilestone;
    }
    const itemKind = input.sourceRef || createIntent === "triage_direct" || (createIntent === "team" && state.stage === "triage")
      ? "feedback" : input.itemKind ?? "feedback";
    const startDate = input.startDate === undefined ? automaticStartDate(state.stage, createdAt) ?? null : input.startDate;
    const [created] = await tx.insert(feedback).values({
      id,
      teamId,
      parentId,
      projectId,
      milestoneId,
      title,
      description,
      ...state,
      selfCloseEligible: teamReplay ? false : state.selfCloseEligible,
      resolution: storedResolution({ stage: state.stage, resolution: state.stage === "closed" ? "resolved" : null }),
      sourceRef: input.sourceRef ?? null,
      itemKind,
      startDate,
      dueDate: input.dueDate ?? null,
      impact: input.impact ?? null,
      priority: input.priority ?? null,
      createdBy: actor.id,
      updatedBy: actor.id,
      version: 0,
      createdAt,
      updatedAt: createdAt,
      closedAt: state.stage === "closed" ? createdAt : null,
      closedByUserId: state.stage === "closed" ? actor.id : null,
    }).onConflictDoNothing({ target: feedback.id }).returning({ issueNumber: feedback.issueNumber });
    if (!created) {
      // The PK arbitrates concurrent retries. Never emit another event or attach a second set of files.
      const [existing] = await tx.select({ issueNumber: feedback.issueNumber }).from(feedback).where(replayKey);
      if (!existing) return { status: "forbidden" };
      return { status: "ok", feedbackId: id, issueNumber: existing.issueNumber, replayed: true };
    }

    if (causeCategories.length) await tx.insert(feedbackCauseCategories).values(
      causeCategories.map((category, index) => ({
        teamId,
        feedbackId: id,
        category,
        sortOrder: index,
      })),
    );

    await appendReportAttachments(tx, reportAttachments, {
      teamId, feedbackId: id, createdBy: actor.id, createdAt,
    });

    await upsertFeedbackParticipants(tx, {
      teamId,
      feedbackId: id,
      userIds: [actor.id],
      participatedAt: createdAt,
    });

    const activityEventId = makeFeedbackActivityId();
    await tx.insert(feedbackActivityEvents).values({
      id: activityEventId,
      teamId,
      feedbackId: id,
      actorUserId: actor.id,
      activityType: "feedback.created",
      payload: { title, itemKind, startDate, createIntent, stage: state.stage, assigneeUserId: state.assigneeUserId, parentId, projectId, milestoneId, priority: input.priority ?? null },
      createdAt,
    });
    await insertFeedbackNotificationDispatch(tx, {
      activityEventId,
      dispatch: input.notificationDispatch?.(projectId) ?? null,
      triageRecipients: state.stage === "triage" ? await getFeedbackTriageRecipients(tx, teamId, listActiveMembers) : undefined,
    });
    return { status: "ok", feedbackId: id, issueNumber: created.issueNumber };
  });
}

export async function updateFeedbackIssueMetadata(
  database: FeedbackWriteDatabase,
  input: UpdateFeedbackMetadataWriteInput,
  actor: FeedbackWriteActor,
  host: FeedbackWriteHost & { hasActiveMilestone?: MilestoneCheck } = {},
): Promise<FeedbackEditWriteResult> {
  const teamId = normalizeTeamId(actor);
  if (!teamId) return { status: "notFound" };

  const nextTitle = input.title === undefined ? undefined : input.title.trim();
  const categories = normalizeCauseCategories(input.causeCategories);
  if (nextTitle === "" || (categories && input.labelChange)) {
    return { status: "invalid" };
  }
  const nextProjectId = input.projectId === undefined ? undefined : input.projectId?.trim() || null;

  return database.transaction(async (tx): Promise<FeedbackEditWriteResult> => {
    const [target] = await tx.select().from(feedback)
      .where(and(eq(feedback.teamId, teamId), eq(feedback.id, input.feedbackId))).limit(1).for("update");
    if (!target || target.teamId !== teamId) return { status: "notFound" };
    if (target.version !== input.expectedVersion) return { status: "conflict" };

    const capabilities = deriveFeedbackCapabilities({
      actor,
      feedback: entitySnapshot(target),
    });
    if (!capabilities.canEditReport) return { status: "forbidden" };

    const causeRows = categories || input.labelChange ? await tx
      .select({ category: feedbackCauseCategories.category, sortOrder: feedbackCauseCategories.sortOrder })
      .from(feedbackCauseCategories)
      .where(eq(feedbackCauseCategories.feedbackId, input.feedbackId)) : [];
    const currentCauseCategories = causeRows
      .sort((left, right) => left.sortOrder - right.sortOrder)
      .map((row) => row.category);
    const change = input.labelChange;
    const nextCauseCategories = !change ? categories : change.type === "addLabel"
      ? normalizeCauseCategories([...currentCauseCategories, change.label])
      : currentCauseCategories.filter((label) => label !== change.label);
    type Metadata = Pick<typeof target, "title" | "itemKind" | "startDate" | "dueDate" | "closedAt" | "priority" | "milestoneId" | "projectId">;
    const patch: Partial<Metadata> = {};
    const changedFields: (keyof Metadata | "causeCategories")[] = [];
    const payload: Record<string, unknown> = {};

    function setField<K extends keyof Metadata>(key: K, value: Metadata[K] | undefined) {
      if (value === undefined || value === target[key]) return;
      patch[key] = value;
      changedFields.push(key);
      const suffix = key[0].toUpperCase() + key.slice(1);
      payload["previous" + suffix] = target[key];
      payload["next" + suffix] = value;
    }

    setField("title", nextTitle);
    setField("itemKind", input.itemKind);
    setField("startDate", input.startDate);
    setField("dueDate", input.dueDate);
    setField("priority", input.priority);
    if (input.closedAt !== undefined) {
      const parsed = feedbackClosedAtSchema.safeParse(input.closedAt);
      if (target.stage !== "closed" || !parsed.success) {
        return { status: "invalid", message: "只能为已关闭的问题设置有效的完成时间。" };
      }
      const instant = new Date(parsed.data.length === 10 ? parsed.data + "T00:00:00+08:00" : parsed.data);
      if (!target.closedAt || instant.getTime() !== Date.parse(target.closedAt)) setField("closedAt", instant.toISOString());
    }
    const changingProject = nextProjectId !== undefined && nextProjectId !== (target.projectId ?? null);
    if (changingProject && target.milestoneId && !input.milestoneId && !input.clearMilestoneOnProjectChange) {
      return { status: "invalid", code: "MILESTONE_CLEAR_CONFIRMATION_REQUIRED", message: "切换项目将同时清空原项目里程碑，请先确认。" };
    }
    const projectId = nextProjectId === undefined ? target.projectId : nextProjectId;
    const milestoneId = input.milestoneId === undefined && !changingProject ? target.milestoneId : input.milestoneId ?? null;
    if (milestoneId && (changingProject || milestoneId !== target.milestoneId) &&
      (!projectId || !await host.hasActiveMilestone?.({ storageScopeId: teamId }, projectId, milestoneId, tx))) {
      return invalidMilestone;
    }
    setField("milestoneId", milestoneId);
    setField("projectId", nextProjectId);

    const causeCategoriesChanged = Boolean(nextCauseCategories && !sameStringList(currentCauseCategories, nextCauseCategories));
    if (causeCategoriesChanged && nextCauseCategories) {
      changedFields.push("causeCategories");
      payload.previousCauseCategories = currentCauseCategories;
      payload.nextCauseCategories = nextCauseCategories;
      await tx.delete(feedbackCauseCategories).where(eq(feedbackCauseCategories.feedbackId, input.feedbackId));
      if (nextCauseCategories.length) await tx.insert(feedbackCauseCategories).values(
        nextCauseCategories.map((category, index) => ({
          teamId,
          feedbackId: input.feedbackId,
          category,
          sortOrder: index,
        })),
      );
    }

    if (changedFields.length === 0) {
      return { status: "ok", changed: false, version: target.version, stage: target.stage, ...feedbackSchedule(target) };
    }

    const updatedAt = feedbackNowIso();
    const version = target.version + 1;
    await tx
      .update(feedback)
      .set({
        ...patch,
        updatedAt,
        updatedBy: actor.id,
        version,
      })
      .where(and(eq(feedback.id, input.feedbackId), eq(feedback.teamId, teamId), eq(feedback.version, input.expectedVersion)));

    let gitLabQueued = false;
    if (patch.title !== undefined) {
      await host.syncFeedbackTargetTitle?.(tx, {
        feedbackId: input.feedbackId,
        teamId,
        title: patch.title,
        updatedAt,
      });
      gitLabQueued = await markFeedbackGitLabDirtyInTx(tx, input.feedbackId, ["title"]);
    }

    await tx.insert(feedbackActivityEvents).values({
      id: makeFeedbackActivityId(),
      teamId,
      feedbackId: input.feedbackId,
      actorUserId: actor.id,
      activityType: "feedback.metadata.changed",
      payload: { ...payload, changedFields },
      createdAt: updatedAt,
    });
    return {
      status: "ok", changed: true, version, stage: target.stage,
      ...feedbackSchedule({ ...target, ...patch }), ...(gitLabQueued && { gitLabQueued: true }),
    };
  });
}

async function appendReportAttachments(
  tx: FeedbackWriteClient,
  attachments: readonly FeedbackCreateReportAttachmentInput[],
  context: { teamId: string; feedbackId: string; createdBy: string; createdAt: string },
  startAt = 0,
) {
  if (!attachments.length) return;
  await tx.insert(feedbackReportAttachments).values(
    attachments.map((attachment, index) => ({ ...attachment, ...context, sortOrder: startAt + index })),
  );
}

export async function updateFeedbackIssueReport(
  database: FeedbackWriteDatabase,
  input: UpdateFeedbackReportWriteInput,
  actor: FeedbackWriteActor,
): Promise<FeedbackEditWriteResult> {
  const teamId = normalizeTeamId(actor);
  const description = input.description.trim();
  if (!teamId) return { status: "notFound" };
  const attachments = input.reportAttachments ?? [];
  if (attachments.some(invalidReportAttachment)) return { status: "invalid" };

  return database.transaction(async (tx): Promise<FeedbackEditWriteResult> => {
    const [target] = await tx.select().from(feedback)
      .where(and(eq(feedback.teamId, teamId), eq(feedback.id, input.feedbackId))).limit(1).for("update");
    if (!target || target.teamId !== teamId) return { status: "notFound" };
    if (target.version !== input.expectedVersion) return { status: "conflict" };
    const capabilities = deriveFeedbackCapabilities({
      actor,
      feedback: entitySnapshot(target),
    });
    if (!capabilities.canEditReport) return { status: "forbidden" };
    if (!attachments.length && description === target.description) return { status: "ok", changed: false, version: target.version, stage: target.stage, ...feedbackSchedule(target) };

    const updatedAt = feedbackNowIso();
    const version = target.version + 1;
    if (attachments.length) {
      const [last] = await tx.select({ order: max(feedbackReportAttachments.sortOrder) }).from(feedbackReportAttachments)
        .where(and(eq(feedbackReportAttachments.teamId, teamId), eq(feedbackReportAttachments.feedbackId, target.id)));
      await appendReportAttachments(tx, attachments, {
        teamId, feedbackId: target.id, createdBy: actor.id, createdAt: updatedAt,
      }, (last?.order ?? -1) + 1);
    }
    await tx.update(feedback).set({
      description,
      updatedAt,
      updatedBy: actor.id,
      version,
    }).where(and(eq(feedback.id, input.feedbackId), eq(feedback.teamId, teamId), eq(feedback.version, input.expectedVersion)));
    const gitLabQueued = description !== target.description &&
      await markFeedbackGitLabDirtyInTx(tx, input.feedbackId, ["description"]);
    await tx.insert(feedbackActivityEvents).values({
      id: makeFeedbackActivityId(),
      teamId,
      feedbackId: input.feedbackId,
      actorUserId: actor.id,
      activityType: "feedback.report.changed",
      payload: { changedFields: ["description"] },
      createdAt: updatedAt,
    });
    return {
      status: "ok", changed: true, version, stage: target.stage,
      ...feedbackSchedule(target), ...(gitLabQueued && { gitLabQueued: true }),
    };
  });
}

export async function updateFeedbackIssueAssignee(
  database: FeedbackWriteDatabase,
  input: UpdateFeedbackAssigneeWriteInput,
  actor: FeedbackWriteActor,
  listActiveMembers: FeedbackUserDirectoryPort["listActiveMembers"],
): Promise<FeedbackEditWriteResult> {
  return database.transaction((tx) => commitFeedbackFollowUp(tx, {
    ...input,
    assigneeUserId: input.assigneeUserId ?? null,
    notificationDispatch: () => input.notificationDispatch ?? null,
  }, actor, listActiveMembers));
}
