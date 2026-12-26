import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import type { NavigateFunction } from "react-router-dom";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../../../state/authSessionGuard";
import {
  addChatChannelMembersRequest,
  archiveChatChannelRequest,
  createChatChannel,
  openChatConversation,
  removeChatChannelMemberRequest,
  setChatThreadFollowRequest,
  updateChatChannelRequest,
} from "../../../state/apiClient";
import type { ChatChannel, ChatThread } from "../../../types/orf";
import {
  acknowledgeConfirmedSessionMessages,
  beginChatMessageSyncRequest,
  broadcastChatAuthoritativeMessages,
  collectChatMessageProtectedFields,
  collectProtectedThreadReplies,
  finishChatMessageSyncRequest,
  observeChatAuthoritativeMessages,
  recordChatThreadFollow,
} from "../feed/chatMessageSyncTracker";
import { chatThreadSessionPendingReplies } from "../feed/chatFeedSessionCache";
import { currentMembership, mergeThreadCandidateMessages, reconcileChatThread } from "../feed/chatModels";
import type { ChannelModal } from "./ChatDialogs";

type CreateChatChannelInput = Parameters<Parameters<typeof ChannelModal>[0]["onCreate"]>[0];
type UpdateChatChannelInput = Parameters<typeof updateChatChannelRequest>[1];

export function useChatChannelActions({
  activeChannel,
  applyChannel,
  closeChannelModal,
  closeConversationModal,
  currentUserId,
  navigate,
  notify,
  reconcileThreadFollow,
  refreshChatUnreadSummary,
  rightPanelChannel,
  setChannels,
  setThread,
  thread,
}: {
  activeChannel: ChatChannel | null;
  applyChannel: (channel: ChatChannel) => void;
  closeChannelModal: () => void;
  closeConversationModal: () => void;
  currentUserId?: string;
  navigate: NavigateFunction;
  notify: (message: string) => void;
  reconcileThreadFollow: (rootMessageId: string, following: boolean) => void;
  refreshChatUnreadSummary: () => Promise<unknown>;
  rightPanelChannel: ChatChannel | null;
  setChannels: Dispatch<SetStateAction<ChatChannel[]>>;
  setThread: Dispatch<SetStateAction<ChatThread | null>>;
  thread: ChatThread | null;
}) {
  const myMembership = currentMembership(activeChannel, currentUserId);
  const resolvedRightPanelChannel = rightPanelChannel ?? activeChannel;
  const threadFollowRequestIdRef = useRef<Map<string, number>>(new Map());
  const threadFollowSyncSeqRef = useRef<Map<string, number>>(new Map());
  const threadFollowSeqRef = useRef(0);

  useEffect(() => () => {
    threadFollowSeqRef.current += 1;
    threadFollowRequestIdRef.current.clear();
    for (const syncSeq of threadFollowSyncSeqRef.current.values()) {
      finishChatMessageSyncRequest(syncSeq);
    }
    threadFollowSyncSeqRef.current.clear();
  }, []);

  const handleOpenConversation = useCallback(async (userIds: string[]) => {
    try {
      const response = await openChatConversation(userIds);
      applyChannel(response.channel);
      navigate(`/chat/${encodeURIComponent(response.channel.id)}`);
      closeConversationModal();
    } catch (error) {
      notify(error instanceof Error ? error.message : "打开私聊失败");
      throw error;
    }
  }, [applyChannel, closeConversationModal, navigate, notify]);

  const handleCreateChannel = useCallback(async (input: CreateChatChannelInput) => {
    const response = await createChatChannel(input);
    applyChannel(response.channel);
    navigate(`/chat/${encodeURIComponent(response.channel.id)}`);
    closeChannelModal();
  }, [applyChannel, closeChannelModal, navigate]);

  const handleArchiveActiveChannel = useCallback(async () => {
    if (!activeChannel) return;
    await archiveChatChannelRequest(activeChannel.id);
    setChannels((items) => items.filter((channel) => channel.id !== activeChannel.id));
    navigate("/chat", { replace: true });
  }, [activeChannel, navigate, setChannels]);

  const handleToggleActiveFavorite = useCallback(async () => {
    if (!activeChannel) return;
    const response = await updateChatChannelRequest(activeChannel.id, { favorite: !myMembership?.favorite });
    applyChannel(response.channel);
  }, [activeChannel, applyChannel, myMembership?.favorite]);

  const handleToggleActiveMuted = useCallback(async () => {
    if (!activeChannel) return;
    const response = await updateChatChannelRequest(activeChannel.id, { muted: !myMembership?.muted });
    applyChannel(response.channel);
  }, [activeChannel, applyChannel, myMembership?.muted]);

  const handleAddRightPanelMembers = useCallback(async (userIds: string[]) => {
    if (!resolvedRightPanelChannel) return;
    try {
      const response = await addChatChannelMembersRequest(resolvedRightPanelChannel.id, userIds);
      applyChannel(response.channel);
    } catch (error) {
      notify(error instanceof Error ? error.message : "添加成员失败");
      throw error;
    }
  }, [applyChannel, notify, resolvedRightPanelChannel]);

  const handleRemoveRightPanelMember = useCallback(async (userId: string) => {
    if (!resolvedRightPanelChannel) return;
    try {
      const response = await removeChatChannelMemberRequest(resolvedRightPanelChannel.id, userId);
      if (response.channel) applyChannel(response.channel);
    } catch (error) {
      notify(error instanceof Error ? error.message : "移除成员失败");
      throw error;
    }
  }, [applyChannel, notify, resolvedRightPanelChannel]);

  const handleUpdateRightPanelChannel = useCallback(async (input: UpdateChatChannelInput) => {
    if (!resolvedRightPanelChannel) return;
    const response = await updateChatChannelRequest(resolvedRightPanelChannel.id, input);
    applyChannel(response.channel);
  }, [applyChannel, resolvedRightPanelChannel]);

  const handleToggleThreadFollow = useCallback(async (following: boolean) => {
    if (!thread) return;
    const targetRootMessageId = thread.rootMessage.id;
    const authSession = getActiveAuthSessionSnapshot();
    const requestId = threadFollowSeqRef.current + 1;
    threadFollowSeqRef.current = requestId;
    threadFollowRequestIdRef.current.set(targetRootMessageId, requestId);
    const previousSyncSeq = threadFollowSyncSeqRef.current.get(targetRootMessageId);
    if (previousSyncSeq !== undefined) {
      finishChatMessageSyncRequest(previousSyncSeq);
    }
    const requestSeq = beginChatMessageSyncRequest();
    threadFollowSyncSeqRef.current.set(targetRootMessageId, requestSeq);
    try {
      const response = await setChatThreadFollowRequest(targetRootMessageId, following);
      if (!isAuthSessionSnapshotCurrent(authSession)) return;
      const threadMessages = [response.thread.rootMessage, ...response.thread.replies];
      acknowledgeConfirmedSessionMessages(threadMessages, requestSeq, { actorUserId: currentUserId });
      if (threadFollowRequestIdRef.current.get(targetRootMessageId) !== requestId) {
        return;
      }
      const protectedConfirmedReplies = collectProtectedThreadReplies(targetRootMessageId, requestSeq);
      const candidateMessages = mergeThreadCandidateMessages(threadMessages, protectedConfirmedReplies);
      const { protectedFieldsByMessageId } = collectChatMessageProtectedFields(candidateMessages, requestSeq, {
        actorUserId: currentUserId,
      });
      observeChatAuthoritativeMessages(threadMessages, requestSeq);
      recordChatThreadFollow(targetRootMessageId, response.thread.following);
      if (response.channel) applyChannel(response.channel);
      const pendingReplies = chatThreadSessionPendingReplies().get(targetRootMessageId) ?? [];
      setThread((current) => (
        current?.rootMessage.id === targetRootMessageId
          ? reconcileChatThread(current, response.thread, {
              actorUserId: currentUserId,
              pendingReplies,
              protectedConfirmedReplies,
              protectedFieldsByMessageId,
            })
          : current
      ));
      reconcileThreadFollow(targetRootMessageId, response.thread.following);
      broadcastChatAuthoritativeMessages(threadMessages, "thread", {
        actorUserId: currentUserId,
        protectedFieldsByMessageId,
      });
    } finally {
      finishChatMessageSyncRequest(requestSeq);
      if (threadFollowSyncSeqRef.current.get(targetRootMessageId) === requestSeq) {
        threadFollowSyncSeqRef.current.delete(targetRootMessageId);
      }
      if (threadFollowRequestIdRef.current.get(targetRootMessageId) === requestId) {
        threadFollowRequestIdRef.current.delete(targetRootMessageId);
      }
    }
    await refreshChatUnreadSummary();
  }, [applyChannel, currentUserId, reconcileThreadFollow, refreshChatUnreadSummary, setThread, thread]);

  return {
    handleAddRightPanelMembers,
    handleArchiveActiveChannel,
    handleCreateChannel,
    handleOpenConversation,
    handleRemoveRightPanelMember,
    handleToggleActiveFavorite,
    handleToggleActiveMuted,
    handleToggleThreadFollow,
    handleUpdateRightPanelChannel,
  };
}
