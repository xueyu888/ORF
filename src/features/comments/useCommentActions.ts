import { useMemo } from "react";
import {
  addComment,
  deleteCommentMessage,
  getCommentMentionableUsers,
  updateCommentMessage,
  updateCommentThreadStatus,
  uploadCommentAttachment,
  type CommentInput,
  type CommentMutationResponse,
} from "../../state/api/commentApi";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../../state/authSessionGuard";
import type { CommentStatus, CommentTargetType, CommentThread } from "../../types/orf";
import { commentMutationFailureMessage } from "./commentMutationFailureMessage";

interface CommentActionOptions {
  applyCommentThread?: (commentThread: CommentThread) => void;
  applyRemovedCommentThread?: (threadId: string) => void;
  notify: (message: string) => void;
  onFailed?: () => Promise<void> | void;
}

async function loadCommentMentionableUsers(input: { targetId: string; targetType: CommentTargetType }) {
  const session = getActiveAuthSessionSnapshot();
  const response = await getCommentMentionableUsers(input);
  return isAuthSessionSnapshotCurrent(session) ? response.users : [];
}

export function useCommentActions({
  applyCommentThread,
  applyRemovedCommentThread,
  notify,
  onFailed,
}: CommentActionOptions) {
  return useMemo(() => {
    async function mutate(request: () => Promise<CommentMutationResponse>, success: string, failure: string, deletedFrom?: string) {
      const session = getActiveAuthSessionSnapshot();
      let response: CommentMutationResponse;
      try {
        response = await request();
      } catch (error) {
        if (isAuthSessionSnapshotCurrent(session)) {
          notify(commentMutationFailureMessage(error, failure));
          void Promise.resolve(onFailed?.()).catch((refreshError) => {
            if (isAuthSessionSnapshotCurrent(session)) notify(commentMutationFailureMessage(refreshError, "评论刷新失败"));
          });
        }
        return false;
      }
      if (!isAuthSessionSnapshotCurrent(session)) return false;
      if (response.commentThread) applyCommentThread?.(response.commentThread);
      else if (deletedFrom) applyRemovedCommentThread?.(deletedFrom);
      notify(success);
      return true;
    }

    return {
      addComment: (input: CommentInput) => mutate(() => addComment(input), "评论已添加", "评论添加失败"),
      loadCommentMentionableUsers,
      async uploadCommentAttachment(input: { file: File; targetId: string; targetType: CommentTargetType }) {
        const session = getActiveAuthSessionSnapshot();
        try {
          const { attachment, markdown } = await uploadCommentAttachment(input);
          return isAuthSessionSnapshotCurrent(session) ? { attachment, markdown } : null;
        } catch (error) {
          if (isAuthSessionSnapshotCurrent(session)) notify(commentMutationFailureMessage(error, "附件上传失败"));
          return null;
        }
      },
      updateCommentThreadStatus: (threadId: string, status: CommentStatus) => mutate(
        () => updateCommentThreadStatus(threadId, status),
        status === "resolved" ? "评论已解决" : "评论已重新打开",
        "评论状态更新失败",
      ),
      updateCommentMessage: (threadId: string, messageId: string, body: string, expectedBody?: string) => mutate(
        () => updateCommentMessage(threadId, messageId, body, expectedBody),
        "评论已更新",
        "评论更新失败",
      ),
      deleteCommentMessage: (threadId: string, messageId: string) => mutate(
        () => deleteCommentMessage(threadId, messageId),
        "评论已删除",
        "评论删除失败",
        threadId,
      ),
    };
  }, [applyCommentThread, applyRemovedCommentThread, notify, onFailed]);
}
