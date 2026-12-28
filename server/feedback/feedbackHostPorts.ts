import { resolveChatIssueSource, sendChatMessage } from "../modules/chat";
import { findProject, listProjectsWithMilestones, hasActiveMilestone } from "../modules/projects";
import type { FastifyReply, FastifyRequest } from "fastify";
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { isActiveFeedbackHuman } from "@orf/feedback-module/contracts";
import type { createExternalLinkCommands, registerFeedbackServerModule } from "@orf/feedback-module/server";
import { replaceEffectiveOrfAttachmentReferences } from "@orf/rich-text";
import { buildCommentNotificationContent } from "../notifications/notificationEventModel";
import { requireUserScopeContext } from "../auth/accessPolicy";
import { db } from "../db/client";
import {
  commentMessages,
  commentThreads,
  teamMembers,
  users,
} from "../db/schema";
import { env } from "../env";
import {
  commitCommentTargetMutation,
  deleteStoredCommentAttachmentObjects,
  listCommentThreads,
  prepareCommentAttachmentStream,
  type PreparedCommentAttachment,
} from "../modules/comments";
import { runtimeScope, runtimeScopeStorageId } from "../repositories/runtimeScope";
import { getScopedUsers } from "../repositories/userRepository";
import { publishOrfDataInvalidation } from "../realtime/orfReadModelInvalidations";
import { byteRangeContentLength, parseByteRangeHeader, resolveByteRangeSelection } from "../http/byteRange";
import { sendByteRangeNotSatisfiable, sendRangedContent } from "../http/rangedContentResponse";
import { objectStorage } from "../storage/objectStorage";
import { readFeedbackSettings } from "../settings/feedbackSettings";
import { feedbackNotificationPort } from "./feedbackNotificationPort";
import { listTargetReceipts, markNotificationReceiptsReadByEventIds } from "../modules/notifications";
import { resolveUnitOfWork, withDrizzleAndPgTransaction } from "../db/unitOfWork";
import { getGitLabRepoBinding, getGitLabRepoBindings } from "../integrations/gitlab/repositories";

export type FeedbackExternalLinkCommands = ReturnType<typeof createExternalLinkCommands>;

type FeedbackRequiredPorts = Parameters<typeof registerFeedbackServerModule>[0]["ports"];
type FeedbackScope = { readonly storageScopeId: string };
type FeedbackReportAttachmentPort = FeedbackRequiredPorts["reportAttachments"];

async function activeFeedbackMembers(
  scope: FeedbackScope,
  userIds?: readonly string[],
  transaction?: Pick<NodePgDatabase<any>, "select">,
) {
  if (userIds?.length === 0) return [];
  const query = (transaction ?? db)
    .select({
      authLinked: isNotNull(users.oryIdentityId).mapWith(Boolean),
      id: users.id,
      name: users.name,
      role: teamMembers.role,
      status: users.status,
      teamId: teamMembers.teamId,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(
      eq(teamMembers.teamId, scope.storageScopeId),
      userIds ? inArray(sql<string>`${users.id}::text`, [...userIds]) : undefined,
    ));
  const rows = transaction ? await query.for("share") : await query;
  return rows.filter(isActiveFeedbackHuman).map((member) => ({
    ...member,
    role: member.role === "admin" ? "admin" as const : "member" as const,
  }));
}

export function createOrfFeedbackPorts(input: {
  readonly dailyDigest: FeedbackRequiredPorts["dailyDigest"];
  readonly log: FeedbackRequiredPorts["log"];
  readonly onGitLabOutboundQueued?: (teamId: string) => void;
  readonly startBackgroundJobs: boolean;
}): FeedbackRequiredPorts {
  return {
    actor: {
      async requireUserScopeContext(request, reply) {
        const context = await requireUserScopeContext(request as FastifyRequest, reply as FastifyReply);
        if (!context) return null;
        const scope = feedbackScopeFromRuntimeScope(context.scope);
        const [user] = await activeFeedbackMembers(scope, [context.user.id]);
        if (!user) {
          (reply as FastifyReply).code(403).send({ error: "仅本团队已启用且绑定登录身份的成员可操作反馈" });
          return null;
        }
        return { scope, user };
      },
    },
    onGitLabOutboundQueued: input.onGitLabOutboundQueued,
    getGitLabRepoBinding,
    getGitLabRepoBindings,
    receipts: {
      list: (teamId, userId, targetId, options) => listTargetReceipts({
        teamId,
        userId,
        targetType: "feedback",
        targetId,
        activityMetadataKey: "feedbackActivityId",
        unreadOnly: options?.unreadOnly,
        limit: options?.limit,
      }),
      async markRead(input, advance) {
        const updated = await withDrizzleAndPgTransaction(async ({ client, token }) => {
          const count = await markNotificationReceiptsReadByEventIds(client, input);
          await advance(token);
          return count;
        });
        if (updated) publishOrfDataInvalidation({
          teamId: input.teamId,
          targetUserId: input.userId,
          actorUserId: input.userId,
          models: ["notifications", "feedback"],
          reason: "notification.changed",
        });
        return updated;
      },
    },
    chat: {
      async readSource(scope, userId, source) {
        return Boolean(await resolveChatIssueSource(scope.storageScopeId, userId, source));
      },
      async postBack(scope, userId, source, issueKey) {
        const context = await resolveChatIssueSource(scope.storageScopeId, userId, source);
        if (!context) throw new Error("Source message is no longer available");
        const result = await sendChatMessage({
          channelId: source.channelId,
          body: issueKey,
          rootMessageId: context.rootMessageId,
          parentMessageId: context.rootMessageId ? source.messageId : null,
        }, context.actor);
        if (result.status !== "ok") throw new Error("Unable to post the issue reference");
      },
    },
    backgroundJobs: {
      enabled: input.startBackgroundJobs,
    },
    database: db,
    dailyDigest: input.dailyDigest,
    discussion: feedbackDiscussionPort,
    limits: {
      async readReportAttachmentMaxBytes() {
        return (await readFeedbackSettings()).attachmentMaxBytes;
      },
      uploadMaxBytes: env.OBJECT_STORAGE_UPLOAD_MAX_BYTES,
    },
    log: input.log,
    notificationContent: {
      buildCommentContent(input) {
        return buildCommentNotificationContent(input as Parameters<typeof buildCommentNotificationContent>[0]);
      },
    },
    notificationDispatch: {
      publish: feedbackNotificationPort,
    },
    objectStorage: {
      async getRangedObject(objectKey, options) {
        const byteRange = resolveByteRangeSelection(
          parseByteRangeHeader(options.rangeHeader),
          options.totalContentLength,
        );
        if (byteRange.status === "unsatisfiable") {
          return { status: "rangeNotSatisfiable", totalContentLength: byteRange.totalLength };
        }
        const range = byteRange.status === "satisfiable" ? byteRange.range : undefined;
        const stored = await objectStorage.getObject(objectKey, { byteRange: range });
        if (!stored) return { status: "notFound" };
        return {
          status: "ok",
          body: stored.body,
          contentLength: range ? byteRangeContentLength(range) : stored.contentLength ?? options.totalContentLength,
          contentType: stored.contentType,
          range,
        };
      },
      sendByteRangeNotSatisfiable(reply, totalContentLength) {
        return sendByteRangeNotSatisfiable(reply as FastifyReply, totalContentLength);
      },
      sendRangedContent(reply, response) {
        return sendRangedContent(reply as FastifyReply, response);
      },
    },
    projectDirectory: {
      getById: (scope, projectId, database) => findProject(runtimeScope(scope.storageScopeId), projectId, database),
      hasActiveMilestone,
      list: (scope) => listProjectsWithMilestones(runtimeScope(scope.storageScopeId)),
    },
    realtime: {
      publishFeedbackChanged(event) {
        const target = event.feedbackId ? { id: event.feedbackId, type: "feedback" as const } : undefined;
        publishOrfDataInvalidation({
          actorUserId: event.actorUserId ?? undefined,
          targetUserId: event.targetUserId ?? undefined,
          models: event.affectsProjects && !event.targetUserId ? ["feedback", "projects"] : ["feedback"],
          reason: "feedback.changed",
          target,
          teamId: event.scope.storageScopeId,
        });
      },
    },
    reportAttachments: feedbackReportAttachmentPort,
    unitOfWork: {
      async use(token, operation) {
        return operation(resolveUnitOfWork(token));
      },
    },
    userDirectory: {
      listActiveMembers(scope, database, userIds) {
        return activeFeedbackMembers(scope, userIds, database);
      },
      async getActiveAdminUserIds(scope) {
        const members = await activeFeedbackMembers(scope);
        return members.filter((member) => member.role === "admin").map((member) => member.id);
      },
      async getActiveMemberUserIdsByIds(scope, userIds) {
        const members = await activeFeedbackMembers(scope, userIds);
        return members.map((member) => member.id);
      },
      async getActiveMemberById(scope, userId) {
        const normalizedUserId = userId.trim();
        if (!normalizedUserId) return null;
        const [member] = await activeFeedbackMembers(scope, [normalizedUserId]);
        return member ? { id: member.id, name: member.name } : null;
      },
      listScopedUsers(scope) {
        return getScopedUsers(runtimeScope(scope.storageScopeId));
      },
    },
  };
}

const feedbackDiscussionPort: FeedbackRequiredPorts["discussion"] = {
  async commitFollowUp(input, commit) {
    let receipt: Awaited<ReturnType<typeof commit>> | undefined;
    const result = await commitCommentTargetMutation({
      body: input.body ?? "",
      parentMessageId: input.parentMessageId,
      replyToMessageId: input.replyToMessageId,
      targetId: input.feedbackId,
      targetTitle: input.title,
      targetType: "feedback",
    }, {
      id: input.actor.id,
      name: input.actor.name,
      role: input.actor.role,
      scope: runtimeScope(input.actor.scope.storageScopeId),
    }, {
      async commit(context) {
        receipt = await commit(context);
        return receipt;
      },
      invalidationReason: "feedback.changed",
      additionalModels: [],
    });
    if (result.status !== "ok") return result;
    if (!receipt) throw new Error("Missing feedback follow-up receipt");
    return receipt;
  },
  async getCommentSummaries(scope, feedbackIds) {
    if (feedbackIds.length === 0) return [];
    const rows = await db
      .select({
        commentCount: sql<number>`count(${commentMessages.id})::int`,
        feedbackId: commentThreads.targetId,
        updatedAt: sql<string | null>`max(${commentThreads.updatedAt})`,
      })
      .from(commentThreads)
      .leftJoin(commentMessages, eq(commentMessages.threadId, commentThreads.id))
      .where(and(
        eq(commentThreads.teamId, scope.storageScopeId),
        eq(commentThreads.targetType, "feedback"),
        sql`${commentThreads.targetId} = any(${sql.param([...feedbackIds])}::text[])`,
      ))
      .groupBy(commentThreads.targetId);

    return rows.map((row) => ({
      commentCount: Number(row.commentCount) || 0,
      feedbackId: row.feedbackId,
      updatedAt: row.updatedAt ?? null,
    }));
  },
  getThreads(scope, feedbackIds) {
    return listCommentThreads({ teamId: scope.storageScopeId, targetTypes: ["feedback"], targetIds: feedbackIds });
  },
  async syncTargetTitle(input, database) {
    const client = database as Pick<NodePgDatabase<any>, "update">;
    await client
      .update(commentThreads)
      .set({ targetTitle: input.title, updatedAt: input.updatedAt })
      .where(and(
        eq(commentThreads.teamId, input.scope.storageScopeId),
        eq(commentThreads.targetType, "feedback"),
        eq(commentThreads.targetId, input.feedbackId),
      ));
  },
};

const feedbackReportAttachmentPort: FeedbackReportAttachmentPort = {
  deletePrepared(attachments) {
    return deleteStoredCommentAttachmentObjects(attachments.map((attachment) => ({ objectKey: attachment.objectKey })));
  },
  async prepareReport(input) {
    const preparedUploads: Array<{ clientId: string; prepared: PreparedCommentAttachment }> = [];
    let remainingBytes = input.uploadMaxBytes;
    for (const attachment of input.attachments) {
      const prepared = await prepareCommentAttachmentStream({
        body: attachment.body,
        createdAt: input.createdAt,
        createdBy: input.actorUserId,
        fileName: attachment.fileName,
        maxBytes: remainingBytes,
        messageId: null,
        mimeType: attachment.mimeType,
        storageScopeId: input.scope.storageScopeId,
        targetId: input.feedbackId,
        targetType: "feedback",
      });
      if (prepared.status !== "ok") {
        await deleteStoredCommentAttachmentObjects(preparedUploads.map((upload) => upload.prepared.row));
        return { status: prepared.status };
      }
      remainingBytes -= prepared.prepared.row.fileSize;
      preparedUploads.push({ clientId: attachment.clientId, prepared: prepared.prepared });
    }

    const report = buildReportDescription({ description: input.description, uploads: preparedUploads });
    if (report.status !== "ok") {
      await deleteStoredCommentAttachmentObjects(preparedUploads.map((upload) => upload.prepared.row));
      return { status: "invalid" };
    }

    return {
      status: "ok",
      report: {
        description: report.description,
        attachments: preparedUploads.map(({ prepared: { row, markdown } }) => ({
          fileName: row.fileName,
          fileSize: row.fileSize,
          height: row.height ?? null,
          id: row.id,
          markdown,
          mimeType: row.mimeType,
          objectKey: row.objectKey,
          width: row.width ?? null,
        })),
      },
    };
  },
};

function feedbackScopeFromRuntimeScope(scope: Parameters<typeof runtimeScopeStorageId>[0]): FeedbackScope {
  return { storageScopeId: runtimeScopeStorageId(scope) };
}

function buildReportDescription(input: { description: string; uploads: Array<{ clientId: string; prepared: PreparedCommentAttachment }> }) {
  const uploadsByClientId = new Map(input.uploads.map((upload) => [upload.clientId, upload.prepared]));
  const usedClientIds = new Set<string>();
  const missingClientIds = new Set<string>();
  const replaced = replaceEffectiveOrfAttachmentReferences(input.description, (reference, token) => {
    if (reference.kind !== "pending") return token;
    const upload = uploadsByClientId.get(reference.pendingAttachmentId);
    if (!upload) {
      missingClientIds.add(reference.pendingAttachmentId);
      return "";
    }

    usedClientIds.add(reference.pendingAttachmentId);
    return upload.markdown;
  });
  if (missingClientIds.size > 0) return { status: "invalid" as const };

  const unreferencedMarkdown = input.uploads
    .filter((upload) => !usedClientIds.has(upload.clientId))
    .map((upload) => upload.prepared.markdown);
  const description = [replaced.trim(), ...unreferencedMarkdown].filter(Boolean).join("\n\n").trim();
  return { status: "ok" as const, description };
}
