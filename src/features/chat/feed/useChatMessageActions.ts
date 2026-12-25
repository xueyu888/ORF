import { useCallback, useEffect, useRef, useState } from "react";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "../../../state/authSessionGuard";
import { chatMessageTargetPath } from "../../../domain/chatNavigation";
import {
  ApiError,
  closeChatPollRequest,
  createChatPollRequest,
  deleteChatMessageRequest,
  getChatMessageContext,
  getChatMessages,
  getChatThread,
  requestChatMessageAcknowledgementRequest,
  sendChatMessageRequest,
  setChatMessagePinRequest,
  setChatMessageSavedRequest,
  setChatPollVoteRequest,
  setChatReactionRequest,
  updateChatMessageRequest,
} from "../../../state/apiClient";
import type { ChatChannel, ChatMessage, OrfUser } from "../../../types/orf";
import type { BeginMainMessageSendReadOptions, MainMessageSendReadToken } from "./useChatFeedReadObserver";
import type { ChatFeedViewportOwnership } from "./useChatFeedState";
import type { ChatFeedMessageApplyOptions } from "./useChatFeedMessageMutations";
import type { ChatPollCreateInput } from "../polls/chatPollModel";
import { chatMessageClipboardPayload, writeChatMessageClipboard } from "../references/chatMessageClipboard";
import {
  beginChatReactionMutation,
  collectChatMessageProtectedFields,
  createChatMessageSyncScope,
  observeChatAuthoritativeMessages,
  resolveChatReactionSettlement,
  resolveChatReactionUnmountRevert,
} from "./chatMessageSyncTracker";
import {
  applyProtectedFieldEntries,
  chatMessagePageSize,
  chatMessagePendingSend,
  chatMessageSendStatus,
  createPendingChatMessage,
  optimisticSetChatMessagePinned,
  optimisticSetChatMessageSaved,
  optimisticToggleChatReaction,
  serializeDraft,
  type ChatMessageSendError,
  type ChatSendInput,
} from "./chatModels";
import type { ChatOpenThreadOptions } from "./useChatThreadState";

type UseChatMessageActionsInput = {
  activeChannel: ChatChannel | null;
  appendThreadReply: (message: ChatMessage) => void;
  applyChannel: (channel: ChatChannel, options?: { preserveNewerMessageActivity?: boolean }) => void;
  applyMessage: (message: ChatMessage, options?: ChatFeedMessageApplyOptions) => void;
  applyPendingMessageToFeed: (message: ChatMessage) => void;
  captureFeedViewportOwnership: (channelId: string) => ChatFeedViewportOwnership;
  channels: ChatChannel[];
  currentUser: OrfUser | null;
  hasNewerMessages: boolean;
  loadLatestMessages: (
    behavior?: ScrollBehavior,
    options?: { explicitUserLatest?: boolean; requiredMessageId?: string; viewportOwnership?: ChatFeedViewportOwnership },
  ) => Promise<void>;
  markPendingMessageSendErrorInFeed: (channelId: string, pendingMessageId: string, error: ChatMessageSendError) => "inactive" | "hidden" | "visible";
  markPendingMessageSendingInFeed: (channelId: string, pendingMessageId: string) => void;
  markThreadPendingMessageSendError: (pendingMessageId: string, error: ChatMessageSendError) => void;
  markThreadPendingMessageSending: (pendingMessageId: string) => void;
  messages: ChatMessage[];
  notify: (message: string) => void;
  onMainMessageSendFailed?: (channelId: string, token: MainMessageSendReadToken) => void;
  onMainMessageSendStart?: (channelId: string, options?: BeginMainMessageSendReadOptions) => MainMessageSendReadToken;
  onMainMessageSent?: (
    channelId: string,
    message: ChatMessage,
    token: MainMessageSendReadToken,
    responseChannel?: ChatChannel | null,
  ) => void;
  openThread: (rootMessageId: string, options?: ChatOpenThreadOptions) => Promise<void>;
  reconcilePinnedCollection: (message: ChatMessage, wasPinned: boolean) => void;
  reconcileSavedCollection: (message: ChatMessage, wasSaved: boolean) => void;
  refreshChatUnreadSummary: () => Promise<unknown>;
  removePendingMessageFromFeed: (channelId: string, pendingMessageId: string) => void;
  removeThreadPendingMessage: (pendingMessageId: string) => void;
  requestScrollToLatest: (behavior?: ScrollBehavior, options?: { viewportOwnership?: ChatFeedViewportOwnership }) => void;
  resolvePendingMessageInFeed: (pendingMessageId: string, message: ChatMessage) => void;
  resolveThreadPendingMessage: (pendingMessageId: string, message: ChatMessage) => void;
};

export function useChatMessageActions({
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
  onMainMessageSendFailed,
  onMainMessageSendStart,
  onMainMessageSent,
  openThread,
  reconcilePinnedCollection,
  reconcileSavedCollection,
  refreshChatUnreadSummary,
  removePendingMessageFromFeed,
  removeThreadPendingMessage,
  requestScrollToLatest,
  resolvePendingMessageInFeed,
  resolveThreadPendingMessage,
}: UseChatMessageActionsInput) {
  const [editingMessage, setEditingMessage] = useState<ChatMessage | null>(null);
  const activeReactionCleanupsRef = useRef<Set<() => void>>(new Set());
  const reactionConfirmScopeRef = useRef(createChatMessageSyncScope());

  useEffect(() => {
    const cleanups = activeReactionCleanupsRef.current;
    const confirmScope = reactionConfirmScopeRef.current;
    return () => {
      for (const cleanup of Array.from(cleanups).reverse()) {
        cleanup();
      }
      cleanups.clear();
      confirmScope.releaseAll();
    };
  }, []);
  const [deletingMessage, setDeletingMessage] = useState<ChatMessage | null>(null);
  const [deleteSubmitting, setDeleteSubmitting] = useState(false);
  const [reactionPickerRequest, setReactionPickerRequest] = useState<{ messageId: string | null; signal: number }>({
    messageId: null,
    signal: 0,
  });

  const submitPendingChatMessage = useCallback(
    (
      pendingMessage: ChatMessage,
      options: { loadLatestAfterSuccess?: boolean; sendToken?: MainMessageSendReadToken } = {},
    ) => {
      const pendingSend = chatMessagePendingSend(pendingMessage);
      if (!pendingSend) return;
      const originChannelId = pendingSend.channelId;
      const viewportOwnership = captureFeedViewportOwnership(originChannelId);
      const sendToken = options.sendToken ?? (
        !pendingSend.rootMessageId
          ? onMainMessageSendStart?.(originChannelId, { sendId: pendingMessage.id })
          : undefined
      );
      const authSession = sendToken?.sessionSnapshot ?? getActiveAuthSessionSnapshot();
      markPendingMessageSendingInFeed(originChannelId, pendingMessage.id);
      markThreadPendingMessageSending(pendingMessage.id);
      void sendChatMessageRequest(pendingSend)
        .then((response) => {
          if (!isAuthSessionSnapshotCurrent(authSession)) return;
          applyChannel(response.channel, { preserveNewerMessageActivity: true });
          resolvePendingMessageInFeed(pendingMessage.id, response.message);
          resolveThreadPendingMessage(pendingMessage.id, response.message);
          if (!pendingSend.rootMessageId && sendToken) {
            onMainMessageSent?.(originChannelId, response.message, sendToken, response.channel);
          }
          if (options.loadLatestAfterSuccess) {
            void loadLatestMessages("auto", { requiredMessageId: response.message.id, viewportOwnership });
          } else if (!pendingSend.rootMessageId) {
            requestScrollToLatest("auto", { viewportOwnership });
          }
        })
        .catch((error) => {
          if (!isAuthSessionSnapshotCurrent(authSession)) return;
          if (!pendingSend.rootMessageId && sendToken) {
            onMainMessageSendFailed?.(originChannelId, sendToken);
          }
          const failure: ChatMessageSendError = {
            message: error instanceof Error ? error.message : "发送结果未确认",
            status: error instanceof ApiError && error.status >= 400 && error.status < 500 && error.status !== 408
              ? "failed"
              : "unconfirmed",
          };
          const deliveryOutcome = markPendingMessageSendErrorInFeed(originChannelId, pendingMessage.id, failure);
          markThreadPendingMessageSendError(pendingMessage.id, failure);
          if (!pendingSend.rootMessageId && deliveryOutcome === "hidden") {
            notify(failure.message);
          }
        });
    },
    [
      applyChannel,
      captureFeedViewportOwnership,
      loadLatestMessages,
      markPendingMessageSendErrorInFeed,
      markPendingMessageSendingInFeed,
      markThreadPendingMessageSendError,
      markThreadPendingMessageSending,
      notify,
      onMainMessageSendFailed,
      onMainMessageSendStart,
      onMainMessageSent,
      requestScrollToLatest,
      resolvePendingMessageInFeed,
      resolveThreadPendingMessage,
    ],
  );

  const handleSendMessage = useCallback(
    async ({ attachments, channelId, draft, parentMessageId, requireAcknowledgement, rootMessageId }: ChatSendInput) => {
      if (!currentUser) {
        notify("当前用户不可用，无法发送消息");
        return;
      }
      const sendChannel = channels.find((channel) => channel.id === channelId) ?? null;
      if (sendChannel?.systemKind) {
        notify("系统频道不支持发送普通消息");
        return;
      }
      const body = serializeDraft(draft);
      const pendingSend = {
        channelId,
        body,
        attachmentIds: attachments.map((attachment) => attachment.id),
        requireAcknowledgement: Boolean(requireAcknowledgement),
        rootMessageId,
        parentMessageId,
      };
      const now = new Date().toISOString();
      const pendingMessage = createPendingChatMessage({
        attachments,
        author: {
          ...currentUser,
          presence: {
            active: true,
            connected: true,
            lastActiveAt: now,
            online: true,
            source: "browser",
            state: "active",
          },
        },
        body,
        channelId,
        parentMessageId,
        pendingSend,
        rootMessageId,
      });
      let sendToken: MainMessageSendReadToken | undefined;
      if (rootMessageId) {
        appendThreadReply(pendingMessage);
      } else if (activeChannel?.id === channelId) {
        sendToken = onMainMessageSendStart?.(channelId, { sendId: pendingMessage.id });
        applyPendingMessageToFeed(pendingMessage);
        requestScrollToLatest("auto");
      } else {
        sendToken = onMainMessageSendStart?.(channelId, { sendId: pendingMessage.id });
        applyPendingMessageToFeed(pendingMessage);
      }
      submitPendingChatMessage(pendingMessage, {
        loadLatestAfterSuccess: !rootMessageId && activeChannel?.id === channelId && hasNewerMessages,
        sendToken,
      });
    },
    [
      activeChannel?.id,
      appendThreadReply,
      applyPendingMessageToFeed,
      channels,
      currentUser,
      hasNewerMessages,
      notify,
      onMainMessageSendStart,
      requestScrollToLatest,
      submitPendingChatMessage,
    ],
  );

  const handleCreatePoll = useCallback(async (input: ChatPollCreateInput) => {
    if (!activeChannel) throw new Error("当前频道不可用");
    const channelId = activeChannel.id;
    const viewportOwnership = captureFeedViewportOwnership(channelId);
    const sendToken = onMainMessageSendStart?.(channelId, { showsOverlay: false });
    const authSession = sendToken?.sessionSnapshot ?? getActiveAuthSessionSnapshot();
    try {
      const response = await createChatPollRequest({ channelId, ...input });
      if (!isAuthSessionSnapshotCurrent(authSession)) return;
      applyChannel(response.channel, { preserveNewerMessageActivity: true });
      applyMessage(response.message);
      if (sendToken) {
        onMainMessageSent?.(channelId, response.message, sendToken, response.channel);
      }
      if (hasNewerMessages) {
        void loadLatestMessages("auto", { requiredMessageId: response.message.id, viewportOwnership });
      } else {
        requestScrollToLatest("auto", { viewportOwnership });
      }
    } catch (error) {
      if (sendToken && isAuthSessionSnapshotCurrent(authSession)) {
        onMainMessageSendFailed?.(channelId, sendToken);
      }
      throw error;
    }
  }, [activeChannel, applyChannel, applyMessage, captureFeedViewportOwnership, hasNewerMessages, loadLatestMessages, onMainMessageSendFailed, onMainMessageSendStart, onMainMessageSent, requestScrollToLatest]);

  const handlePollVote = useCallback(async (message: ChatMessage, optionIds: string[]) => {
    const authSession = getActiveAuthSessionSnapshot();
    const response = await setChatPollVoteRequest({
      channelId: message.channelId,
      messageId: message.id,
      optionIds,
    });
    if (!isAuthSessionSnapshotCurrent(authSession)) return;
    if (response.channel) applyChannel(response.channel);
    applyMessage(response.message, { mutationFields: ["poll"], updateOnly: true });
  }, [applyChannel, applyMessage]);

  const handlePollClose = useCallback(async (message: ChatMessage) => {
    const authSession = getActiveAuthSessionSnapshot();
    const response = await closeChatPollRequest({ channelId: message.channelId, messageId: message.id });
    if (!isAuthSessionSnapshotCurrent(authSession)) return;
    if (response.channel) applyChannel(response.channel);
    applyMessage(response.message, { mutationFields: ["poll"], updateOnly: true });
  }, [applyChannel, applyMessage]);

  const handleRetryPendingMessage = useCallback(
    (message: ChatMessage) => {
      submitPendingChatMessage(message, {
        loadLatestAfterSuccess: !message.rootMessageId && activeChannel?.id === message.channelId && hasNewerMessages,
      });
    },
    [activeChannel?.id, hasNewerMessages, submitPendingChatMessage],
  );

  const handleRemovePendingMessage = useCallback(
    (message: ChatMessage) => {
      removePendingMessageFromFeed(message.channelId, message.id);
      removeThreadPendingMessage(message.id);
    },
    [removePendingMessageFromFeed, removeThreadPendingMessage],
  );

  const handleReplyToLatestMessage = useCallback(() => {
    const latestRootMessage = [...messages]
      .reverse()
      .find((message) => !message.rootMessageId && !message.deletedAt && !chatMessageSendStatus(message));
    if (latestRootMessage) {
      void openThread(latestRootMessage.id, { focusComposer: true });
    }
  }, [messages, openThread]);

  const handleEditLatestOwnMessage = useCallback(() => {
    const latestOwnRootMessage = [...messages]
      .reverse()
      .find((message) => (
        !message.rootMessageId &&
        !message.deletedAt &&
        !chatMessageSendStatus(message) &&
        message.authorUserId === currentUser?.id
      ));
    if (!latestOwnRootMessage) {
      return;
    }
    requestScrollToLatest("auto");
    setEditingMessage(latestOwnRootMessage);
  }, [currentUser?.id, messages, requestScrollToLatest]);

  const handleReactToLatestMessage = useCallback(() => {
    const latestRootMessage = [...messages]
      .reverse()
      .find((message) => !message.rootMessageId && !message.deletedAt && !chatMessageSendStatus(message));
    if (!latestRootMessage) {
      notify("当前没有可添加表情的消息");
      return;
    }
    requestScrollToLatest("auto");
    window.requestAnimationFrame(() => {
      setReactionPickerRequest((current) => ({
        messageId: latestRootMessage.id,
        signal: current.signal + 1,
      }));
    });
  }, [messages, notify, requestScrollToLatest]);

  const handleEditMessage = useCallback(
    async (message: ChatMessage, body: string) => {
      const authSession = getActiveAuthSessionSnapshot();
      try {
        const response = await updateChatMessageRequest({ channelId: message.channelId, messageId: message.id, body });
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        if (response.channel) applyChannel(response.channel);
        applyMessage(response.message, { mutationFields: ["content"], updateOnly: true });
        setEditingMessage(null);
      } catch (error) {
        if (isAuthSessionSnapshotCurrent(authSession)) {
          notify(error instanceof Error ? error.message : "编辑消息失败");
        }
        throw error;
      }
    },
    [applyChannel, applyMessage, notify],
  );

  const handleDeleteMessage = useCallback(
    async (message: ChatMessage) => {
      const authSession = getActiveAuthSessionSnapshot();
      const response = await deleteChatMessageRequest({ channelId: message.channelId, messageId: message.id });
      if (!isAuthSessionSnapshotCurrent(authSession)) return;
      if (response.channel) applyChannel(response.channel);
      applyMessage(response.message, { mutationFields: ["content"], updateOnly: true });
    },
    [applyChannel, applyMessage],
  );

  const confirmDeleteMessage = useCallback(async () => {
    if (!deletingMessage || deleteSubmitting) return;
    const authSession = getActiveAuthSessionSnapshot();
    setDeleteSubmitting(true);
    try {
      await handleDeleteMessage(deletingMessage);
      if (isAuthSessionSnapshotCurrent(authSession)) {
        setDeletingMessage(null);
      }
    } catch (error) {
      if (isAuthSessionSnapshotCurrent(authSession)) {
        notify(error instanceof Error ? error.message : "删除消息失败");
      }
    } finally {
      if (isAuthSessionSnapshotCurrent(authSession)) {
        setDeleteSubmitting(false);
      }
    }
  }, [deleteSubmitting, deletingMessage, handleDeleteMessage, notify]);

  const handleCopyMessageLink = useCallback(async (message: ChatMessage) => {
    const url = `${window.location.origin}${chatMessageTargetPath({
      channelId: message.channelId,
      messageId: message.id,
      threadRootMessageId: message.rootMessageId,
    })}`;
    try {
      await navigator.clipboard.writeText(url);
      notify("已复制消息链接");
    } catch {
      notify(url);
    }
  }, [notify]);

  const handleCopyMessage = useCallback(async (message: ChatMessage) => {
    const payload = chatMessageClipboardPayload(message);
    if (!payload.text) {
      notify("没有可复制的消息内容");
      return;
    }
    try {
      await writeChatMessageClipboard(payload);
      notify("已复制消息");
    } catch {
      notify(payload.text);
    }
  }, [notify]);

  const confirmReactionConflictFromServer = useCallback(async (
    message: ChatMessage,
    emojiName: string,
    authSession: AuthSessionSnapshot,
    actorUserId?: string,
  ) => {
    const confirmScope = reactionConfirmScopeRef.current;
    const requestSeq = confirmScope.begin();
    try {
      let confirmed: ChatMessage | undefined;
      if (message.rootMessageId) {
        const threadResponse = await getChatThread(message.rootMessageId);
        confirmed = threadResponse.thread?.replies.find((item) => item.id === message.id);
      } else {
        const latestResponse = await getChatMessages({ channelId: message.channelId, limit: chatMessagePageSize });
        if (!isAuthSessionSnapshotCurrent(authSession) || !confirmScope.isActive(requestSeq)) return;
        confirmed = latestResponse.messages?.find((item) => item.id === message.id);
        if (!confirmed) {
          const contextResponse = await getChatMessageContext({
            channelId: message.channelId,
            limit: chatMessagePageSize,
            messageId: message.id,
          });
          confirmed = contextResponse.messages?.find((item) => item.id === message.id);
        }
      }
      if (!confirmed || !isAuthSessionSnapshotCurrent(authSession) || !confirmScope.isActive(requestSeq)) return;
      const { protectedFieldsByMessageId } = collectChatMessageProtectedFields([confirmed], requestSeq, {
        actorUserId,
        channelId: message.channelId,
      });
      observeChatAuthoritativeMessages([confirmed], requestSeq);
      const protectedEntries = protectedFieldsByMessageId?.get(confirmed.id);
      const resolvedMessage = protectedEntries?.length
        ? applyProtectedFieldEntries(confirmed, protectedEntries, actorUserId)
        : confirmed;
      const affectsSelfAck = Boolean(
        actorUserId && (
          message.acknowledgement?.recipientUserIds.includes(actorUserId) ||
          resolvedMessage.acknowledgement?.recipientUserIds.includes(actorUserId)
        ),
      );
      applyMessage(resolvedMessage, {
        actorUserId,
        mutationFields: affectsSelfAck ? ["selfReaction", "selfAcknowledgement"] : ["selfReaction"],
        reactionEmojiName: emojiName,
        updateOnly: true,
      });
    } catch {
      // Bounded single-attempt conflict reconciliation; keep authoritative state on failure.
    } finally {
      confirmScope.finish(requestSeq);
    }
  }, [applyMessage]);

  const handleReaction = useCallback(
    async (message: ChatMessage, emojiName: string, options: { mode?: "add" | "toggle" } = {}) => {
      const authSession = getActiveAuthSessionSnapshot();
      const actorUserId = currentUser?.id;
      const currentReaction = message.reactions.find((reaction) => reaction.emojiName === emojiName);
      const reacting = options.mode === "add" ? true : !currentReaction?.reactedByCurrentUser;
      const reactionLease = beginChatReactionMutation(message.id);
      const optimisticMessage = reacting === Boolean(currentReaction?.reactedByCurrentUser)
        ? message
        : optimisticToggleChatReaction(message, emojiName, actorUserId);
      const optimisticChangedSelfAck = Boolean(
        actorUserId &&
        optimisticMessage.acknowledgement !== message.acknowledgement &&
        message.acknowledgement?.recipientUserIds.includes(actorUserId),
      );
      const unmountCleanup = () => {
        if (optimisticMessage !== message && isAuthSessionSnapshotCurrent(authSession) && reactionLease.isActive()) {
          const revert = resolveChatReactionUnmountRevert({
            actorUserId,
            emojiName,
            messageId: message.id,
            mutationSeq: reactionLease.mutationSeq,
            optimisticChangedSelfAck,
            preClickMessage: message,
          });
          if (revert) {
            applyMessage(revert.message, {
              actorUserId,
              mutationFields: revert.fields,
              reactionEmojiName: emojiName,
              updateOnly: true,
            });
          }
        }
        reactionLease.release();
      };
      activeReactionCleanupsRef.current.add(unmountCleanup);
      if (optimisticMessage !== message) {
        applyMessage(optimisticMessage, {
          actorUserId,
          mutationFields: optimisticChangedSelfAck ? ["selfReaction", "selfAcknowledgement"] : ["selfReaction"],
          reactionEmojiName: emojiName,
          updateOnly: true,
        });
      }
      let needsServerConfirm = false;
      try {
        const response = await setChatReactionRequest({
          channelId: message.channelId,
          messageId: message.id,
          emojiName,
          reacting,
        });
        if (!isAuthSessionSnapshotCurrent(authSession) || !reactionLease.isActive()) return;
        const responseAffectsSelfAck = Boolean(
          actorUserId && (
            message.acknowledgement?.recipientUserIds.includes(actorUserId) ||
            response.message.acknowledgement?.recipientUserIds.includes(actorUserId)
          ),
        );
        const decision = resolveChatReactionSettlement({
          actorUserId,
          affectsSelfAck: responseAffectsSelfAck,
          emojiName,
          messageId: message.id,
          mutationSeq: reactionLease.mutationSeq,
          reacting,
          responseMessage: response.message,
        });
        if (decision.kind === "applyResponse") {
          applyMessage(response.message, {
            actorUserId,
            mutationFields: decision.fields,
            reactionEmojiName: emojiName,
            updateOnly: true,
          });
        } else if (decision.kind === "authoritativeTakeover") {
          if (decision.authoritativeFields.length > 0) {
            applyMessage(decision.authoritativeMessage, {
              actorUserId,
              mutationFields: decision.authoritativeFields,
              reactionEmojiName: emojiName,
              updateOnly: true,
            });
          }
          if (response.message.deletedAt || response.message.editedAt) {
            applyMessage(response.message, {
              actorUserId,
              mutationFields: ["content"],
              reactionEmojiName: emojiName,
              updateOnly: true,
            });
          }
          needsServerConfirm = decision.needsServerConfirm;
        } else if (response.message.deletedAt || response.message.editedAt) {
          applyMessage(response.message, {
            actorUserId,
            mutationFields: ["content"],
            reactionEmojiName: emojiName,
            updateOnly: true,
          });
        }
      } catch (error) {
        if (!isAuthSessionSnapshotCurrent(authSession) || !reactionLease.isActive()) return;
        const rollbackAffectsSelfAck = Boolean(
          actorUserId && message.acknowledgement?.recipientUserIds.includes(actorUserId),
        );
        const decision = resolveChatReactionSettlement({
          actorUserId,
          affectsSelfAck: rollbackAffectsSelfAck,
          emojiName,
          isRollback: true,
          messageId: message.id,
          mutationSeq: reactionLease.mutationSeq,
          reacting,
          responseMessage: message,
        });
        if (decision.kind === "applyResponse") {
          const rollbackFields = decision.fields.filter(
            (field) => field !== "selfAcknowledgement" || optimisticChangedSelfAck,
          );
          if (rollbackFields.length > 0) {
            applyMessage(message, {
              actorUserId,
              mutationFields: rollbackFields,
              reactionEmojiName: emojiName,
              updateOnly: true,
            });
          }
          notify(error instanceof Error ? error.message : "更新表情失败");
        } else if (decision.kind === "authoritativeTakeover") {
          if (decision.authoritativeFields.length > 0) {
            applyMessage(decision.authoritativeMessage, {
              actorUserId,
              mutationFields: decision.authoritativeFields,
              reactionEmojiName: emojiName,
              updateOnly: true,
            });
          }
          if (!decision.confirmedByNewerRead) {
            notify(error instanceof Error ? error.message : "更新表情失败");
          }
        } else {
          notify(error instanceof Error ? error.message : "更新表情失败");
        }
      } finally {
        activeReactionCleanupsRef.current.delete(unmountCleanup);
        reactionLease.release();
      }
      if (needsServerConfirm && isAuthSessionSnapshotCurrent(authSession)) {
        await confirmReactionConflictFromServer(message, emojiName, authSession, actorUserId);
      }
    },
    [applyMessage, confirmReactionConflictFromServer, currentUser?.id, notify],
  );

  const handleRequestAcknowledgement = useCallback(
    async (message: ChatMessage) => {
      const authSession = getActiveAuthSessionSnapshot();
      try {
        const response = await requestChatMessageAcknowledgementRequest({
          channelId: message.channelId,
          messageId: message.id,
        });
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        if (response.channel) applyChannel(response.channel);
        applyMessage(response.message, { mutationFields: ["acknowledgement"], updateOnly: true });
        await refreshChatUnreadSummary();
      } catch (error) {
        if (isAuthSessionSnapshotCurrent(authSession)) {
          notify(error instanceof Error ? error.message : "开启回执失败");
        }
      }
    },
    [applyChannel, applyMessage, notify, refreshChatUnreadSummary],
  );

  const handlePinMessage = useCallback(
    async (message: ChatMessage) => {
      const authSession = getActiveAuthSessionSnapshot();
      const pinned = !message.pinnedAt;
      applyMessage(optimisticSetChatMessagePinned(message, pinned, currentUser?.id), { mutationFields: ["pin"], updateOnly: true });
      try {
        const response = await setChatMessagePinRequest({
          channelId: message.channelId,
          messageId: message.id,
          pinned,
        });
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        applyMessage(response.message, { mutationFields: ["pin"], updateOnly: true });
        reconcilePinnedCollection(response.message, Boolean(message.pinnedAt));
      } catch (error) {
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        applyMessage(message, { mutationFields: ["pin"], updateOnly: true });
        notify(error instanceof Error ? error.message : "更新固定消息失败");
      }
    },
    [applyMessage, currentUser?.id, notify, reconcilePinnedCollection],
  );

  const handleSaveMessage = useCallback(
    async (message: ChatMessage) => {
      const authSession = getActiveAuthSessionSnapshot();
      const saved = !message.savedByCurrentUser;
      applyMessage(optimisticSetChatMessageSaved(message, saved), { mutationFields: ["save"], updateOnly: true });
      try {
        const response = await setChatMessageSavedRequest({
          channelId: message.channelId,
          messageId: message.id,
          saved,
        });
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        applyMessage(response.message, { mutationFields: ["save"], updateOnly: true });
        reconcileSavedCollection(response.message, message.savedByCurrentUser);
      } catch (error) {
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        applyMessage(message, { mutationFields: ["save"], updateOnly: true });
        notify(error instanceof Error ? error.message : "更新保存消息失败");
      }
    },
    [applyMessage, notify, reconcileSavedCollection],
  );

  return {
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
  };
}
