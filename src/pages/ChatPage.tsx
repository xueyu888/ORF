import "../styles/pages/chat.css";
import "../styles/pages/chat-poll.css";
import { clsx } from "clsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router-dom";
import { chatMessageTargetPath } from "../domain/chatNavigation";
import { ChatMainColumn } from "../features/chat/channels/ChatMainColumn";
import {
  ChatPageErrorState,
  ChatPageLoadingState,
  ChatPageOverlays,
} from "../features/chat/channels/ChatPageOverlays";
import { ChatRightPanel } from "../features/chat/channels/ChatRightPanel";
import { ChatSidebar, type ChatSidebarCreateCommand } from "../features/chat/channels/ChatSidebar";
import { useChatBootstrapState } from "../features/chat/channels/useChatBootstrapState";
import { useChatChannelActions } from "../features/chat/channels/useChatChannelActions";
import { useChatChannelDrafts } from "../features/chat/channels/useChatChannelDrafts";
import { useChatLayoutResize } from "../features/chat/channels/useChatLayoutResize";
import { useChatMobileBackGesture } from "../features/chat/channels/useChatMobileBackGesture";
import { useChatKeyboardInset, useChatMobileViewport } from "../features/chat/channels/useChatMobileViewport";
import { useChatPageShortcuts } from "../features/chat/channels/useChatPageShortcuts";
import { useChatPanelState } from "../features/chat/channels/useChatPanelState";
import { readChatLastChannelId } from "../features/chat/feed/chatFeedReadingPosition";
import {
  buildUnreadAnchor,
  hasMainFeedUnread,
  selectChatFeedPrefetchChannelIds,
} from "../features/chat/feed/chatModels";
import {
  projectChannelWithOptimisticRead,
  projectChannelsWithOptimisticRead,
} from "../features/chat/feed/chatReadObserver";
import { useChatFeedState } from "../features/chat/feed/useChatFeedState";
import { useChatMessageActions } from "../features/chat/feed/useChatMessageActions";
import { useChatThreadState } from "../features/chat/feed/useChatThreadState";
import { useChatTypingState } from "../features/chat/feed/useChatTypingState";
import {
  resetChatNativeNotificationViewState,
  setChatNativeNotificationViewState,
} from "../features/chat/notifications/chatNativeNotificationViewState";
import {
  createChatAttachmentPreviewState,
  type ChatAttachmentFilePreviewState,
  type ChatAttachmentPreviewHandler,
} from "../features/chat/preview/chatAttachmentPreview";
import { useChatFloatingImagePreview } from "../features/chat/preview/ChatFloatingImagePreview";
import type {
  ChatDriveResourceLinkTarget,
  ChatDriveResourceSelectionRequest,
} from "../features/chat/references/chatDriveResourceLinks";
import { useChatTextReferences } from "../features/chat/references/chatReferenceCardRegistry";
import { ChatReferenceCacheContext, createChatReferenceCache } from "../features/chat/references/chatReferenceCardProvider";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";
import {
  renderChatSystemMessageBody,
  renderChatSystemReferenceCard,
} from "../features/chat/references/chatSystemReferenceCards";
import { chatRealtimeReconciliationScope } from "../features/chat/sync/chatRealtimeReconciliation";
import { useChatRealtimeEvents } from "../features/chat/sync/useChatRealtimeEvents";
import { useRealtimeReconciliation } from "../features/realtime/useRealtimeReconciliation";
import { useAttentionRealtime, useAuthSession, useUiFeedbackActions } from "../state/OrfProvider";
import {
  SYSTEM_CONVERSATION_DEFINITIONS,
  isSystemConversationId,
  type ChatChannel,
  type ChatMessage,
  type ChatSearchResult,
  type ChatUser,
} from "../types/orf";

const chatFeedPrefetchDelayMs = 250;
const chatLocatedMessageHighlightMs = 3_200;

function mentionableUsersForChannel(channel: ChatChannel | null, users: ChatUser[] | undefined) {
  if (!channel) return [];
  if (channel.systemKind) return [];
  const allUsers = users ?? [];
  if (channel.type === "public") return allUsers;
  const memberIds = new Set(channel.members.map((member) => member.userId));
  return allUsers.filter((user) => memberIds.has(user.id));
}

export function ChatPage() {
  const routeParams = useParams();
  const routeSystemConversationId = isSystemConversationId(routeParams.systemConversationId)
    ? routeParams.systemConversationId
    : null;
  const routeChannelId = routeSystemConversationId ? undefined : routeParams.channelId;
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const {
    appAttentionState,
    chatRealtimeRecoveryState,
    readModelInvalidations,
    refreshChatUnreadSummary,
    refreshNotifications,
  } = useAttentionRealtime();
  const { currentUser } = useAuthSession();
  const { notify } = useUiFeedbackActions();

  const {
    applyChannel,
    bootstrap,
    bootstrapError,
    canManageChannel,
    channels,
    handleOpenUpdateCenter,
    handleRetryBootstrap,
    loading,
    reconcileChannelFromBootstrap,
    refreshBootstrap,
    setChannels,
    usersById,
  } = useChatBootstrapState({
    currentUserId: currentUser?.id,
    notify,
    readModelInvalidations,
  });

  const [channelQuery, setChannelQuery] = useState("");
  const [modal, setModal] = useState<"channel" | "conversation" | null>(null);
  const [channelModalProjectId, setChannelModalProjectId] = useState<string | null>(null);
  const [attachmentPreview, setAttachmentPreview] = useState<ChatAttachmentFilePreviewState | null>(null);
  const [driveSelectionRequest, setDriveSelectionRequest] = useState<ChatDriveResourceSelectionRequest | null>(null);
  const [locatedMessageId, setLocatedMessageId] = useState<string | null>(null);
  const [memberSearchFocusSignal, setMemberSearchFocusSignal] = useState(0);
  const chatPageRef = useRef<HTMLDivElement | null>(null);
  const driveSelectionRequestIdRef = useRef(0);
  const locatedMessageTimerRef = useRef<number | null>(null);

  const { openImagePreview } = useChatFloatingImagePreview();
  const openAttachmentPreview = useCallback<ChatAttachmentPreviewHandler>((attachment, messageAttachments) => {
    const preview = createChatAttachmentPreviewState(messageAttachments, attachment);
    if (preview.kind === "image") {
      openImagePreview(preview);
      return;
    }
    setAttachmentPreview(preview);
    // A card unmounting later must never close a newer preview.
    return () => setAttachmentPreview((current) => current === preview ? null : current);
  }, [openImagePreview]);

  const mobileViewport = useChatMobileViewport();
  useChatKeyboardInset(chatPageRef, mobileViewport && !loading && Boolean(bootstrap));
  const routeSystemChannel = routeSystemConversationId
    ? channels.find((channel) => channel.systemKind === SYSTEM_CONVERSATION_DEFINITIONS[routeSystemConversationId].stream) ?? null
    : null;
  const routeChannel = routeChannelId ? channels.find((channel) => channel.id === routeChannelId) ?? null : null;
  const activeChannel = routeSystemConversationId ? routeSystemChannel : routeChannel;
  const focusMessageId = searchParams.get("message");
  const requestedThreadRootMessageId = searchParams.get("thread");
  const activeMentionableUsers = useMemo(
    () => mentionableUsersForChannel(activeChannel, bootstrap?.users),
    [activeChannel, bootstrap?.users],
  );
  const canManageActiveChannel = activeChannel?.systemKind ? false : canManageChannel(activeChannel);

  const {
    draftChannelIds,
    draftClearSignalsByChannelId,
    handleClearChannelDrafts,
    handleDraftStateChange,
  } = useChatChannelDrafts({ channels, notify });
  const activeChannelHasDraft = activeChannel ? draftChannelIds.has(activeChannel.id) : false;

  const { applyTypingEvent, publishTyping, typingByUser } = useChatTypingState({
    activeChannelId: activeChannel?.id,
    currentUserId: currentUser?.id,
  });

  const sidebarCreateCommands = useMemo<ChatSidebarCreateCommand[]>(() => {
    if (!bootstrap?.permissions.canRead) return [];
    const commands: ChatSidebarCreateCommand[] = [];
    if (bootstrap.permissions.canCreatePrivateChannel || bootstrap.permissions.canCreatePublicChannel) {
      commands.push({
        kind: "channel",
        onSelect: () => {
          setChannelModalProjectId(null);
          setModal("channel");
        },
      });
    }
    commands.push({ kind: "conversation", onSelect: () => setModal("conversation") });
    return commands;
  }, [
    bootstrap?.permissions.canCreatePrivateChannel,
    bootstrap?.permissions.canCreatePublicChannel,
    bootstrap?.permissions.canRead,
  ]);

  const {
    activateThreadPanel,
    activePanel,
    applyPanelMessage,
    closePanel,
    collectionLoading,
    collectionResults,
    loadPinnedMessages,
    loadSavedMessages,
    loadThreadSummaries,
    markThreadSummaryViewed,
    openFilesPanel,
    openInfoPanel,
    openSearchPanel,
    reconcileThreadFollow,
    searchLoading,
    searchFocusSignal,
    searchMessages,
    searchPerformed,
    searchQuery,
    searchResults,
    searchScope,
    searchType,
    setSearchQuery,
    setSearchScope,
    setSearchType,
    threadSummaries,
    threadSummariesLoading,
    togglePanel,
  } = useChatPanelState({
    activeChannelId: activeChannel?.id,
    currentUserId: currentUser?.id,
    notify,
  });

  const chatMobileView = !activeChannel ? "list" : activePanel ? "panel" : "channel";
  const { chatPageStyle, rightPanelResize, sidebarResize } = useChatLayoutResize({
    activePanel,
    mobileViewport,
  });

  const handleOpenDriveResourceLink = useCallback((target: ChatDriveResourceLinkTarget) => {
    if (!activeChannel || activeChannel.systemKind) return;
    driveSelectionRequestIdRef.current += 1;
    setDriveSelectionRequest({
      ...target,
      requestId: driveSelectionRequestIdRef.current,
    });
    openFilesPanel();
  }, [activeChannel, openFilesPanel]);

  const handleDriveSelectionRequestHandled = useCallback((requestId: number) => {
    setDriveSelectionRequest((current) => (current?.requestId === requestId ? null : current));
  }, []);

  useEffect(() => {
    if (searchParams.get("create") !== "channel") return;
    if (modal === "channel") return;
    if (!bootstrap?.permissions.canRead) return;
    if (!bootstrap.permissions.canCreatePrivateChannel && !bootstrap.permissions.canCreatePublicChannel) return;
    setChannelModalProjectId(searchParams.get("projectId"));
    setModal("channel");
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete("create");
      next.delete("projectId");
      return next;
    }, { replace: true });
  }, [
    bootstrap?.permissions.canCreatePrivateChannel,
    bootstrap?.permissions.canCreatePublicChannel,
    bootstrap?.permissions.canRead,
    modal,
    searchParams,
    setSearchParams,
  ]);

  useEffect(() => {
    setDriveSelectionRequest(null);
  }, [activeChannel?.id]);

  const refreshChatAttentionReadState = useCallback(async () => {
    await Promise.all([
      refreshChatUnreadSummary(),
      refreshNotifications(),
    ]);
  }, [refreshChatUnreadSummary, refreshNotifications]);

  const handleRequestedMessageUnavailable = useCallback(() => {
    notify("目标消息不可用");
  }, [notify]);

  const consumeRequestedMessage = useCallback((expectedId?: string) => {
    setSearchParams((params) => {
      if (expectedId && params.get("message") !== expectedId) return params;
      params.delete("message");
      params.delete("thread");
      return params;
    }, { replace: true });
  }, [setSearchParams]);

  const isThreadPanelActive = Boolean(activeChannel) && activePanel === "thread";

  const {
    appendThreadReply,
    applyThreadMessage,
    markThreadPendingMessageSendError,
    markThreadPendingMessageSending,
    matchesThreadTarget,
    openThread,
    reconcileOpenThread,
    removeThreadPendingMessage,
    requestThreadTarget,
    resolveThreadPendingMessage,
    setThread,
    thread,
    threadComposerFocusRootId,
    threadComposerFocusSignal,
    threadFocusMessageId,
    threadLoading,
  } = useChatThreadState({
    isThreadPanelActive,
    notify,
    onActivateThreadPanel: activateThreadPanel,
    onChannelUpdate: applyChannel,
    onThreadUnavailable: handleRequestedMessageUnavailable,
    onUnreadSummaryRefresh: refreshChatAttentionReadState,
  });

  const visibleThread = isThreadPanelActive ? thread : null;

  useEffect(() => {
    if (!activeChannel?.id || !requestedThreadRootMessageId) return;
    void openThread(requestedThreadRootMessageId, { focusMessageId, revalidate: Boolean(focusMessageId) });
    consumeRequestedMessage();
  }, [activeChannel?.id, consumeRequestedMessage, focusMessageId, openThread, requestedThreadRootMessageId]);

  const threadChannel = useMemo(() => {
    if (!visibleThread) return null;
    return channels.find((channel) => channel.id === visibleThread.rootMessage.channelId) ?? null;
  }, [channels, visibleThread]);
  const rightPanelChannel = threadChannel ?? activeChannel;
  const rightPanelMentionableUsers = useMemo(
    () => mentionableUsersForChannel(rightPanelChannel, bootstrap?.users),
    [rightPanelChannel, bootstrap?.users],
  );
  const canManageRightPanelChannel = rightPanelChannel?.systemKind ? false : canManageChannel(rightPanelChannel);

  useEffect(() => {
    setChatNativeNotificationViewState({
      activeChannelId: activeChannel?.id ?? null,
      activeThreadRootMessageId: visibleThread?.rootMessage.id ?? null,
    });
    return resetChatNativeNotificationViewState;
  }, [activeChannel?.id, visibleThread?.rootMessage.id]);

  const redirectRequestedMessage = useCallback((messageId: string) => {
    setSearchParams((params) => {
      params.set("message", messageId);
      return params;
    }, { replace: true });
  }, [setSearchParams]);

  const holdLocatedMessageHighlight = useCallback((messageId: string) => {
    if (locatedMessageTimerRef.current !== null) {
      window.clearTimeout(locatedMessageTimerRef.current);
    }
    setLocatedMessageId(messageId);
    locatedMessageTimerRef.current = window.setTimeout(() => {
      setLocatedMessageId((current) => (current === messageId ? null : current));
      locatedMessageTimerRef.current = null;
    }, chatLocatedMessageHighlightMs);
  }, []);

  useEffect(() => () => {
    if (locatedMessageTimerRef.current !== null) {
      window.clearTimeout(locatedMessageTimerRef.current);
    }
  }, []);

  const {
    applyMessageToFeed,
    applyPendingMessageToFeed,
    beginMainMessageSendRead,
    canLoadLatest,
    captureFeedViewportOwnership,
    clearActiveChannelUnread,
    completeMainMessageSendRead,
    failMainMessageSendRead,
    handleMessageScroll,
    hasNewerMessages,
    hasOlderMessages,
    hasUnverifiedTailMessages,
    jumpToUnread,
    loadLatestMessages,
    loadLatestOrScroll,
    loadOlderMessages,
    markActiveChannelUnread,
    markChannelReadOnComposerFocus,
    markMessageUnread,
    messageScrollRef,
    messages,
    messagesLoading,
    markPendingMessageSendErrorInFeed,
    markPendingMessageSendingInFeed,
    olderMessagesLoading,
    optimisticReadByChannelId,
    prefetchChannelMessages,
    prepareChannelForMainSend,
    reconcileLatestMessagesPreservingPosition,
    removePendingMessageFromFeed,
    requestScrollToLatest,
    resolvePendingMessageInFeed,
    unreadAnchor,
  } = useChatFeedState({
    activeChannel,
    bootstrapSwitchEpoch: bootstrap?.switchEpoch,
    appAttentionState,
    channels,
    currentUserId: currentUser?.id,
    notify,
    onChannelUpdate: applyChannel,
    onReconcileChannel: reconcileChannelFromBootstrap,
    onRequestedMessageConsumed: consumeRequestedMessage,
    onRequestedMessageLocated: holdLocatedMessageHighlight,
    onRequestedMessageUnavailable: handleRequestedMessageUnavailable,
    onRequestedMessageRedirect: redirectRequestedMessage,
    onThreadTarget: requestThreadTarget,
    onUnreadSummaryRefresh: refreshChatAttentionReadState,
    requestedMessageId: requestedThreadRootMessageId ? null : focusMessageId,
  });

  const displayedChannels = useMemo(
    () => projectChannelsWithOptimisticRead(channels, optimisticReadByChannelId, currentUser?.id),
    [channels, currentUser?.id, optimisticReadByChannelId],
  );
  const displayedActiveChannel = useMemo(
    () => (
      activeChannel
        ? projectChannelWithOptimisticRead(activeChannel, optimisticReadByChannelId.get(activeChannel.id), currentUser?.id)
        : null
    ),
    [activeChannel, currentUser?.id, optimisticReadByChannelId],
  );
  const handleMainComposerInteract = useCallback(() => {
    markChannelReadOnComposerFocus();
  }, [markChannelReadOnComposerFocus]);

  const feedPrefetchChannelIds = useMemo(
    () => selectChatFeedPrefetchChannelIds({
      activeChannelId: activeChannel?.id,
      channels,
      currentUserId: currentUser?.id,
    }),
    [activeChannel?.id, channels, currentUser?.id],
  );
  const feedPrefetchChannelKey = feedPrefetchChannelIds.join("\n");

  useEffect(() => {
    if (!feedPrefetchChannelKey) return undefined;
    const timers = feedPrefetchChannelKey.split("\n").map((channelId, index) => window.setTimeout(() => {
      void prefetchChannelMessages(channelId);
    }, index * chatFeedPrefetchDelayMs));
    return () => {
      timers.forEach((timer) => window.clearTimeout(timer));
    };
  }, [feedPrefetchChannelKey, prefetchChannelMessages]);

  const sessionKey = JSON.stringify([bootstrap?.teamId, currentUser?.id, chatRealtimeRecoveryState.connectionEpoch]);
  const [issueChange, setIssueChange] = useState(0);
  useEffect(() => {
    const invalidate = () => setIssueChange((version) => version + 1);
    window.addEventListener("orf:issues-changed", invalidate);
    return () => window.removeEventListener("orf:issues-changed", invalidate);
  }, []);
  const issueRevision = sessionKey + readModelInvalidationKey(readModelInvalidations, "feedback") + ":" + issueChange;
  const logRevision = sessionKey + readModelInvalidationKey(readModelInvalidations, "workLogs");
  const issueCache = useMemo(() => createChatReferenceCache(issueRevision), [issueRevision]);
  const logCache = useMemo(() => createChatReferenceCache(logRevision), [logRevision]);
  const cardCaches = useMemo(() => new Map([["feedback", issueCache], ["workLog", logCache]]), [issueCache, logCache]);
  const resolvedTextReferences = useChatTextReferences({
    revision: issueRevision,
    collectionResults,
    messages,
    searchResults,
    thread: visibleThread,
    threadSummaries,
  });

  const applyMessage = useCallback((message: ChatMessage, options?: Parameters<typeof applyMessageToFeed>[1]) => {
    applyMessageToFeed(message, options);
    applyThreadMessage(message, options);
    applyPanelMessage(message, visibleThread?.rootMessage.id, options);
  }, [applyMessageToFeed, applyPanelMessage, applyThreadMessage, visibleThread?.rootMessage.id]);

  const {
    confirmDeleteMessage,
    deleteSubmitting,
    deletingMessage,
    editingMessage,
    handleCopyMessage,
    handleCopyMessageLink,
    handleCreatePoll,
    handleEditLatestOwnMessage,
    handleEditMessage,
    handlePinMessage,
    handlePollClose,
    handlePollVote,
    handleReactToLatestMessage,
    handleReaction,
    handleRemovePendingMessage,
    handleReplyToLatestMessage,
    handleRequestAcknowledgement,
    handleRetryPendingMessage,
    handleSaveMessage,
    handleSendMessage,
    reactionPickerRequest,
    setDeletingMessage,
    setEditingMessage,
  } = useChatMessageActions({
    activeChannel,
    appendThreadReply,
    applyChannel,
    applyMessage,
    applyPendingMessageToFeed,
    captureFeedViewportOwnership,
    channels,
    currentUser,
    hasNewerMessages,
    loadLatestMessages,
    markPendingMessageSendErrorInFeed,
    markPendingMessageSendingInFeed,
    markThreadPendingMessageSendError,
    markThreadPendingMessageSending,
    messages,
    notify,
    onMainMessageSendFailed: failMainMessageSendRead,
    onMainMessageSendStart: beginMainMessageSendRead,
    onMainMessageSent: completeMainMessageSendRead,
    openThread,
    prepareChannelForMainSend,
    refreshChatUnreadSummary,
    removePendingMessageFromFeed,
    removeThreadPendingMessage,
    requestScrollToLatest,
    resolvePendingMessageInFeed,
    resolveThreadPendingMessage,
  });

  const handleOpenMemberSearch = useCallback(() => {
    openInfoPanel();
    setMemberSearchFocusSignal((signal) => signal + 1);
  }, [openInfoPanel]);

  const handleOpenChannel = useCallback((channelId: string) => {
    setLocatedMessageId(null);
    if (channelId === activeChannel?.id) return;
    navigate(`/chat/${encodeURIComponent(channelId)}`);
  }, [activeChannel?.id, navigate]);

  const handlePreviewChannel = useCallback((channelId: string) => {
    const channel = channels.find((item) => item.id === channelId);
    if (channel && hasMainFeedUnread(buildUnreadAnchor(channel, currentUser?.id))) return;
    void prefetchChannelMessages(channelId);
  }, [channels, currentUser?.id, prefetchChannelMessages]);

  const handleOpenChatResult = useCallback((result: ChatSearchResult) => {
    applyChannel(result.channel);
    setLocatedMessageId(null);
    navigate(chatMessageTargetPath({
      channelId: result.channel.id,
      messageId: result.message.id,
      threadRootMessageId: result.message.rootMessageId,
    }));
    if (mobileViewport) closePanel();
  }, [applyChannel, closePanel, mobileViewport, navigate]);

  const handleBackToChatList = useCallback(() => {
    if (activePanel) {
      closePanel();
      return;
    }
    navigate("/chat");
  }, [activePanel, closePanel, navigate]);

  useChatMobileBackGesture({
    enabled: mobileViewport
      && chatMobileView !== "list"
      && !modal
      && !attachmentPreview
      && !deletingMessage
      && !editingMessage,
    onBack: handleBackToChatList,
    rootRef: chatPageRef,
  });

  const closeChannelModal = useCallback(() => {
    setChannelModalProjectId(null);
    setModal(null);
  }, []);
  const closeConversationModal = useCallback(() => {
    setModal(null);
  }, []);

  const {
    handleAddRightPanelMembers,
    handleArchiveActiveChannel,
    handleCreateChannel,
    handleOpenConversation,
    handleRemoveRightPanelMember,
    handleToggleActiveFavorite,
    handleToggleActiveMuted,
    handleToggleThreadFollow,
    handleUpdateRightPanelChannel,
  } = useChatChannelActions({
    activeChannel,
    applyChannel,
    closeChannelModal,
    closeConversationModal,
    currentUserId: currentUser?.id,
    navigate,
    notify,
    reconcileThreadFollow,
    refreshChatUnreadSummary,
    rightPanelChannel,
    setChannels,
    setThread,
    thread: visibleThread,
  });

  useChatPageShortcuts({
    canSearch: Boolean(activeChannel && !modal && !deletingMessage && !editingMessage && !attachmentPreview),
    onEscape: editingMessage ? () => setEditingMessage(null) : activePanel ? closePanel : undefined,
    openSearchPanel,
  });

  useEffect(() => {
    if ((!activeChannel || routeSystemConversationId) && activePanel) {
      closePanel();
    }
  }, [activeChannel, activePanel, closePanel, routeSystemConversationId]);

  useEffect(() => {
    if (loading) return;
    if (routeParams.systemConversationId && !routeSystemConversationId) {
      navigate("/chat", { replace: true });
      return;
    }
    if (routeSystemConversationId) {
      if (routeSystemChannel) {
        navigate(`/chat/${encodeURIComponent(routeSystemChannel.id)}`, { replace: true });
      } else {
        navigate("/chat", { replace: true });
      }
      return;
    }
    if (channels.length === 0) {
      return;
    }
    const routeChannelExists = routeChannelId ? channels.some((channel) => channel.id === routeChannelId) : false;
    const rememberedChannelId = readChatLastChannelId(currentUser?.id, channels.map((channel) => channel.id));
    if (mobileViewport) {
      if (routeChannelId && !routeChannelExists) {
        navigate("/chat", { replace: true });
      }
      return;
    }
    if (!routeChannelId || !routeChannelExists) {
      navigate(`/chat/${encodeURIComponent(rememberedChannelId ?? channels[0].id)}`, { replace: true });
    }
  }, [
    channels,
    currentUser?.id,
    loading,
    mobileViewport,
    navigate,
    routeChannelId,
    routeParams.systemConversationId,
    routeSystemConversationId,
    routeSystemChannel,
  ]);

  const chatBootstrapReconciliation = useRealtimeReconciliation({
    connected: chatRealtimeRecoveryState.connected,
    connectionEpoch: chatRealtimeRecoveryState.connectionEpoch,
    enabled: Boolean(currentUser),
    sessionKey: currentUser?.id,
    reconcile: async () => {
      await refreshBootstrap(true);
    },
  });
  // Channel open owns the initial GET; live events and sync recovery drive trailing reconciliation per visit.
  const channelRecovery = {
    connectionEpoch: chatRealtimeRecoveryState.connectionEpoch,
    enabled: Boolean(currentUser && activeChannel),
    sessionKey: JSON.stringify([bootstrap?.teamId, currentUser?.id, activeChannel?.id]),
  };
  const chatFeedReconciliation = useRealtimeReconciliation({
    ...channelRecovery,
    reconcile: (_, signal) => reconcileLatestMessagesPreservingPosition(signal),
  });
  const chatThreadReconciliation = useRealtimeReconciliation({
    ...channelRecovery,
    reconcile: (_, signal) => reconcileOpenThread(signal),
  });

  useChatRealtimeEvents((payload) => {
    if (payload.eventType === "sync") {
      const { channels: changedChannels } = payload;
      if (payload.bootstrap) chatBootstrapReconciliation.request("realtime-event");
      if (activeChannel && (!changedChannels || changedChannels.get(activeChannel.id)?.feed)) {
        chatFeedReconciliation.request("realtime-event");
      }
      if (!changedChannels) {
        if (visibleThread || activePanel === "thread") {
          chatThreadReconciliation.request("realtime-event");
        }
      } else {
        for (const [channelId, invalidation] of changedChannels) {
          if (
            invalidation.thread &&
            matchesThreadTarget(channelId, {
              fallbackChannelId: activeChannel?.id,
              rootMessageIds: invalidation.threadRootMessageIds,
            })
          ) {
            chatThreadReconciliation.request("realtime-event");
            break;
          }
        }
      }
      return;
    }
    if (payload.eventType === "channel.archived") {
      setChannels((items) => items.filter((channel) => channel.id !== payload.channelId));
      if (payload.channelId === activeChannel?.id) navigate("/chat", { replace: true });
    }
    if (payload.eventType === "typing") {
      applyTypingEvent(payload.channelId, payload.typing);
      return;
    }
    const scope = chatRealtimeReconciliationScope(payload.eventType);
    if (scope.bootstrap) chatBootstrapReconciliation.request("realtime-event");
    if (scope.feed && payload.channelId === activeChannel?.id) {
      chatFeedReconciliation.request("realtime-event");
    }
    const eventThreadRootId = payload.rootMessageId
      ?? (
        (payload.eventType === "message.updated" || payload.eventType === "message.deleted") && payload.messageId
          ? payload.messageId
          : null
      );
    const affectsOpenThread =
      scope.thread &&
      !(payload.eventType === "message.created" && !payload.rootMessageId) &&
      matchesThreadTarget(payload.channelId, {
        fallbackChannelId: activeChannel?.id,
        rootMessageId: eventThreadRootId,
      });
    if (affectsOpenThread) {
      chatThreadReconciliation.request("realtime-event");
    }
  });

  if (loading) {
    return <ChatPageLoadingState />;
  }

  if (!bootstrap) {
    return (
      <ChatPageErrorState
        bootstrapError={bootstrapError}
        onOpenUpdateCenter={handleOpenUpdateCenter}
        onRetry={handleRetryBootstrap}
      />
    );
  }

  return (
    <ChatReferenceCacheContext.Provider value={cardCaches}>
    <div
      ref={chatPageRef}
      className={clsx("orf-chat-page", activePanel && "orf-chat-page-with-panel")}
      data-chat-active-panel={activePanel ?? undefined}
      data-chat-mobile-view={chatMobileView}
      data-resizing-sidebar={sidebarResize.resizing ? "true" : "false"}
      data-resizing-right-panel={rightPanelResize.resizing ? "true" : "false"}
      style={chatPageStyle}
    >
      <ChatSidebar
        activeChannelId={activeChannel?.id ?? null}
        channels={displayedChannels}
        createCommands={sidebarCreateCommands}
        currentUserId={currentUser?.id}
        draftChannelIds={draftChannelIds}
        onOpenChannel={handleOpenChannel}
        onOpenConversationWithUser={(userId) => void handleOpenConversation([userId])}
        onPreviewChannel={handlePreviewChannel}
        query={channelQuery}
        setQuery={setChannelQuery}
        users={bootstrap.users}
      />
      <button
        type="button"
        className="orf-panel-resize-handle orf-chat-sidebar-resize-handle"
        aria-label="拖动调整左侧栏宽度"
        aria-orientation="vertical"
        title="拖动调整左侧栏宽度"
        {...sidebarResize.handleProps}
      />
      <ChatMainColumn
        activeChannel={displayedActiveChannel}
        activeChannelHasDraft={activeChannelHasDraft}
        activeMentionableUsers={activeMentionableUsers}
        activePanel={activePanel}
        attachmentMaxBytes={bootstrap.settings.attachmentMaxBytes}
        canManageActiveChannel={canManageActiveChannel}
        canWrite={bootstrap.permissions.canWrite}
        currentUserId={currentUser?.id}
        draftClearSignal={activeChannel ? (draftClearSignalsByChannelId[activeChannel.id] ?? 0) : 0}
        editingMessageId={editingMessage?.id ?? null}
        focusMessageId={focusMessageId ?? locatedMessageId}
        canLoadLatest={canLoadLatest}
        hasNewerMessages={hasNewerMessages}
        hasOlderMessages={hasOlderMessages}
        hasUnverifiedTailMessages={hasUnverifiedTailMessages}
        loadingMessages={messagesLoading}
        loadingOlderMessages={olderMessagesLoading}
        messageScrollRef={messageScrollRef}
        messages={messages}
        onArchive={handleArchiveActiveChannel}
        onAttachmentPreview={openAttachmentPreview}
        onCancelEdit={() => setEditingMessage(null)}
        onClearDraft={() => {
          if (activeChannel) handleClearChannelDrafts(activeChannel.id);
        }}
        onClearUnread={() => void clearActiveChannelUnread()}
        onComposerInteract={handleMainComposerInteract}
        onCopyLink={handleCopyMessageLink}
        onCopyMessage={handleCopyMessage}
        onCreatePoll={handleCreatePoll}
        onDelete={setDeletingMessage}
        onDraftStateChange={handleDraftStateChange}
        onDriveResourceLink={handleOpenDriveResourceLink}
        onEdit={setEditingMessage}
        onEditLatest={handleEditLatestOwnMessage}
        onFiles={() => togglePanel("files")}
        onInfo={() => togglePanel("info")}
        onJumpUnread={jumpToUnread}
        onLoadLatest={loadLatestOrScroll}
        onLoadOlder={loadOlderMessages}
        onMarkChannelUnread={() => void markActiveChannelUnread()}
        onMarkMessageUnread={markMessageUnread}
        onMemberSearch={handleOpenMemberSearch}
        onMobileBack={handleBackToChatList}
        onOpenThreadInbox={() => void loadThreadSummaries()}
        onPin={handlePinMessage}
        onPins={() => void loadPinnedMessages()}
        onPollClose={handlePollClose}
        onPollVote={handlePollVote}
        onReactToLatest={handleReactToLatestMessage}
        onReaction={handleReaction}
        onRemovePending={handleRemovePendingMessage}
        onReplyToLatest={handleReplyToLatestMessage}
        onRequestAcknowledgement={handleRequestAcknowledgement}
        onRetryPending={handleRetryPendingMessage}
        onSave={handleSaveMessage}
        onSaveEdit={handleEditMessage}
        onSaved={() => void loadSavedMessages()}
        onScroll={handleMessageScroll}
        onSearch={openSearchPanel}
        onSend={handleSendMessage}
        onThread={openThread}
        onThreads={() => void loadThreadSummaries()}
        onToggleFavorite={handleToggleActiveFavorite}
        onToggleMuted={handleToggleActiveMuted}
        onTyping={publishTyping}
        reactionPickerMessageId={reactionPickerRequest.messageId}
        reactionPickerSignal={reactionPickerRequest.signal}
        textReferences={resolvedTextReferences}
        typingByUser={typingByUser}
        unreadAnchor={unreadAnchor}
        usersById={usersById}
      />
      {activeChannel && activePanel && (
        <>
          <button
            type="button"
            className="orf-panel-resize-handle orf-chat-right-panel-resize-handle"
            aria-label="拖动调整右侧面板宽度"
            aria-orientation="vertical"
            title="拖动调整右侧面板宽度"
            {...rightPanelResize.handleProps}
          />
          <button
            type="button"
            className="orf-chat-panel-scrim"
            tabIndex={-1}
            aria-label="关闭右侧面板"
            onClick={closePanel}
          />
        </>
      )}
      {activeChannel && activePanel && (
        <ChatRightPanel
          activePanel={activePanel}
          allUsers={bootstrap.users}
          appAttentionState={appAttentionState}
          attachmentMaxBytes={bootstrap.settings.attachmentMaxBytes}
          canDeleteAnyMessage={canManageRightPanelChannel}
          canManage={canManageRightPanelChannel}
          canWrite={bootstrap.permissions.canWrite && !Boolean((rightPanelChannel ?? activeChannel).systemKind)}
          channel={rightPanelChannel ?? activeChannel}
          currentUserId={currentUser?.id}
          draftClearSignal={draftClearSignalsByChannelId[(rightPanelChannel ?? activeChannel).id] ?? 0}
          driveSelectionRequest={driveSelectionRequest}
          editingMessageId={editingMessage?.id ?? null}
          textReferences={resolvedTextReferences}
          memberSearchFocusSignal={memberSearchFocusSignal}
          onDraftStateChange={handleDraftStateChange}
          onAddMembers={handleAddRightPanelMembers}
          onAnnouncementMessage={applyMessage}
          onChannelUpdated={applyChannel}
          onClose={closePanel}
          onCancelEdit={() => setEditingMessage(null)}
          onDriveResourceLink={handleOpenDriveResourceLink}
          onDriveSelectionRequestHandled={handleDriveSelectionRequestHandled}
          collectionLoading={collectionLoading}
          collectionResults={collectionResults}
          threadSummaries={threadSummaries}
          threadSummariesLoading={threadSummariesLoading}
          onOpenResult={handleOpenChatResult}
          onOpenThreadSummary={(summary) => {
            navigate(chatMessageTargetPath({
              channelId: summary.channel.id,
              messageId: summary.rootMessage.id,
            }));
            markThreadSummaryViewed(summary.rootMessage.id);
            void openThread(summary.rootMessage.id, { channelId: summary.channel.id });
          }}
          onPin={handlePinMessage}
          onPollClose={handlePollClose}
          onPollVote={handlePollVote}
          onRemoveMember={handleRemoveRightPanelMember}
          onSearch={searchMessages}
          onSave={handleSaveMessage}
          onSaveEdit={handleEditMessage}
          onUpdateChannel={handleUpdateRightPanelChannel}
          notify={notify}
          renderMessageBody={renderChatSystemMessageBody}
          renderReferenceCard={renderChatSystemReferenceCard}
          searchLoading={searchLoading}
          searchFocusSignal={searchFocusSignal}
          searchPerformed={searchPerformed}
          searchQuery={searchQuery}
          searchScope={searchScope}
          searchResults={searchResults}
          searchType={searchType}
          setSearchQuery={setSearchQuery}
          setSearchScope={setSearchScope}
          setSearchType={setSearchType}
          thread={visibleThread}
          threadComposerFocusSignal={threadComposerFocusRootId === visibleThread?.rootMessage.id ? threadComposerFocusSignal : undefined}
          threadFocusMessageId={threadFocusMessageId}
          threadLoading={threadLoading}
          users={rightPanelMentionableUsers}
          usersById={usersById}
          onSendThreadReply={handleSendMessage}
          onTyping={publishTyping}
          onToggleFollow={handleToggleThreadFollow}
          onAttachmentPreview={openAttachmentPreview}
          onReaction={handleReaction}
          onRemovePending={handleRemovePendingMessage}
          onRequestAcknowledgement={handleRequestAcknowledgement}
          onRetryPending={handleRetryPendingMessage}
          onEdit={setEditingMessage}
          onMarkUnread={markMessageUnread}
          onDelete={setDeletingMessage}
          onCopyLink={handleCopyMessageLink}
          onCopyMessage={handleCopyMessage}
        />
      )}
      <ChatPageOverlays
        attachmentPreview={attachmentPreview}
        bootstrap={bootstrap}
        channelModalProjectId={channelModalProjectId}
        currentUserId={currentUser?.id}
        deleteSubmitting={deleteSubmitting}
        deletingMessage={deletingMessage}
        modal={modal}
        onCancelDelete={() => setDeletingMessage(null)}
        onCloseAttachmentPreview={() => setAttachmentPreview(null)}
        onCloseChannelModal={closeChannelModal}
        onCloseConversationModal={closeConversationModal}
        onConfirmDelete={() => void confirmDeleteMessage()}
        onCreateChannel={handleCreateChannel}
        onOpenConversation={handleOpenConversation}
      />
    </div>
    </ChatReferenceCacheContext.Provider>
  );
}
