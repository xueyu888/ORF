import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import { feedbackAssigneeOptionsFromUsers } from "../contracts/membership";
import type {
  FeedbackCommandResult,
  FeedbackEditResult,
  FeedbackBulkInput,
  FeedbackOrderInput,
  FeedbackInboxFilter,
  FeedbackParentInput,
  FeedbackFollowUpInput,
  FeedbackIssueReadModelData,
  FeedbackReferenceSummary,
  FeedbackSubscriptionMutationMode,
  FeedbackTransitionInput,
} from "../contracts";
import type {
  FeedbackAuthenticatedUser,
  FeedbackRangedContentResponse,
  FeedbackReadModelScope,
  FeedbackReferencePort,
  FeedbackScope,
  FeedbackServerApplicationPorts,
} from "./applicationPorts";
import { bulkEditIssues } from "./commands/bulk";
import { updateIssueParent } from "./commands/subIssues";
import { createIssueTemplates } from "./commands/templates";
import { updateIssueOrder } from "./commands/order";
import { listInbox, readInbox, inboxCounts, snoozeInbox } from "./queries/inbox";
import { createIssueViews } from "./queries/savedViews";
import { removeFeedbackExternalLink } from "./commands/externalLinks";
import { getFeedbackRowsByIdOrKey } from "./queries/rowLoaders";
import { recordFeedbackCommentCreatedActivity } from "./commands/activity";
import {
  createFeedbackCommand,
  feedbackWriteActor,
  publishFeedbackChangedAfterCommit,
  storageScopeIdFor,
  updateFeedbackAssigneeCommand,
  updateFeedbackMetadataCommand,
  updateFeedbackReportCommand,
  type FeedbackApplicationActor,
  type FeedbackApplicationCreateInput,
  type FeedbackApplicationCreateOutcome,
  type FeedbackApplicationRelationInput,
  type FeedbackApplicationRemoveRelationInput,
  type FeedbackApplicationUpdateAssigneeInput,
  type FeedbackApplicationUpdateMetadataInput,
  type FeedbackApplicationUpdateReportInput,
  type FeedbackApplicationViewedInput,
} from "./commands/applicationCoreCommands";
import {
  addFeedbackRelationCommand,
  followUpFeedbackCommand,
  markFeedbackViewedCommand,
  removeFeedbackRelationCommand,
  transitionFeedbackCommand,
} from "./commands/applicationWorkflowCommands";
import { notifyFeedbackCommentCreated } from "./outbox/dispatchCoordinator";
import { getFeedbackSubscriptionMode, setFeedbackSubscriptionMode } from "./outbox/subscriptions";
import {
  queryIssueInsights,
  queryFeedbackAssigneeOptions,
  queryFeedbackDashboardSummary,
  queryFeedbackIssueDetail,
  queryFeedbackIssueList,
  queryFeedbackReportAttachmentContent,
  queryFeedbackSidebarCounts,
  type FeedbackReportAttachmentContentOutcome,
} from "./queries/applicationQueries";
import {
  getFeedbackReferences as getFeedbackReferenceSummaries,
  listFeedbackReferences as listFeedbackReferenceSummaries,
  lockFeedbackCommentTarget,
  resolveFeedbackCommentTarget,
  searchFeedbackReferences as searchFeedbackReferenceSummaries,
} from "./queries/references";
import {
  commitFeedbackImportBatch,
  preflightFeedbackImport,
  type FeedbackImportReferenceMappings,
} from "./transfer";

type FeedbackApplicationImportUpload = {
  readonly body: Buffer;
  readonly fileName: string;
  readonly referenceMappings?: FeedbackImportReferenceMappings;
};

export function createFeedbackServerApplication(ports: FeedbackServerApplicationPorts) {
  return new FeedbackServerApplication(ports);
}

export class FeedbackServerApplication implements FeedbackReferencePort {
  constructor(private readonly ports: FeedbackServerApplicationPorts) {}

  get actor() {
    return this.ports.actor;
  }

  get uploadMaxBytes() {
    return this.ports.limits.uploadMaxBytes;
  }

  getReportAttachmentMaxBytes() {
    return this.ports.limits.readReportAttachmentMaxBytes();
  }

  getIssueList(scope: FeedbackReadModelScope): Promise<FeedbackIssueReadModelData> {
    return queryFeedbackIssueList(this.ports, scope);
  }

  getSidebarCounts(scope: FeedbackScope, viewer: FeedbackAuthenticatedUser) {
    return queryFeedbackSidebarCounts(this.ports, scope, viewer);
  }

  getInbox(scope: FeedbackScope, userId: string, filter: FeedbackInboxFilter) {
    return listInbox(this.ports, scope.storageScopeId, userId, filter);
  }

  getInboxCounts(scope: FeedbackScope, userId: string) {
    return inboxCounts(this.ports, scope.storageScopeId, userId);
  }

  snoozeInbox(scope: FeedbackScope, userId: string, issueId: string, until: string | null) {
    return snoozeInbox(this.ports, scope.storageScopeId, userId, issueId, until);
  }

  updateOrder(feedbackId: string, input: FeedbackOrderInput, actor: FeedbackApplicationActor) {
    return updateIssueOrder(this.ports, feedbackId, input, actor);
  }

  markInboxRead(scope: FeedbackScope, userId: string, issueId?: string) {
    return readInbox(this.ports, scope.storageScopeId, userId, issueId);
  }

  get issueTemplates() {
    return createIssueTemplates(this.ports);
  }

  get issueViews() {
    return createIssueViews(this.ports);
  }

  getIssueInsights(scope: FeedbackReadModelScope, days: 14 | 30) {
    return queryIssueInsights(this.ports, scope, days);
  }

  async resolveIssueId(scope: FeedbackScope, idOrKey: string) {
    const [issue] = await getFeedbackRowsByIdOrKey(this.ports.database, storageScopeIdFor(scope), idOrKey);
    return issue?.id ?? null;
  }

  getDashboardSummary(scope: FeedbackScope) {
    return queryFeedbackDashboardSummary(this.ports, scope);
  }

  getIssueDetail(feedbackId: string, scope: FeedbackReadModelScope): Promise<FeedbackIssueReadModelData | null> {
    return queryFeedbackIssueDetail(this.ports, feedbackId, scope);
  }

  listAssigneeOptions(scope: FeedbackScope) {
    return queryFeedbackAssigneeOptions(this.ports, scope);
  }

  getReferences(scope: FeedbackScope, feedbackIds: readonly string[]): Promise<readonly FeedbackReferenceSummary[]> {
    return getFeedbackReferenceSummaries(this.ports.database, {
      feedbackIds,
      teamId: storageScopeIdFor(scope),
    });
  }

  listReferences(scope: FeedbackScope, limit = 20): Promise<readonly FeedbackReferenceSummary[]> {
    return listFeedbackReferenceSummaries(this.ports.database, {
      limit,
      teamId: storageScopeIdFor(scope),
    });
  }

  searchReferences(scope: FeedbackScope, query: string, limit = 20): Promise<readonly FeedbackReferenceSummary[]> {
    return searchFeedbackReferenceSummaries(this.ports.database, {
      limit,
      query,
      teamId: storageScopeIdFor(scope),
    });
  }

  createFeedback(input: FeedbackApplicationCreateInput, actor: FeedbackApplicationActor): Promise<FeedbackApplicationCreateOutcome> {
    return createFeedbackCommand(this.ports, input, actor);
  }

  bulkEdit(input: FeedbackBulkInput, actor: FeedbackApplicationActor) {
    return bulkEditIssues(this.ports, input, actor);
  }

  async updateParent(feedbackId: string, input: FeedbackParentInput, actor: FeedbackApplicationActor) {
    const result = await updateIssueParent(this.ports.database, feedbackId, input, feedbackWriteActor(actor));
    if (result.status === "ok" && result.changed) {
      await publishFeedbackChangedAfterCommit(this.ports, {
        actorUserId: actor.id,
        feedbackId,
        scope: actor.scope,
        affectsProjects: false,
      });
    }
    return result;
  }

  async removeExternalLink(feedbackId: string, linkId: string, actor: FeedbackApplicationActor) {
    const result = await removeFeedbackExternalLink(this.ports.database, {
      teamId: storageScopeIdFor(actor.scope), feedbackId, linkId, actorUserId: actor.id,
    });
    if (result.deleted) {
      await publishFeedbackChangedAfterCommit(this.ports, {
        actorUserId: actor.id, scope: actor.scope, feedbackId, affectsProjects: false,
      }, { suppressGitLabWake: true });
    }
    return result;
  }

  updateMetadata(feedbackId: string, input: FeedbackApplicationUpdateMetadataInput, actor: FeedbackApplicationActor): Promise<FeedbackEditResult> {
    return updateFeedbackMetadataCommand(this.ports, feedbackId, input, actor);
  }

  updateReport(feedbackId: string, input: FeedbackApplicationUpdateReportInput, actor: FeedbackApplicationActor) {
    return updateFeedbackReportCommand(this.ports, feedbackId, input, actor);
  }

  updateAssignee(feedbackId: string, input: FeedbackApplicationUpdateAssigneeInput, actor: FeedbackApplicationActor): Promise<FeedbackEditResult> {
    return updateFeedbackAssigneeCommand(this.ports, feedbackId, input, actor);
  }

  followUp(feedbackId: string, input: FeedbackFollowUpInput, actor: FeedbackApplicationActor): Promise<FeedbackCommandResult> {
    return followUpFeedbackCommand(this.ports, feedbackId, input, actor);
  }

  transitionFeedback(feedbackId: string, command: FeedbackTransitionInput, actor: FeedbackApplicationActor): Promise<FeedbackCommandResult> {
    return transitionFeedbackCommand(this.ports, feedbackId, command, actor);
  }

  addRelation(feedbackId: string, input: FeedbackApplicationRelationInput, actor: FeedbackApplicationActor): Promise<FeedbackCommandResult> {
    return addFeedbackRelationCommand(this.ports, feedbackId, input, actor);
  }

  removeRelation(
    feedbackId: string,
    relationId: string,
    input: FeedbackApplicationRemoveRelationInput,
    actor: FeedbackApplicationActor,
  ): Promise<FeedbackCommandResult> {
    return removeFeedbackRelationCommand(this.ports, feedbackId, relationId, input, actor);
  }

  markViewed(feedbackId: string, input: FeedbackApplicationViewedInput, actor: FeedbackApplicationActor): Promise<FeedbackCommandResult> {
    return markFeedbackViewedCommand(this.ports, feedbackId, input, actor);
  }

  getSubscription(feedbackId: string, actor: FeedbackApplicationActor) {
    return getFeedbackSubscriptionMode(this.ports.database, feedbackId, {
      id: actor.id,
      teamId: storageScopeIdFor(actor.scope),
    });
  }

  setSubscription(feedbackId: string, mode: FeedbackSubscriptionMutationMode, actor: FeedbackApplicationActor) {
    return setFeedbackSubscriptionMode(this.ports.database, feedbackId, mode, {
      id: actor.id,
      teamId: storageScopeIdFor(actor.scope),
    });
  }

  getReportAttachmentContent(
    attachmentId: string,
    actor: FeedbackApplicationActor,
    options: { readonly disposition?: "attachment" | "inline"; readonly rangeHeader?: string | readonly string[] } = {},
  ): Promise<FeedbackReportAttachmentContentOutcome> {
    return queryFeedbackReportAttachmentContent(this.ports, attachmentId, actor, options);
  }

  sendReportAttachmentRangeNotSatisfiable(reply: unknown, totalContentLength: number) {
    return this.ports.objectStorage.sendByteRangeNotSatisfiable(reply, totalContentLength);
  }

  sendReportAttachmentContent(reply: unknown, response: FeedbackRangedContentResponse) {
    return this.ports.objectStorage.sendRangedContent(reply, response);
  }

  async preflightImport(input: FeedbackApplicationImportUpload, actor: FeedbackApplicationActor) {
    const [users, projects] = await Promise.all([
      this.ports.userDirectory.listScopedUsers(actor.scope),
      this.ports.projectDirectory.list(actor.scope),
    ]);
    const assignees = feedbackAssigneeOptionsFromUsers(users);
    const preflight = await preflightFeedbackImport(this.ports.database, {
      actor: feedbackWriteActor(actor),
      body: input.body,
      fileName: input.fileName,
      knownAssigneeUserIds: new Set(assignees.map((user) => user.id)),
      knownProjectIds: new Set(projects.map((project) => project.id)),
      referenceMappings: input.referenceMappings,
    });
    return { ...preflight, referenceOptions: { assignees, projects } };
  }

  async commitImport(batchId: string, actor: FeedbackApplicationActor) {
    const result = await commitFeedbackImportBatch(this.ports.database, {
      actor: feedbackWriteActor(actor),
      batchId,
    }, this.ports.userDirectory.listActiveMembers);
    if (result.status === "ok" && result.createdFeedbackIds.length > 0) {
      await publishFeedbackChangedAfterCommit(this.ports, {
        actorUserId: actor.id,
        scope: actor.scope,
        affectsProjects: true,
      });
    }
    return result;
  }

  recordCommentCreated(input: {
    readonly actorUserId: string;
    readonly commentMessageId: string;
    readonly feedbackId: string;
    readonly teamId: string;
    readonly unitOfWork: OrfUnitOfWorkToken;
  }) {
    return this.ports.unitOfWork.use(input.unitOfWork, (database) =>
      recordFeedbackCommentCreatedActivity(database, {
        actorUserId: input.actorUserId,
        commentMessageId: input.commentMessageId,
        feedbackId: input.feedbackId,
        teamId: input.teamId,
      }));
  }

  async isActiveMember(storageScopeId: string, userId: string) {
    return Boolean(await this.ports.userDirectory.getActiveMemberById({ storageScopeId }, userId));
  }

  resolveCommentTarget(feedbackId: string) {
    return resolveFeedbackCommentTarget(this.ports.database, feedbackId);
  }

  lockCommentTarget(unitOfWork: OrfUnitOfWorkToken, feedbackId: string) {
    return this.ports.unitOfWork.use(unitOfWork, (database) => lockFeedbackCommentTarget(database, feedbackId));
  }

  notifyCommentCreated(input: {
    readonly activityEventId: string;
    readonly actorName: string;
    readonly actorUserId: string;
    readonly attachments: readonly {
      readonly fileName: string;
      readonly id: string;
      readonly mimeType: string;
      readonly previewKind?: string | null;
    }[];
    readonly body: string;
    readonly commentMessageId: string;
    readonly commentThreadId: string;
    readonly excludedUserIds: readonly string[];
    readonly feedbackId: string;
    readonly teamId: string;
    readonly title: string;
  }) {
    return notifyFeedbackCommentCreated(this.ports, input);
  }
}
