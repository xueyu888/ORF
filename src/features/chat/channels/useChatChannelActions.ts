import { useCallback, type Dispatch, type SetStateAction } from "react";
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
import { currentMembership, reconcileChatThread } from "../feed/chatModels";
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
    const authSession = getActiveAuthSessionSnapshot();
    const response = await setChatThreadFollowRequest(thread.rootMessage.id, following);
    if (!isAuthSessionSnapshotCurrent(authSession)) return;
    if (response.channel) applyChannel(response.channel);
    setThread((current) => reconcileChatThread(current, response.thread));
    reconcileThreadFollow(thread.rootMessage.id, response.thread.following);
    await refreshChatUnreadSummary();
  }, [applyChannel, reconcileThreadFollow, refreshChatUnreadSummary, setThread, thread]);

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
