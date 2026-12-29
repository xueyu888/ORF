import { useCallback, useEffect, useRef, useState } from "react";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../../../state/authSessionGuard";
import {
  getChatThreads,
  getPinnedChatMessages,
  getSavedChatMessages,
  searchChat,
} from "../../../state/apiClient";
import type { ChatMessage, ChatSearchResult, ChatThreadSummary } from "../../../types/orf";
import {
  acknowledgeConfirmedSessionMessages,
  broadcastChatAuthoritativeMessages,
  collectChatMessageProtectedFields,
  createChatMessageSyncScope,
  filterChatMessagesUnavailableForSyncRequest,
  hasPendingChatFieldCollectionRetention,
  observeChatAuthoritativeMessages,
  observeChatThreadFollow,
  resolveChatThreadFollowing,
  subscribeChatAuthoritativeMessages,
  subscribeChatUnavailableMessages,
} from "../feed/chatMessageSyncTracker";
import {
  allChatMessageMutationFields,
  applySearchResultsMessages,
  applyThreadSummariesSyncMessages,
  applyThreadSummaryMessage,
  reconcileChatSearchResults,
  reconcileChatThreadSummaries,
  type ChatFeedMessageApplyOptions,
} from "../feed/chatModels";
import type { ActivePanel, ChatSearchScope, ChatSearchTypeFilter } from "./chatPanelTypes";

type UseChatPanelStateInput = {
  activeChannelId?: string | null;
  currentUserId?: string;
  notify: (message: string) => void;
};

function collectRetainedCollectionIds(messageIds: Iterable<string>, field: "pin" | "save") {
  let retainedIds: Set<string> | undefined;
  for (const messageId of messageIds) {
    if (!hasPendingChatFieldCollectionRetention(messageId, field)) continue;
    if (!retainedIds) retainedIds = new Set();
    retainedIds.add(messageId);
  }
  return retainedIds;
}

type ChatSearchInput = {
  query?: string;
  scope?: ChatSearchScope;
  type?: ChatSearchTypeFilter;
};

export function useChatPanelState({
  activeChannelId,
  currentUserId,
  notify,
}: UseChatPanelStateInput) {
  const [activePanel, setActivePanel] = useState<ActivePanel>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchScope, setSearchScope] = useState<ChatSearchScope>("all");
  const [searchType, setSearchType] = useState<ChatSearchTypeFilter>("all");
  const [searchResults, setSearchResults] = useState<ChatSearchResult[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchPerformed, setSearchPerformed] = useState(false);
  const [searchFocusSignal, setSearchFocusSignal] = useState(0);
  const [collectionResults, setCollectionResults] = useState<ChatSearchResult[]>([]);
  const [collectionLoading, setCollectionLoading] = useState(false);
  const [threadSummaries, setThreadSummaries] = useState<ChatThreadSummary[]>([]);
  const [threadSummariesLoading, setThreadSummariesLoading] = useState(false);
  const collectionRequestIdRef = useRef(0);
  const searchRequestIdRef = useRef(0);
  const threadSummariesRequestIdRef = useRef(0);
  const collectionSyncScopeRef = useRef(createChatMessageSyncScope());
  const searchSyncScopeRef = useRef(createChatMessageSyncScope());
  const threadSummariesSyncScopeRef = useRef(createChatMessageSyncScope());
  const collectionKindRef = useRef<"pins" | "saved" | null>(null);
  const pinnedCollectionChannelIdRef = useRef<string | null>(null);
  const currentSearchChannelIdRef = useRef<string | null>(null);

  useEffect(() => {
    collectionRequestIdRef.current += 1;
    searchRequestIdRef.current += 1;
    threadSummariesRequestIdRef.current += 1;
    collectionSyncScopeRef.current.releaseAll();
    searchSyncScopeRef.current.releaseAll();
    threadSummariesSyncScopeRef.current.releaseAll();
  }, [currentUserId]);

  useEffect(() => {
    const collectionSyncScope = collectionSyncScopeRef.current;
    const searchSyncScope = searchSyncScopeRef.current;
    const threadSummariesSyncScope = threadSummariesSyncScopeRef.current;
    return () => {
      collectionRequestIdRef.current += 1;
      searchRequestIdRef.current += 1;
      threadSummariesRequestIdRef.current += 1;
      collectionSyncScope.releaseAll();
      searchSyncScope.releaseAll();
      threadSummariesSyncScope.releaseAll();
    };
  }, []);

  const closePanel = useCallback(() => setActivePanel(null), []);

  const openSearchPanel = useCallback(() => {
    setActivePanel("search");
    setSearchFocusSignal((signal) => signal + 1);
  }, []);

  const openInfoPanel = useCallback(() => {
    setActivePanel("info");
  }, []);

  const openFilesPanel = useCallback(() => {
    setActivePanel("files");
  }, []);

  const updateSearchQuery = useCallback((value: string) => {
    searchRequestIdRef.current += 1;
    searchSyncScopeRef.current.releaseAll();
    setSearchQuery(value);
    setSearchResults([]);
    setSearchPerformed(false);
    setSearchLoading(false);
  }, []);

  const togglePanel = useCallback((panel: Exclude<ActivePanel, null>) => {
    setActivePanel((current) => (current === panel ? null : panel));
  }, []);

  const activateThreadPanel = useCallback(() => {
    setActivePanel("thread");
  }, []);

  const loadPinnedMessages = useCallback(async () => {
    if (!activeChannelId) return;
    collectionKindRef.current = "pins";
    pinnedCollectionChannelIdRef.current = activeChannelId;
    const requestId = collectionRequestIdRef.current + 1;
    collectionRequestIdRef.current = requestId;
    collectionSyncScopeRef.current.releaseAll();
    setActivePanel("pins");
    setCollectionResults([]);
    setCollectionLoading(true);
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = collectionSyncScopeRef.current.begin();
    try {
      const response = await getPinnedChatMessages(activeChannelId);
      if (!isAuthSessionSnapshotCurrent(authSession)) return;
      const availableResults = filterChatMessagesUnavailableForSyncRequest(
        response.results,
        (result) => result.message.id,
        requestSeq,
      );
      const incomingMessages = availableResults.map((result) => result.message);
      acknowledgeConfirmedSessionMessages(incomingMessages, requestSeq, { actorUserId: currentUserId });
      if (collectionRequestIdRef.current !== requestId) return;
      const { protectedFieldsByMessageId } = collectChatMessageProtectedFields(incomingMessages, requestSeq, {
        actorUserId: currentUserId,
      });
      observeChatAuthoritativeMessages(incomingMessages, requestSeq, { actorUserId: currentUserId });
      const retainedPinIds = collectRetainedCollectionIds(
        incomingMessages.map((message) => message.id),
        "pin",
      );
      setCollectionResults((current) => reconcileChatSearchResults(current, availableResults, {
        actorUserId: currentUserId,
        excludeDeleted: true,
        isFieldUnconfirmed: retainedPinIds ? (messageId) => retainedPinIds.has(messageId) : undefined,
        protectedFieldsByMessageId,
        requirePinned: true,
      }));
      broadcastChatAuthoritativeMessages(incomingMessages, "panel", {
        actorUserId: currentUserId,
        protectedFieldsByMessageId,
      });
    } catch (error) {
      if (isAuthSessionSnapshotCurrent(authSession) && collectionRequestIdRef.current === requestId) {
        notify(error instanceof Error ? error.message : "加载固定消息失败");
      }
    } finally {
      collectionSyncScopeRef.current.finish(requestSeq);
      if (isAuthSessionSnapshotCurrent(authSession) && collectionRequestIdRef.current === requestId) {
        setCollectionLoading(false);
      }
    }
  }, [activeChannelId, currentUserId, notify]);

  const loadSavedMessages = useCallback(async () => {
    collectionKindRef.current = "saved";
    pinnedCollectionChannelIdRef.current = null;
    const requestId = collectionRequestIdRef.current + 1;
    collectionRequestIdRef.current = requestId;
    collectionSyncScopeRef.current.releaseAll();
    setActivePanel("saved");
    setCollectionResults([]);
    setCollectionLoading(true);
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = collectionSyncScopeRef.current.begin();
    try {
      const response = await getSavedChatMessages();
      if (!isAuthSessionSnapshotCurrent(authSession)) return;
      const availableResults = filterChatMessagesUnavailableForSyncRequest(
        response.results,
        (result) => result.message.id,
        requestSeq,
      );
      const incomingMessages = availableResults.map((result) => result.message);
      acknowledgeConfirmedSessionMessages(incomingMessages, requestSeq, { actorUserId: currentUserId });
      if (collectionRequestIdRef.current !== requestId) return;
      const { protectedFieldsByMessageId } = collectChatMessageProtectedFields(incomingMessages, requestSeq, {
        actorUserId: currentUserId,
      });
      observeChatAuthoritativeMessages(incomingMessages, requestSeq, { actorUserId: currentUserId });
      const retainedSaveIds = collectRetainedCollectionIds(
        incomingMessages.map((message) => message.id),
        "save",
      );
      setCollectionResults((current) => reconcileChatSearchResults(current, availableResults, {
        actorUserId: currentUserId,
        excludeDeleted: true,
        isFieldUnconfirmed: retainedSaveIds ? (messageId) => retainedSaveIds.has(messageId) : undefined,
        protectedFieldsByMessageId,
        requireSaved: true,
      }));
      broadcastChatAuthoritativeMessages(incomingMessages, "panel", {
        actorUserId: currentUserId,
        protectedFieldsByMessageId,
      });
    } catch (error) {
      if (isAuthSessionSnapshotCurrent(authSession) && collectionRequestIdRef.current === requestId) {
        notify(error instanceof Error ? error.message : "加载已保存消息失败");
      }
    } finally {
      collectionSyncScopeRef.current.finish(requestSeq);
      if (isAuthSessionSnapshotCurrent(authSession) && collectionRequestIdRef.current === requestId) {
        setCollectionLoading(false);
      }
    }
  }, [currentUserId, notify]);

  const loadThreadSummaries = useCallback(async () => {
    const requestId = threadSummariesRequestIdRef.current + 1;
    threadSummariesRequestIdRef.current = requestId;
    threadSummariesSyncScopeRef.current.releaseAll();
    setActivePanel("threads");
    setThreadSummariesLoading(true);
    const authSession = getActiveAuthSessionSnapshot();
    const requestSeq = threadSummariesSyncScopeRef.current.begin();
    try {
      const response = await getChatThreads();
      if (!isAuthSessionSnapshotCurrent(authSession)) return;
      const availableThreads = filterChatMessagesUnavailableForSyncRequest(
        response.threads,
        (summary) => summary.rootMessage.id,
        requestSeq,
      );
      const incomingMessages = availableThreads.map((summary) => summary.rootMessage);
      acknowledgeConfirmedSessionMessages(incomingMessages, requestSeq, { actorUserId: currentUserId });
      if (threadSummariesRequestIdRef.current !== requestId) return;
      const { protectedFieldsByMessageId } = collectChatMessageProtectedFields(incomingMessages, requestSeq, {
        actorUserId: currentUserId,
      });
      const resolvedFollowingByRootId = new Map(
        availableThreads.map((summary) => [
          summary.rootMessage.id,
          resolveChatThreadFollowing(summary.rootMessage.id, summary.following, requestSeq),
        ]),
      );
      observeChatAuthoritativeMessages(incomingMessages, requestSeq, { actorUserId: currentUserId });
      for (const summary of availableThreads) {
        observeChatThreadFollow(summary.rootMessage.id, summary.following, requestSeq);
      }
      setThreadSummaries((current) => reconcileChatThreadSummaries(current, availableThreads, {
        actorUserId: currentUserId,
        protectedFieldsByMessageId,
        requireFollowing: true,
        resolveFollowing: (rootMessageId, following) => resolvedFollowingByRootId.get(rootMessageId) ?? following,
      }));
      broadcastChatAuthoritativeMessages(incomingMessages, "panel", {
        actorUserId: currentUserId,
        protectedFieldsByMessageId,
      });
    } catch (error) {
      if (isAuthSessionSnapshotCurrent(authSession) && threadSummariesRequestIdRef.current === requestId) {
        notify(error instanceof Error ? error.message : "加载话题收件箱失败");
      }
    } finally {
      threadSummariesSyncScopeRef.current.finish(requestSeq);
      if (isAuthSessionSnapshotCurrent(authSession) && threadSummariesRequestIdRef.current === requestId) {
        setThreadSummariesLoading(false);
      }
    }
  }, [currentUserId, notify]);

  const searchMessages = useCallback(
    async (input?: ChatSearchInput) => {
      const value = input?.query ?? searchQuery;
      const scope = input?.scope ?? searchScope;
      const type = input?.type ?? searchType;
      const requestId = searchRequestIdRef.current + 1;
      searchRequestIdRef.current = requestId;
      searchSyncScopeRef.current.releaseAll();
      setActivePanel("search");
      if (scope === "current" && !activeChannelId) {
        currentSearchChannelIdRef.current = null;
        setSearchResults([]);
        setSearchPerformed(false);
        setSearchLoading(false);
        return;
      }
      if (!value.trim()) {
        currentSearchChannelIdRef.current = scope === "current" ? activeChannelId ?? null : null;
        setSearchResults([]);
        setSearchPerformed(false);
        setSearchLoading(false);
        return;
      }
      if (scope === "current") {
        setSearchResults([]);
        setSearchPerformed(false);
      }
      currentSearchChannelIdRef.current = scope === "current" ? activeChannelId ?? null : null;
      setSearchLoading(true);
      const authSession = getActiveAuthSessionSnapshot();
      const requestSeq = searchSyncScopeRef.current.begin();
      try {
        const response = await searchChat({
          q: value,
          channelId: scope === "current" ? activeChannelId ?? undefined : undefined,
          type: type === "all" ? undefined : type,
        });
        if (!isAuthSessionSnapshotCurrent(authSession)) return;
        const availableResults = filterChatMessagesUnavailableForSyncRequest(
          response.results,
          (result) => result.message.id,
          requestSeq,
        );
        const incomingMessages = availableResults.map((result) => result.message);
        acknowledgeConfirmedSessionMessages(incomingMessages, requestSeq, { actorUserId: currentUserId });
        if (searchRequestIdRef.current !== requestId) return;
        const { protectedFieldsByMessageId } = collectChatMessageProtectedFields(incomingMessages, requestSeq, {
          actorUserId: currentUserId,
        });
        observeChatAuthoritativeMessages(incomingMessages, requestSeq, { actorUserId: currentUserId });
        setSearchResults((current) => reconcileChatSearchResults(current, availableResults, {
          actorUserId: currentUserId,
          excludeDeleted: true,
          protectedFieldsByMessageId,
        }));
        broadcastChatAuthoritativeMessages(incomingMessages, "panel", {
          actorUserId: currentUserId,
          protectedFieldsByMessageId,
        });
        setSearchPerformed(true);
      } catch (error) {
        if (isAuthSessionSnapshotCurrent(authSession) && searchRequestIdRef.current === requestId) {
          notify(error instanceof Error ? error.message : "搜索聊天失败");
        }
      } finally {
        searchSyncScopeRef.current.finish(requestSeq);
        if (isAuthSessionSnapshotCurrent(authSession) && searchRequestIdRef.current === requestId) {
          setSearchLoading(false);
        }
      }
    },
    [activeChannelId, currentUserId, notify, searchQuery, searchScope, searchType],
  );

  const applyPanelMessage = useCallback((
    message: ChatMessage,
    threadRootMessageId?: string | null,
    options: ChatFeedMessageApplyOptions = {},
  ) => {
    const actorUserId = options.actorUserId ?? currentUserId;
    const messagesById = new Map([[message.id, message]]);
    setThreadSummaries((items) => (
      items.some((summary) => summary.rootMessage.id === message.id || summary.rootMessage.id === message.rootMessageId)
        ? applyThreadSummaryMessage(
            items,
            message,
            actorUserId,
            activePanel === "thread" ? threadRootMessageId ?? null : null,
            options.mutationFields,
            options.reactionEmojiName,
            { source: options.source, updateOnly: options.updateOnly },
          )
        : items
    ));
    setSearchResults((items) => applySearchResultsMessages(items, messagesById, {
      actorUserId,
      excludeDeleted: true,
      mutationFields: options.mutationFields,
      reactionEmojiName: options.reactionEmojiName,
    }));
    setCollectionResults((items) => applySearchResultsMessages(items, messagesById, {
      actorUserId,
      excludeDeleted: true,
      mutationFields: options.mutationFields,
      reactionEmojiName: options.reactionEmojiName,
    }));
  }, [activePanel, currentUserId]);

  useEffect(() => {
    const unsubscribeAuthoritative = subscribeChatAuthoritativeMessages((
      authoritativeMessages,
      sourceView,
      actorUserId,
      mutationFields,
      reactionEmojiName,
    ) => {
      if (sourceView === "panel" || authoritativeMessages.length === 0) return;
      if (actorUserId && currentUserId && actorUserId !== currentUserId) return;
      const effectiveActorUserId = actorUserId ?? currentUserId;
      const effectiveFields = mutationFields ?? allChatMessageMutationFields;
      const isScopedMutation = sourceView === "mutation" && Boolean(mutationFields?.length);
      const isRollback = sourceView === "rollback";
      const messagesById = new Map<string, ChatMessage>();
      for (const message of authoritativeMessages) {
        messagesById.set(message.id, message);
      }
      setThreadSummaries((items) => applyThreadSummariesSyncMessages(items, messagesById, {
        actorUserId: effectiveActorUserId,
        mutationFields: effectiveFields,
        reactionEmojiName,
      }));
      setSearchResults((items) => applySearchResultsMessages(items, messagesById, {
        actorUserId: effectiveActorUserId,
        excludeDeleted: true,
        mutationFields: effectiveFields,
        reactionEmojiName,
      }));
      const collectionKind = collectionKindRef.current;
      const requirePinned = !isRollback && collectionKind === "pins" && (!isScopedMutation || effectiveFields.includes("pin"));
      const requireSaved = !isRollback && collectionKind === "saved" && (!isScopedMutation || effectiveFields.includes("save"));
      const retainedCollectionIds = requirePinned
        ? collectRetainedCollectionIds(messagesById.keys(), "pin")
        : requireSaved
          ? collectRetainedCollectionIds(messagesById.keys(), "save")
          : undefined;
      setCollectionResults((items) => applySearchResultsMessages(items, messagesById, {
        actorUserId: effectiveActorUserId,
        excludeDeleted: true,
        isFieldUnconfirmed: retainedCollectionIds ? (messageId) => retainedCollectionIds.has(messageId) : undefined,
        mutationFields: effectiveFields,
        reactionEmojiName,
        requirePinned,
        requireSaved,
      }));
    });
    const unsubscribeUnavailable = subscribeChatUnavailableMessages((event) => {
      if (event.actorUserId && currentUserId && event.actorUserId !== currentUserId) return;
      setThreadSummaries((items) => {
        const next = items.filter((item) => !event.messageIds.has(item.rootMessage.id));
        return next.length === items.length ? items : next;
      });
      setSearchResults((items) => {
        const next = items.filter((item) => !event.messageIds.has(item.message.id));
        return next.length === items.length ? items : next;
      });
      setCollectionResults((items) => {
        const next = items.filter((item) => !event.messageIds.has(item.message.id));
        return next.length === items.length ? items : next;
      });
    });
    return () => {
      unsubscribeAuthoritative();
      unsubscribeUnavailable();
    };
  }, [currentUserId]);

  const reconcileThreadFollow = useCallback((rootMessageId: string, following: boolean) => {
    if (following) return;
    setThreadSummaries((items) => items.filter((item) => item.rootMessage.id !== rootMessageId));
  }, []);

  const markThreadSummaryViewed = useCallback((rootMessageId: string) => {
    setThreadSummaries((items) => items.map((item) => (
      item.rootMessage.id === rootMessageId ? { ...item, unreadCount: 0, lastViewedAt: new Date().toISOString() } : item
    )));
  }, []);

  useEffect(() => {
    if (activePanel !== "pins") return;
    const channelId = activeChannelId ?? null;
    if (pinnedCollectionChannelIdRef.current === channelId) return;
    if (activeChannelId) {
      void loadPinnedMessages();
      return;
    }
    pinnedCollectionChannelIdRef.current = null;
    collectionRequestIdRef.current += 1;
    collectionSyncScopeRef.current.releaseAll();
    setCollectionResults([]);
    setCollectionLoading(false);
  }, [activeChannelId, activePanel, loadPinnedMessages]);

  useEffect(() => {
    if (activePanel !== "search" || searchScope !== "current") return;
    const channelId = activeChannelId ?? null;
    if (currentSearchChannelIdRef.current === channelId) return;
    if (activeChannelId && searchQuery.trim()) {
      void searchMessages({ query: searchQuery, scope: "current", type: searchType });
      return;
    }
    currentSearchChannelIdRef.current = channelId;
    searchRequestIdRef.current += 1;
    searchSyncScopeRef.current.releaseAll();
    setSearchResults([]);
    setSearchPerformed(false);
    setSearchLoading(false);
  }, [activeChannelId, activePanel, searchMessages, searchQuery, searchScope, searchType]);

  return {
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
    setSearchQuery: updateSearchQuery,
    setSearchScope,
    setSearchType,
    threadSummaries,
    threadSummariesLoading,
    togglePanel,
  };
}
