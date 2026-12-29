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
  getChatMessage,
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
import type { ChatFeedViewportOwnership, PendingMainSend } from "./useChatFeedState";
import type { ChatFeedMessageApplyOptions } from "./useChatFeedMessageMutations";
import type { ChatPollCreateInput } from "../polls/chatPollModel";
import { chatMessageClipboardPayload, writeChatMessageClipboard } from "../references/chatMessageClipboard";
import {
  acknowledgeConfirmedSessionMessages,
  beginChatFieldMutation,
  beginChatReactionMutation,
  broadcastChatAuthoritativeMessages,
  collectChatMessageProtectedFields,
  createChatMessageSyncScope,
  observeChatAuthoritativeMessages,
  recordChatMessageMutation,
  resolveChatReactionRevert,
  resolveChatReactionSettlement,
} from "./chatMessageSyncTracker";
import {
  applyProtectedFieldEntries,
  chatMessagePendingSend,
  chatMessageSendStatus,
  createPendingChatMessage,
  optimisticSetChatMessagePinned,
  optimisticSetChatMessageSaved,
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
  markThreadPendingMessageSendError: (pendingMessageId: string, error: ChatMessageSendError) => "inactive" | "hidden" | "visible" | void;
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
  prepareChannelForMainSend?: (channelId: string) => PendingMainSend | undefined;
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
  prepareChannelForMainSend,
  refreshChatUnreadSummary,
  removePendingMessageFromFeed,
  removeThreadPendingMessage,
  requestScrollToLatest,
  resolvePendingMessageInFeed,
  resolveThreadPendingMessage,
}: UseChatMessageActionsInput) {
  const [editingMessage, setEditingMessage] = useState<ChatMessage | null>(null);
  const isMountedRef = useRef(true);
  const activeReactionCleanupsRef = useRef<Set<() => void>>(new Set());
  const reactionConfirmScopeRef = useRef(createChatMessageSyncScope());

  useEffect(() => {
    isMountedRef.current = true;
    const cleanups = activeReactionCleanupsRef.current;
    const confirmScope = reactionConfirmScopeRef.current;
    return () => {
      isMountedRef.current = false;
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
      options: { pendingWindow?: PendingMainSend; sendToken?: MainMessageSendReadToken } = {},
    ) => {
      const pendingSend = chatMessagePendingSend(pendingMessage);
      if (!pendingSend) return;
      const originChannelId = pendingSend.channelId;
      const viewportOwnership = options.pendingWindow?.ownership ?? captureFeedViewportOwnership(originChannelId);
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
          if (options.pendingWindow) {
            void loadLatestMessages("auto", { requiredMessageId: response.message.id, viewportOwnership });
          } else if (!pendingSend.rootMessageId) {
            requestScrollToLatest("auto", { viewportOwnership });
          }
        })
        .catch((error) => {
          if (!isAuthSessionSnapshotCurrent(authSession)) return;
          options.pendingWindow?.cancel();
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
          const threadDeliveryOutcome = markThreadPendingMessageSendError(pendingMessage.id, failure);
          if (
            (!pendingSend.rootMessageId && deliveryOutcome === "hidden") ||
            (pendingSend.rootMessageId && threadDeliveryOutcome === "hidden")
          ) {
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
      let pendingWindow: PendingMainSend | undefined;
      if (rootMessageId) {
        appendThreadReply(pendingMessage);
      } else {
        pendingWindow = prepareChannelForMainSend?.(channelId);
        sendToken = onMainMessageSendStart?.(channelId, { sendId: pendingMessage.id });
        applyPendingMessageToFeed(pendingMessage);
        if (activeChannel?.id === channelId && !hasNewerMessages && !pendingWindow) {
          requestScrollToLatest("auto");
        }
      }
      submitPendingChatMessage(pendingMessage, { pendingWindow, sendToken });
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
      prepareChannelForMainSend,
      requestScrollToLatest,
      submitPendingChatMessage,
    ],
  );

  const handleCreatePoll = useCallback(async (input: ChatPollCreateInput) => {
    if (!activeChannel) throw new Error("当前频道不可用");
    const channelId = activeChannel.id;
    const pendingWindow = prepareChannelForMainSend?.(channelId);
    const viewportOwnership = pendingWindow?.ownership ?? captureFeedViewportOwnership(channelId);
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
      if (pendingWindow) {
        void loadLatestMessages("auto", { requiredMessageId: response.message.id, viewportOwnership });
      } else {
        requestScrollToLatest("auto", { viewportOwnership });
      }
    } catch (error) {
      pendingWindow?.cancel();
      if (sendToken && isAuthSessionSnapshotCurrent(authSession)) {
        onMainMessageSendFailed?.(channelId, sendToken);
      }
      throw error;
    }
  }, [activeChannel, applyChannel, applyMessage, captureFeedViewportOwnership, loadLatestMessages, onMainMessageSendFailed, onMainMessageSendStart, onMainMessageSent, prepareChannelForMainSend, requestScrollToLatest]);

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
        pendingWindow: message.rootMessageId ? undefined : prepareChannelForMainSend?.(message.channelId),
      });
    },
    [prepareChannelForMainSend, submitPendingChatMessage],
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
      void openThread(latestRootMessage.id, { channelId: latestRootMessage.channelId, focusComposer: true });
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
    emojiNames: readonly string[],
    authSession: AuthSessionSnapshot,
    actorUserId?: string,
  ) => {
    const targetEmojis = Array.from(new Set(emojiNames.filter(Boolean)));
    if (targetEmojis.length === 0) return;
    const confirmScope = reactionConfirmScopeRef.current;
    const requestSeq = confirmScope.begin();
    try {
      const { message: confirmed } = await getChatMessage({
        channelId: message.channelId,
        messageId: message.id,
      });
      if (!confirmed || !isAuthSessionSnapshotCurrent(authSession)) return;
      acknowledgeConfirmedSessionMessages([confirmed], requestSeq, {
        actorUserId,
        fields: ["reaction", "acknowledgement"],
      });
      if (!confirmScope.isActive(requestSeq)) return;
      const { protectedFieldsByMessageId } = collectChatMessageProtectedFields([confirmed], requestSeq, {
        actorUserId,
        channelId: message.channelId,
      });
      observeChatAuthoritativeMessages([confirmed], requestSeq, {
        actorUserId,
        fields: ["reaction", "acknowledgement"],
      });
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
      targetEmojis.forEach((targetEmoji, index) => {
        const isLast = index === targetEmojis.length - 1;
        applyMessage(resolvedMessage, {
          actorUserId,
          mutationFields: isLast && affectsSelfAck ? ["selfReaction", "selfAcknowledgement"] : ["selfReaction"],
          reactionEmojiName: targetEmoji,
          source: "sync",
          updateOnly: true,
        });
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
      const reactionLease = beginChatReactionMutation(message, emojiName, reacting, actorUserId);
      const optimisticAffectsSelfAck = Boolean(
        actorUserId && reactionLease.optimisticMessage.acknowledgement?.recipientUserIds.includes(actorUserId),
      );
      const unmountCleanup = () => {
        if (isAuthSessionSnapshotCurrent(authSession) && reactionLease.isActive()) {
          const revert = resolveChatReactionRevert({
            actorUserId,
            emojiName,
            messageId: message.id,
            mutationSeq: reactionLease.mutationSeq,
            reacting,
          });
          if (revert && revert.fields.length > 0) {
            applyMessage(revert.message, {
              actorUserId,
              mutationFields: revert.fields,
              reactionEmojiName: emojiName,
              source: "sync",
              updateOnly: true,
            });
          }
        }
        reactionLease.release();
      };
      activeReactionCleanupsRef.current.add(unmountCleanup);
      if (reactionLease.optimisticMessage !== message) {
        applyMessage(reactionLease.optimisticMessage, {
          actorUserId,
          mutationFields: optimisticAffectsSelfAck ? ["selfReaction", "selfAcknowledgement"] : ["selfReaction"],
          reactionEmojiName: emojiName,
          source: "sync",
          updateOnly: true,
        });
      }
      let needsServerConfirm = false;
      let confirmEmojiNames: string[] = [emojiName];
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
          responseMessage: response.message,
        });
        if (decision.kind === "applyResponse") {
          if (decision.hasPendingOverlay) {
            recordChatMessageMutation(decision.confirmedMessage, decision.fields, emojiName);
            applyMessage(decision.displayMessage, {
              actorUserId,
              mutationFields: decision.displayFields,
              reactionEmojiName: emojiName,
              source: "sync",
              updateOnly: true,
            });
          } else {
            applyMessage(decision.confirmedMessage, {
              actorUserId,
              mutationFields: decision.fields,
              reactionEmojiName: emojiName,
              updateOnly: true,
            });
          }
          needsServerConfirm = decision.needsServerConfirm;
          if (decision.confirmEmojiNames?.length) confirmEmojiNames = decision.confirmEmojiNames;
        } else if (decision.kind === "authoritativeTakeover") {
          if (decision.authoritativeFields.length > 0) {
            applyMessage(decision.authoritativeMessage, {
              actorUserId,
              mutationFields: decision.authoritativeFields,
              reactionEmojiName: emojiName,
              source: "sync",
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
        const revert = resolveChatReactionRevert({
          actorUserId,
          emojiName,
          messageId: message.id,
          mutationSeq: reactionLease.mutationSeq,
          reacting,
        });
        if (revert && revert.fields.length > 0) {
          applyMessage(revert.message, {
            actorUserId,
            mutationFields: revert.fields,
            reactionEmojiName: emojiName,
            source: "sync",
            updateOnly: true,
          });
        }
        if (!revert?.confirmedByNewerRead) {
          notify(error instanceof Error ? error.message : "更新表情失败");
        }
      } finally {
        activeReactionCleanupsRef.current.delete(unmountCleanup);
        reactionLease.release();
      }
      if (needsServerConfirm && isAuthSessionSnapshotCurrent(authSession)) {
        await confirmReactionConflictFromServer(message, confirmEmojiNames, authSession, actorUserId);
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

  const executeFieldMutation = useCallback(
    async (
      message: ChatMessage,
      field: "pin" | "save",
      optimistic: ChatMessage,
      request: () => Promise<{ message: ChatMessage }>,
      errorFallback: string,
    ) => {
      const authSession = getActiveAuthSessionSnapshot();
      const fieldLease = beginChatFieldMutation(message, field, optimistic);
      applyMessage(optimistic, {
        mutationFields: [field],
        source: "sync",
        updateOnly: true,
      });
      try {
        const response = await request();
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        const decision = fieldLease.resolveConfirm(response.message);
        if (decision.kind === "applyResponse") {
          applyMessage(decision.displayMessage, {
            mutationFields: [field],
            source: "sync",
            updateOnly: true,
          });
          if (decision.hasPendingOverlay) {
            if (response.message.deletedAt || response.message.editedAt) {
              applyMessage(response.message, { mutationFields: ["content"], updateOnly: true });
            }
          } else {
            broadcastChatAuthoritativeMessages([decision.confirmedMessage], "mutation", {
              actorUserId: currentUser?.id,
              mutationFields: [field],
            });
          }
        } else if (response.message.deletedAt || response.message.editedAt) {
          applyMessage(response.message, { mutationFields: ["content"], updateOnly: true });
        }
      } catch (error) {
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        const revert = fieldLease.resolveRevert();
        if (revert.kind === "apply") {
          applyMessage(revert.message, { mutationFields: [field], source: "sync", updateOnly: true });
          broadcastChatAuthoritativeMessages([revert.message], revert.sourceView, {
            actorUserId: currentUser?.id,
            mutationFields: [field],
          });
        }
        if (isMountedRef.current) {
          notify(error instanceof Error ? error.message : errorFallback);
        }
      } finally {
        fieldLease.release();
      }
    },
    [applyMessage, currentUser?.id, notify],
  );

  const handlePinMessage = useCallback(
    (message: ChatMessage) => {
      const pinned = !message.pinnedAt;
      return executeFieldMutation(
        message,
        "pin",
        optimisticSetChatMessagePinned(message, pinned, currentUser?.id),
        () => setChatMessagePinRequest({ channelId: message.channelId, messageId: message.id, pinned }),
        "更新固定消息失败",
      );
    },
    [currentUser?.id, executeFieldMutation],
  );

  const handleSaveMessage = useCallback(
    (message: ChatMessage) => {
      const saved = !message.savedByCurrentUser;
      return executeFieldMutation(
        message,
        "save",
        optimisticSetChatMessageSaved(message, saved),
        () => setChatMessageSavedRequest({ channelId: message.channelId, messageId: message.id, saved }),
        "更新保存消息失败",
      );
    },
    [executeFieldMutation],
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
