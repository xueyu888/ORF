import { feedbackIssueKey } from "../../contracts";
import type {
  FeedbackCreateInput,
  FeedbackEditResult,
  FeedbackRelationType,
} from "../../contracts";
import type {
  FeedbackAuthenticatedUser,
  FeedbackPreparedReportAttachment,
  FeedbackReportAttachmentUpload,
  FeedbackScope,
  FeedbackServerApplicationPorts,
} from "../applicationPorts";
import {
  prepareFeedbackAssignedNotificationDispatch,
  prepareFeedbackCreatedNotificationDispatch,
} from "../outbox/dispatchCoordinator";
import { getFeedbackCommentNotificationFacts } from "../queries/references";
import {
  createFeedbackDraft,
  createFeedbackIssue,
  updateFeedbackIssueAssignee,
  updateFeedbackIssueMetadata,
  updateFeedbackIssueReport,
} from "./createAndEdit";
import type { FeedbackMetadataEdit } from "./types";

export type FeedbackApplicationCreateInput = FeedbackCreateInput & {
  readonly attachments?: readonly FeedbackReportAttachmentUpload[];
};

export type FeedbackApplicationActor = FeedbackAuthenticatedUser & {
  readonly scope: FeedbackScope;
};

export type FeedbackApplicationCreateOutcome =
  | { readonly status: "ok"; readonly feedbackId: string; readonly issueNumber: number; readonly issueKey: string; readonly postBackWarning?: string; readonly replayed?: true }
  | { readonly status: "notFound" }
  | { readonly status: "forbidden" }
  | { readonly status: "invalid"; readonly message?: string }
  | { readonly status: "invalidAssignee" }
  | { readonly status: "invalidProject" }
  | { readonly status: "tooLarge" };

export type FeedbackApplicationUpdateMetadataInput = FeedbackMetadataEdit;

export type FeedbackApplicationUpdateReportInput = {
  readonly attachments?: readonly FeedbackReportAttachmentUpload[];
  readonly description: string;
  readonly expectedVersion: number;
};

export type FeedbackApplicationUpdateAssigneeInput = {
  readonly assigneeUserId: string | null;
  readonly expectedVersion: number;
};

export type FeedbackApplicationRelationInput = {
  readonly expectedVersion: number;
  readonly targetFeedbackId: string;
  readonly type: FeedbackRelationType;
};

export type FeedbackApplicationRemoveRelationInput = {
  readonly expectedVersion: number;
};

export type FeedbackApplicationViewedInput = {
  readonly seenThroughSequence: number;
};

export type FeedbackCommandPostCommitOptions = {
  readonly suppressRealtime?: boolean;
  readonly suppressGitLabWake?: boolean;
};

export async function createFeedbackCommand(
  ports: FeedbackServerApplicationPorts,
  input: FeedbackApplicationCreateInput,
  actor: FeedbackApplicationActor,
  importedDraft?: ReturnType<typeof createFeedbackDraft>,
): Promise<FeedbackApplicationCreateOutcome> {
  const teamId = storageScopeIdFor(actor.scope);
  if (!teamId) return { status: "notFound" };

  if (input.postBackToChannel && !input.sourceRef) return { status: "invalid" };
  if (input.sourceRef && !await ports.chat.readSource(actor.scope, actor.id, input.sourceRef)) {
    return { status: "forbidden" };
  }

  const assigneeUser = input.assigneeUserId
    ? await ports.userDirectory.getActiveMemberById(actor.scope, input.assigneeUserId)
    : null;
  if (input.assigneeUserId && !assigneeUser) return { status: "invalidAssignee" };

  const projectId = input.projectId?.trim() || null;
  const project = projectId ? await ports.projectDirectory.getById(actor.scope, projectId) : null;
  if (projectId && !project) return { status: "invalidProject" };

  // Resolve the inherited project ID under the parent lock, without borrowing a second connection.
  const projects = input.parentId && input.projectId === undefined ? await ports.projectDirectory.list(actor.scope) : [];
  const draft = importedDraft ?? createFeedbackDraft(input.requestId ? { teamId, userId: actor.id, requestId: input.requestId } : undefined);
  const uploadMaxBytes = await ports.limits.readReportAttachmentMaxBytes();
  const report = await ports.reportAttachments.prepareReport({
    actorUserId: actor.id,
    attachments: input.attachments ?? [],
    createdAt: draft.createdAt,
    description: input.description.trim(),
    feedbackId: draft.id,
    uploadMaxBytes,
    scope: actor.scope,
  });
  if (report.status !== "ok") return { status: report.status };

  let committed = false;
  try {
    const notificationDispatch = await prepareFeedbackCreatedNotificationDispatch(ports, {
      actorName: actor.name,
      actorUserId: actor.id,
      assigneeName: assigneeUser?.name ?? null,
      assigneeUserId: assigneeUser?.id ?? null,
      feedbackId: draft.id,
      teamId,
      title: input.title.trim(),
    });

    const created = await createFeedbackIssue(ports.database, {
      assigneeUserId: assigneeUser?.id ?? null,
      createIntent: input.createIntent,
      stage: input.stage,
      sourceRef: input.sourceRef,
      dueDate: input.dueDate,
      causeCategories: input.causeCategories,
      description: report.report.description,
      draft,
      impact: input.impact,
      notificationDispatch: (id) => notificationDispatch(project ?? projects.find((item) => item.id === id) ?? null),
      priority: input.priority ?? null,
      requestId: input.requestId,
      parentId: input.parentId,
      milestoneId: input.milestoneId,
      projectId: input.projectId === undefined ? undefined : projectId,
      reportAttachments: reportAttachmentsForWrite(report.report.attachments),
      title: input.title,
    }, feedbackWriteActor(actor), ports.userDirectory.listActiveMembers,
      input.milestoneId ? ports.projectDirectory.hasActiveMilestone : undefined);
    if (created.status !== "ok") {
      await deletePreparedReportAttachments(ports, report.report.attachments);
      return created;
    }

    if (created.replayed) {
      await deletePreparedReportAttachments(ports, report.report.attachments);
      return { ...created, issueKey: feedbackIssueKey(created.issueNumber) };
    }
    committed = true;
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      feedbackId: created.feedbackId,
      scope: actor.scope,
      affectsProjects: true,
    });
    const issueKey = feedbackIssueKey(created.issueNumber);
    if (input.sourceRef && input.postBackToChannel) {
      try {
        await ports.chat.postBack(actor.scope, actor.id, input.sourceRef, issueKey);
      } catch {
        return { ...created, issueKey, postBackWarning: "问题已创建，回发原消息所在频道失败。" };
      }
    }
    return { ...created, issueKey };
  } catch (error) {
    if (!committed) {
      await deletePreparedReportAttachments(ports, report.report.attachments);
    }
    throw error;
  }
}

export async function updateFeedbackMetadataCommand(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  input: FeedbackApplicationUpdateMetadataInput,
  actor: FeedbackApplicationActor,
  options?: FeedbackCommandPostCommitOptions,
): Promise<FeedbackEditResult> {
  const nextProjectId = input.projectId === undefined ? undefined : input.projectId?.trim() || null;
  if (nextProjectId && !(await ports.projectDirectory.getById(actor.scope, nextProjectId))) {
    return { status: "invalidProject" };
  }

  const result = await updateFeedbackIssueMetadata(ports.database, {
    causeCategories: input.causeCategories,
    labelChange: input.labelChange,
    expectedVersion: input.expectedVersion,
    feedbackId,
    dueDate: input.dueDate,
    priority: input.priority,
    projectId: nextProjectId,
    milestoneId: input.milestoneId,
    clearMilestoneOnProjectChange: input.clearMilestoneOnProjectChange,
    title: input.title,
  }, feedbackWriteActor(actor), {
    hasActiveMilestone: input.milestoneId ? ports.projectDirectory.hasActiveMilestone : undefined,
    syncFeedbackTargetTitle: (database, titleInput) => ports.discussion.syncTargetTitle({
      feedbackId: titleInput.feedbackId,
      scope: { storageScopeId: titleInput.teamId },
      title: titleInput.title,
      updatedAt: titleInput.updatedAt,
    }, database),
  });

  if (result.status === "ok" && result.changed) {
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      feedbackId,
      scope: actor.scope,
      affectsProjects: Boolean(input.projectId !== undefined || input.milestoneId !== undefined),
    }, options);
  }
  return result;
}

export async function updateFeedbackReportCommand(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  input: FeedbackApplicationUpdateReportInput,
  actor: FeedbackApplicationActor,
  options?: FeedbackCommandPostCommitOptions,
): Promise<FeedbackEditResult | { status: "tooLarge" }> {
  const prepared = input.attachments?.length ? await ports.reportAttachments.prepareReport({
    actorUserId: actor.id,
    feedbackId,
    description: input.description,
    attachments: input.attachments,
    createdAt: new Date().toISOString(),
    uploadMaxBytes: await ports.limits.readReportAttachmentMaxBytes(),
    scope: actor.scope,
  }) : null;
  if (prepared && prepared.status !== "ok") return prepared;
  const attachments = prepared?.report.attachments ?? [];
  let committed = false;
  try {
    const result = await updateFeedbackIssueReport(ports.database, {
      description: prepared?.report.description ?? input.description,
      reportAttachments: reportAttachmentsForWrite(attachments),
      expectedVersion: input.expectedVersion,
      feedbackId,
    }, feedbackWriteActor(actor));
    if (result.status === "ok" && result.changed) {
      committed = true;
      await publishFeedbackChangedAfterCommit(ports, {
        actorUserId: actor.id,
        feedbackId,
        scope: actor.scope,
        affectsProjects: false,
      }, options);
    }
    return result;
  } finally {
    if (!committed && attachments.length) await deletePreparedReportAttachments(ports, attachments);
  }
}

export async function updateFeedbackAssigneeCommand(
  ports: FeedbackServerApplicationPorts,
  feedbackId: string,
  input: FeedbackApplicationUpdateAssigneeInput,
  actor: FeedbackApplicationActor,
  options?: FeedbackCommandPostCommitOptions,
): Promise<FeedbackEditResult> {
  const nextAssignee = input.assigneeUserId
    ? await ports.userDirectory.getActiveMemberById(actor.scope, input.assigneeUserId)
    : null;
  if (input.assigneeUserId && !nextAssignee) return { status: "invalidAssignee" };

  const teamId = storageScopeIdFor(actor.scope);
  const currentFacts = await getFeedbackCommentNotificationFacts(ports.database, feedbackId, teamId);
  if (!currentFacts) return { status: "notFound" };
  const previousAssignee = currentFacts.assigneeUserId
    ? await ports.userDirectory.getActiveMemberById(actor.scope, currentFacts.assigneeUserId)
    : null;
  const notificationDispatch = await prepareFeedbackAssignedNotificationDispatch(ports, {
    actorName: actor.name,
    actorUserId: actor.id,
    createdBy: currentFacts.createdBy,
    feedbackId,
    nextAssigneeName: nextAssignee?.name ?? null,
    nextAssigneeUserId: nextAssignee?.id ?? null,
    previousAssigneeName: previousAssignee?.name ?? null,
    previousAssigneeUserId: currentFacts.assigneeUserId ?? null,
    teamId,
    title: currentFacts.title,
  });

  const result = await updateFeedbackIssueAssignee(ports.database, {
    assigneeUserId: nextAssignee?.id ?? null,
    expectedVersion: input.expectedVersion,
    feedbackId,
    notificationDispatch,
  }, feedbackWriteActor(actor), ports.userDirectory.listActiveMembers);

  if (result.status !== "ok") return result;
  if (result.changed) {
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      feedbackId,
      scope: actor.scope,
      affectsProjects: false,
    }, options);
  }
  return result;
}

export async function publishFeedbackChangedAfterCommit(
  ports: FeedbackServerApplicationPorts,
  input: {
    readonly actorUserId?: string | null;
    readonly feedbackId?: string | null;
    readonly scope: FeedbackScope;
    readonly affectsProjects?: boolean;
    readonly targetUserId?: string | null;
  },
  options?: FeedbackCommandPostCommitOptions,
) {
  if (!options?.suppressRealtime) {
    try {
      await ports.realtime.publishFeedbackChanged(input);
    } catch (error) {
      warnSafely(ports, {
        error: applicationErrorText(error),
        feedbackId: input.feedbackId ?? null,
        storageScopeId: input.scope.storageScopeId,
      }, "Failed to publish feedback read-model invalidation after commit.");
    }
  }
  if (!options?.suppressGitLabWake && !input.targetUserId) {
    ports.onGitLabOutboundQueued?.(input.scope.storageScopeId);
  }
}

export function storageScopeIdFor(scope: FeedbackScope) {
  return scope.storageScopeId.trim();
}

export function feedbackWriteActor(actor: FeedbackApplicationActor, teamId = storageScopeIdFor(actor.scope)) {
  return {
    authLinked: actor.authLinked,
    id: actor.id,
    role: actor.role,
    status: actor.status === "active" ? "active" as const : "inactive" as const,
    teamId,
  };
}

async function deletePreparedReportAttachments(
  ports: FeedbackServerApplicationPorts,
  attachments: readonly FeedbackPreparedReportAttachment[],
) {
  try {
    await ports.reportAttachments.deletePrepared(attachments);
  } catch (error) {
    warnSafely(ports, { error: applicationErrorText(error) }, "Failed to delete uncommitted feedback report attachments.");
  }
}

function warnSafely(ports: FeedbackServerApplicationPorts, data: Record<string, unknown>, message: string) {
  try {
    ports.log.warn(data, message);
  } catch {
    // Logging is observational and must not change an already committed command outcome.
  }
}

function reportAttachmentsForWrite(attachments: readonly FeedbackPreparedReportAttachment[]) {
  return attachments.map((attachment) => ({
    id: attachment.id,
    objectKey: attachment.objectKey,
    fileName: attachment.fileName,
    mimeType: attachment.mimeType,
    fileSize: attachment.fileSize,
    width: attachment.width ?? null,
    height: attachment.height ?? null,
    sourceCommentAttachmentId: null,
  }));
}

function applicationErrorText(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
