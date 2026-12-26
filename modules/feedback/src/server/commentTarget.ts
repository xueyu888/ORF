import { feedbackCommentPath, feedbackIssuePath } from "../contracts";
import type {
  CommentTargetActor,
  CommentTargetAdapter,
} from "@orf/module-protocol";
import type { FeedbackServerApplication } from "./application";

export type FeedbackCommentTargetAdapterContribution = CommentTargetAdapter<"feedback", "feedback">;

export function createFeedbackCommentTargetAdapter(application: FeedbackServerApplication): FeedbackCommentTargetAdapterContribution {
  return {
    protocolVersion: 1,
    type: "feedback",
    invalidationModel: "feedback",
    attachmentMaxBytes: () => application.getReportAttachmentMaxBytes(),
    async resolve(targetId) {
      const target = await application.resolveCommentTarget(targetId);
      return target
        ? {
            readOnly: target.readOnly,
            storageScopeId: target.storageScopeId,
            targetId: target.feedbackId,
            targetType: "feedback",
            title: target.title,
          }
        : null;
    },
    async canComment(actor, target) {
      if (!actorCanUseScopedFeedbackTarget(actor, target.storageScopeId)) return "notFound";
      if (target.readOnly) return "forbidden";
      return await application.isActiveMember(target.storageScopeId, actor.id) ? "allowed" : "forbidden";
    },
    async canRead(actor, target) {
      return actorCanUseScopedFeedbackTarget(actor, target.storageScopeId) ? "allowed" : "notFound";
    },
    href(targetId, commentId) {
      const feedbackId = targetId.trim();
      return commentId?.trim()
        ? feedbackCommentPath({ commentMessageId: commentId.trim(), feedbackId })
        : feedbackIssuePath(feedbackId);
    },
    lockForComment(unitOfWork, target) {
      return application.lockCommentTarget(unitOfWork, target.targetId);
    },
    async onMessageCommitted(event, unitOfWork) {
      const result = await application.recordCommentCreated({
        actorUserId: event.actor.id,
        commentMessageId: event.commentMessageId,
        feedbackId: event.target.targetId,
        teamId: event.target.storageScopeId,
        unitOfWork,
      });
      return { feedbackActivityEventId: result.activityEventId };
    },
    afterMessageCommitted(event, result) {
      const activityEventId = result?.feedbackActivityEventId?.trim();
      if (!activityEventId) return Promise.resolve();
      return application.notifyCommentCreated({
        activityEventId,
        actorName: event.actor.name,
        actorUserId: event.actor.id,
        attachments: event.attachments,
        body: event.body,
        commentMessageId: event.commentMessageId,
        commentThreadId: event.commentThreadId,
        excludedUserIds: [
          event.actor.id,
          ...event.mentionedUserIds,
          event.replyRecipientUserId ?? null,
        ].filter((userId): userId is string => Boolean(userId)),
        feedbackId: event.target.targetId,
        teamId: event.target.storageScopeId,
        title: event.target.title,
      });
    },
  };
}

function actorCanUseScopedFeedbackTarget(actor: CommentTargetActor, storageScopeId: string) {
  const actorStorageScopeId = actor.scope?.storageScopeId.trim() ?? "";
  return Boolean(storageScopeId) && (!actorStorageScopeId || actorStorageScopeId === storageScopeId);
}
