import { entitySnapshot, feedbackSchedule } from "../../infrastructure/database/feedbackSnapshot";
import {
  feedbackIssueKey,
  feedbackReportAttachmentDto,
  type FeedbackCapabilities,
} from "../../contracts";
import { deriveFeedbackCapabilities } from "../../domain";
import { feedbackVerificationRecipients } from "../../domain/verification";
import type { FeedbackActivityAggregateRow } from "./rowLoaders";
import type {
  FeedbackActivityRow,
  FeedbackActivitySummaryRow,
  FeedbackCauseRow,
  FeedbackReadModelIssue,
  FeedbackReadModelViewer,
  FeedbackRelationRow,
  FeedbackReportAttachmentRow,
  FeedbackRow,
  FeedbackUserViewRow,
} from "./types";

export function mapFeedbackIssueRows(input: {
  activityRows: readonly FeedbackActivityRow[];
  causeRows: readonly FeedbackCauseRow[];
  feedbackRows: readonly FeedbackRow[];
  relationRows: readonly FeedbackRelationRow[];
  reportAttachmentRows: readonly FeedbackReportAttachmentRow[];
  userViewRows: readonly FeedbackUserViewRow[];
  viewer: FeedbackReadModelViewer | null;
}): FeedbackReadModelIssue[] {
  const causeCategoriesByFeedback = groupFeedbackCauseCategories(input.causeRows);
  const viewerUserId = input.viewer?.id.trim() || null;

  const activityByFeedback = new Map<string, FeedbackReadModelIssue["activity"]>();
  const lastActivitySequenceByFeedback = new Map<string, number>();
  const lastActivityActorByFeedback = new Map<string, string | null>();
  const lastOtherActivitySequenceByFeedback = new Map<string, number>();
  for (const item of [...input.activityRows].sort((left, right) => left.sequence - right.sequence || left.createdAt.localeCompare(right.createdAt))) {
    const list = activityByFeedback.get(item.feedbackId) ?? [];
    list.push({
      id: item.id,
      actorUserId: item.actorUserId,
      activityType: item.activityType,
      payload: normalizeActivityPayload(item.payload),
      sequence: item.sequence,
      at: item.createdAt,
    });
    activityByFeedback.set(item.feedbackId, list);
    recordActivityCursor(item, viewerUserId, lastActivitySequenceByFeedback, lastActivityActorByFeedback, lastOtherActivitySequenceByFeedback);
  }

  const lastSeenSequenceByFeedback = new Map(input.userViewRows.map((row) => [row.feedbackId, row.lastSeenSequence]));
  const reportAttachmentsByFeedback = new Map<string, FeedbackReadModelIssue["reportAttachments"]>();
  for (const item of [...input.reportAttachmentRows].sort((left, right) => left.sortOrder - right.sortOrder || left.createdAt.localeCompare(right.createdAt))) {
    const list = reportAttachmentsByFeedback.get(item.feedbackId) ?? [];
    list.push(feedbackReportAttachmentDto(item));
    reportAttachmentsByFeedback.set(item.feedbackId, list);
  }
  const relationsByFeedback = groupFeedbackRelations(input.relationRows);

  return input.feedbackRows.map((item) => buildFeedbackReadModelIssue({
    activity: activityByFeedback.get(item.id) ?? [],
    causeCategories: causeCategoriesByFeedback.get(item.id) ?? [],
    item,
    lastActivityByUserId: lastActivityActorByFeedback.get(item.id) ?? null,
    lastActivitySequence: lastActivitySequenceByFeedback.get(item.id) ?? 0,
    lastOtherActivitySequence: lastOtherActivitySequenceByFeedback.get(item.id) ?? 0,
    lastSeenSequence: lastSeenSequenceByFeedback.get(item.id) ?? 0,
    relations: relationsByFeedback.get(item.id) ?? [],
    reportAttachments: reportAttachmentsByFeedback.get(item.id) ?? [],
    viewer: input.viewer,
    viewerUserId,
  }));
}

export function mapFeedbackIssueListRows(input: {
  activitySummaries?: readonly FeedbackActivityAggregateRow[];
  activityRows?: readonly FeedbackActivitySummaryRow[];
  causeRows: readonly FeedbackCauseRow[];
  feedbackRows: readonly FeedbackRow[];
  relationRows: readonly FeedbackRelationRow[];
  userViewRows: readonly FeedbackUserViewRow[];
  viewer: FeedbackReadModelViewer | null;
}): FeedbackReadModelIssue[] {
  const causeCategoriesByFeedback = groupFeedbackCauseCategories(input.causeRows);
  const viewerUserId = input.viewer?.id.trim() || null;

  const lastActivitySequenceByFeedback = new Map<string, number>();
  const lastActivityActorByFeedback = new Map<string, string | null>();
  const lastOtherActivitySequenceByFeedback = new Map<string, number>();
  if (input.activitySummaries) {
    for (const summary of input.activitySummaries) {
      lastActivitySequenceByFeedback.set(summary.feedbackId, summary.lastActivitySequence);
      lastActivityActorByFeedback.set(summary.feedbackId, summary.lastActivityByUserId ?? null);
      if (viewerUserId) {
        lastOtherActivitySequenceByFeedback.set(summary.feedbackId, summary.lastOtherActivitySequence);
      }
    }
  } else {
    for (const item of input.activityRows ?? []) {
      recordActivityCursor(item, viewerUserId, lastActivitySequenceByFeedback, lastActivityActorByFeedback, lastOtherActivitySequenceByFeedback);
    }
  }

  const lastSeenSequenceByFeedback = new Map(input.userViewRows.map((row) => [row.feedbackId, row.lastSeenSequence]));
  const relationsByFeedback = groupFeedbackRelations(input.relationRows);

  return input.feedbackRows.map((item) => buildFeedbackReadModelIssue({
    activity: [],
    causeCategories: causeCategoriesByFeedback.get(item.id) ?? [],
    item,
    lastActivityByUserId: lastActivityActorByFeedback.get(item.id) ?? null,
    lastActivitySequence: lastActivitySequenceByFeedback.get(item.id) ?? 0,
    lastOtherActivitySequence: lastOtherActivitySequenceByFeedback.get(item.id) ?? 0,
    lastSeenSequence: lastSeenSequenceByFeedback.get(item.id) ?? 0,
    relations: relationsByFeedback.get(item.id) ?? [],
    reportAttachments: [],
    viewer: input.viewer,
    viewerUserId,
  }));
}

export function groupFeedbackCauseCategories(causeRows: readonly FeedbackCauseRow[]) {
  const causeCategoriesByFeedback = new Map<string, string[]>();
  for (const item of [...causeRows].sort((left, right) => left.sortOrder - right.sortOrder)) {
    const list = causeCategoriesByFeedback.get(item.feedbackId) ?? [];
    list.push(item.category);
    causeCategoriesByFeedback.set(item.feedbackId, list);
  }
  return causeCategoriesByFeedback;
}

function recordActivityCursor(
  item: FeedbackActivitySummaryRow,
  viewerUserId: string | null,
  lastActivitySequenceByFeedback: Map<string, number>,
  lastActivityActorByFeedback: Map<string, string | null>,
  lastOtherActivitySequenceByFeedback: Map<string, number>,
) {
  if (item.payload?.field === "externalLink") return;
  const currentLastSequence = lastActivitySequenceByFeedback.get(item.feedbackId) ?? 0;
  if (item.sequence >= currentLastSequence) {
    lastActivitySequenceByFeedback.set(item.feedbackId, item.sequence);
    lastActivityActorByFeedback.set(item.feedbackId, item.actorUserId ?? null);
  }
  if (viewerUserId && item.actorUserId !== viewerUserId) {
    lastOtherActivitySequenceByFeedback.set(
      item.feedbackId,
      Math.max(lastOtherActivitySequenceByFeedback.get(item.feedbackId) ?? 0, item.sequence),
    );
  }
}

function groupFeedbackRelations(relationRows: readonly FeedbackRelationRow[]) {
  const relationsByFeedback = new Map<string, FeedbackReadModelIssue["relations"]>();
  for (const item of [...relationRows].sort((left, right) => left.createdAt.localeCompare(right.createdAt))) {
    const relation = {
      id: item.id,
      type: item.type,
      sourceFeedbackId: item.sourceFeedbackId,
      targetFeedbackId: item.targetFeedbackId,
      createdBy: optional(item.createdBy),
      createdAt: item.createdAt,
    };
    for (const feedbackId of [item.sourceFeedbackId, item.targetFeedbackId]) {
      const list = relationsByFeedback.get(feedbackId) ?? [];
      list.push(relation);
      relationsByFeedback.set(feedbackId, list);
    }
  }
  return relationsByFeedback;
}

function buildFeedbackReadModelIssue(input: {
  activity: FeedbackReadModelIssue["activity"];
  causeCategories: string[];
  item: FeedbackRow;
  lastActivityByUserId: string | null;
  lastActivitySequence: number;
  lastOtherActivitySequence: number;
  lastSeenSequence: number;
  relations: FeedbackReadModelIssue["relations"];
  reportAttachments: FeedbackReadModelIssue["reportAttachments"];
  viewer: FeedbackReadModelViewer | null;
  viewerUserId: string | null;
}): FeedbackReadModelIssue {
  const { item, viewer } = input;
  const snapshot = entitySnapshot(item);
  const capabilities = viewer ? deriveFeedbackCapabilities({ feedback: snapshot, actor: viewer }) : emptyFeedbackCapabilities();
  return {
    id: item.id,
    issueNumber: item.issueNumber,
    issueKey: feedbackIssueKey(item.issueNumber),
    parentId: item.parentId,
    itemKind: item.itemKind,
    ...feedbackSchedule(item),
    dueDate: item.dueDate,
    teamAdopted: item.teamAdopted,
    selfCloseEligible: item.selfCloseEligible,
    capabilities,
    projectId: item.projectId,
    milestoneId: item.milestoneId,
    sortOrder: item.sortOrder?.toString() ?? null,
    title: item.title,
    description: item.description,
    reportAttachments: input.reportAttachments,
    causeCategories: input.causeCategories,
    impact: item.impact,
    priority: item.priority,
    stage: item.stage,
    resolution: snapshot.resolution,
    assigneeUserId: item.assigneeUserId,
    createdBy: item.createdBy,
    updatedBy: item.updatedBy,
    version: item.version,
    closedByUserId: item.closedByUserId,
    lastActivityByUserId: input.lastActivityByUserId,
    lastActivitySequence: input.lastActivitySequence,
    lastSeenSequence: input.lastSeenSequence,
    requiresAction: Boolean(viewer && (
      ((item.stage === "open" || item.stage === "in_progress") && item.assigneeUserId === viewer.id) ||
      (capabilities.verificationRole && feedbackVerificationRecipients(snapshot, viewer.members).includes(viewer.id))
    )),
    unread: input.viewerUserId ? input.lastOtherActivitySequence > input.lastSeenSequence : false,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    activity: input.activity,
    relations: input.relations,
  };
}

function emptyFeedbackCapabilities(): FeedbackCapabilities {
  return {
    verificationRole: null,
    canAcceptTriage: false,
    canRejectTriage: false,
    canPause: false,
    canCompleteSelf: false,
    canAcceptVerification: false,
    canChangeAssignee: false,
    canEditReport: false,
    canImportExport: false,
    canRejectVerification: false,
    canReopen: false,
    canSetPriority: false,
    canStart: false,
    canSubmitVerification: false,
    canView: false,
    canWithdraw: false,
  };
}

function optional<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

function normalizeActivityPayload(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  return payload as Record<string, unknown>;
}
