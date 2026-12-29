import { createContext, type ReactNode, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { hasPermission } from "../../config/permissions";
import {
  attentionToastIntentFromNotification,
  attentionToastIntentFromWorkLogReminder,
  buildAttentionState,
  type AttentionToastIntent,
} from "../../features/attention/attentionModel";
import type { AttentionState } from "../../features/attention/attentionTypes";
import {
  isSafeChatNotificationTargetPath,
  prepareNativeChatNotifications,
  sendNativeChatNotification,
  subscribeNativeChatNotificationOpen,
} from "../../features/chat/chatNativeNotificationDelivery";
import {
  buildChatNativeNotificationDecision,
  buildChatRealtimeAttentionIntent,
  type ChatRealtimeAttentionIntent,
} from "../../features/chat/chatNativeNotificationModel";
import { getChatNativeNotificationViewState } from "../../features/chat/chatNativeNotificationViewState";
import {
  evictChatFeedChannelSnapshot,
  invalidateChatFeedPreviews,
  recordChatFeedAffectedMessages,
} from "../../features/chat/chatFeedSessionCache";
import { chatRealtimeReconciliationScope } from "../../features/chat/chatRealtimeReconciliation";
import {
  clearTabChatSyncCursors,
  getActiveChatSyncTeamId,
  getActiveChatSyncTeamSwitchEpoch,
  readChatSyncCursor,
  setActiveChatSyncTeamId,
  shouldCommitChatSyncResult,
  subscribeActiveChatSyncTeam,
  writeChatSyncCursor,
} from "../../features/chat/chatSyncCursor";
import {
  applyChatSyncRecoveryInvalidations,
  resolveChatSyncRecovery,
} from "../../features/chat/chatSyncRecovery";
import { invalidateChatBootstrap } from "../readModelQueries";
import { requestClientUpdateCheck } from "../../features/client-updates/clientUpdateCenterEvents";
import { prepareDesktopNotificationAvatar } from "../../features/desktop/desktopNotificationAvatar";
import {
  showDesktopToastIntent,
  subscribeDesktopTargetOpen,
  syncDesktopAttentionState,
  type DesktopToastIntent,
  type DesktopToastSource,
} from "../../features/desktop/desktopShellRuntime";
import type { AppAttentionState } from "../../features/interaction/appAttentionState";
import { useAppAttentionState } from "../../features/interaction/useAppAttentionState";
import { registerOrfPushNotifications } from "../../features/push/orfPushRegistration";
import { publishChatRealtimeEvent } from "../../features/realtime/chatRealtimeEventBus";
import { readModelInvalidationKey, recordReadModelInvalidation } from "../../features/realtime/readModelInvalidations";
import {
  buildChatRealtimeRecoveryState,
  type ChatRealtimeRecoveryState,
} from "../../features/realtime/realtimeRecoveryModel";
import { useRealtimeEvents } from "../../features/realtime/useRealtimeEvents";
import { useRealtimeReconciliation } from "../../features/realtime/useRealtimeReconciliation";
import { GlobalWorkLogReminderModal } from "../../features/work-logs/GlobalWorkLogReminderModal";
import type { AppNotification, ChatUnreadSummary, WorkLogReminderState } from "../../types/orf";
import type { ChatRealtimeEvent, ClientUpdateAvailable, OrfReadModelInvalidation } from "../../types/realtime";
import {
  getChatSync,
  getChatUnreadSummary,
  getWorkLogReminderState,
  snoozeWorkLogReminder as snoozeWorkLogReminderRequest,
} from "../apiClient";
import { useNotificationState } from "../orfProviderNotifications";
import { useAuthSession } from "./AuthSessionContext";

const emptyChatUnreadSummary: ChatUnreadSummary = {
  actionableMessageUnreadCount: 0,
  ackRequiredCount: 0,
  directMessageUnreadCount: 0,
  mainMentionCount: 0,
  mentionCount: 0,
  messageUnreadCount: 0,
  nextTarget: null,
  threadMentionCount: 0,
  threadUnreadCount: 0,
  totalUnreadCount: 0,
  unreadChannelCount: 0,
};

function chatRouteChannelIdFromPathname(pathname: string) {
  const match = /^\/chat\/([^/?#]+)/.exec(pathname);
  if (!match?.[1]) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export interface RealtimeInvalidationContextValue {
  readModelInvalidations: OrfReadModelInvalidation[];
  realtimeConnectionEpoch: number;
}

export interface AttentionRealtimeContextValue {
  attentionState: AttentionState;
  appAttentionState: AppAttentionState;
  readModelInvalidations: OrfReadModelInvalidation[];
  workLogReminderState: WorkLogReminderState | null;
  chatUnreadSummary: ChatUnreadSummary;
  chatRealtimeRecoveryState: ChatRealtimeRecoveryState;
  notifications: AppNotification[];
  unreadNotificationCount: number;
  markAllNotificationsRead: () => Promise<number>;
  markNotificationRead: (notificationId: string) => Promise<AppNotification>;
  refreshChatUnreadSummary: () => Promise<ChatUnreadSummary>;
  refreshWorkLogReminderState: () => Promise<void>;
  refreshNotifications: () => Promise<void>;
  snoozeWorkLogReminder: () => Promise<void>;
}

const RealtimeInvalidationContext = createContext<RealtimeInvalidationContextValue | null>(null);
const AttentionRealtimeContext = createContext<AttentionRealtimeContextValue | null>(null);

export function AttentionRealtimeProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const navigate = useNavigate();
  const { authReady, authSessionGeneration, authUserId, currentUser, isApproved, isAuthenticated, permissionRules } = useAuthSession();
  const canReadChat = hasPermission(currentUser, permissionRules, "chat.read");
  const appAttentionState = useAppAttentionState();

  const [readModelInvalidations, setReadModelInvalidations] = useState<OrfReadModelInvalidation[]>([]);
  const [workLogReminderState, setWorkLogReminderState] = useState<WorkLogReminderState | null>(null);
  const [chatUnreadSummary, setChatUnreadSummary] = useState<ChatUnreadSummary>(emptyChatUnreadSummary);
  const [chatRealtimeAttentionIntents, setChatRealtimeAttentionIntents] = useState<ChatRealtimeAttentionIntent[]>([]);
  const notifiedChatMessageIdsRef = useRef<string[]>([]);
  const chatRealtimeAttentionIntentsRef = useRef<ChatRealtimeAttentionIntent[]>([]);
  const requestChatAttentionRealtimeReconciliationRef = useRef<() => void>(() => undefined);
  const mountedRef = useRef(true);
  const activeUserIdRef = useRef<string | null>(authUserId);
  const previousUserIdRef = useRef<string | null>(authUserId);
  const sessionGenerationRef = useRef(0);
  const workLogReminderVersionRef = useRef(0);
  const latestAppliedWorkLogReminderVersionRef = useRef(0);
  const chatUnreadSummaryVersionRef = useRef(0);
  const latestAppliedChatUnreadSummaryVersionRef = useRef(0);

  activeUserIdRef.current = authUserId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionGenerationRef.current += 1;
    };
  }, []);

  const isCurrentSession = useCallback(
    (generation: number, expectedUserId: string | null) =>
      mountedRef.current
      && sessionGenerationRef.current === generation
      && activeUserIdRef.current === expectedUserId,
    [],
  );

  const {
    markAllNotificationsRead,
    markNotificationRead,
    notifications,
    receiveNotification,
    refreshNotifications,
    resetNotificationState,
    unreadNotificationCount,
  } = useNotificationState({ sessionKey: authUserId });

  useLayoutEffect(() => {
    if (previousUserIdRef.current === authUserId) return;
    previousUserIdRef.current = authUserId;
    sessionGenerationRef.current += 1;
    workLogReminderVersionRef.current = 0;
    latestAppliedWorkLogReminderVersionRef.current = 0;
    chatUnreadSummaryVersionRef.current = 0;
    latestAppliedChatUnreadSummaryVersionRef.current = 0;
    notifiedChatMessageIdsRef.current = [];
    chatRealtimeAttentionIntentsRef.current = [];
    resetNotificationState();
    setChatUnreadSummary(emptyChatUnreadSummary);
    setChatRealtimeAttentionIntents([]);
    setReadModelInvalidations([]);
    setWorkLogReminderState(null);
  }, [authUserId, resetNotificationState]);

  const currentPath = useMemo(
    () => `${location.pathname}${location.search}${location.hash}`,
    [location.hash, location.pathname, location.search],
  );

  const attentionState = useMemo(
    () => buildAttentionState({
      appAttentionState,
      authenticated: isAuthenticated && isApproved,
      chatRealtimeAttentionIntents,
      chatUnreadSummary,
      currentPath,
      currentUserId: currentUser?.id,
      notifications,
      workLogReminderState,
    }),
    [appAttentionState, chatRealtimeAttentionIntents, chatUnreadSummary, currentPath, currentUser?.id, isApproved, isAuthenticated, notifications, workLogReminderState],
  );

  const sendDesktopAttentionToastIntent = useCallback((toast: AttentionToastIntent, source: DesktopToastSource) => {
    const generation = sessionGenerationRef.current;
    const expectedUserId = activeUserIdRef.current;
    const intent: DesktopToastIntent = {
      body: toast.body,
      eventId: `${source}:${toast.id}`,
      level: toast.level,
      sender: toast.sender,
      source,
      targetPath: toast.targetPath,
      title: toast.title,
    };
    void prepareDesktopNotificationAvatar(intent)
      .then((preparedIntent) => {
        if (!isCurrentSession(generation, expectedUserId)) return;
        return showDesktopToastIntent(preparedIntent);
      })
      .catch(() => {
        if (!isCurrentSession(generation, expectedUserId)) return;
        return showDesktopToastIntent(intent);
      })
      .catch(() => undefined);
  }, [isCurrentSession]);

  const receiveRealtimeNotification = useCallback(
    (notification: AppNotification) => {
      receiveNotification(notification);
      const toastIntent = attentionToastIntentFromNotification({
        appAttentionState,
        currentPath,
        currentUserId: currentUser?.id,
        notification,
      });
      if (toastIntent) {
        sendDesktopAttentionToastIntent(toastIntent, "notification");
      }
    },
    [appAttentionState, currentPath, currentUser?.id, receiveNotification, sendDesktopAttentionToastIntent],
  );

  const receiveReadModelInvalidation = useCallback((invalidation: OrfReadModelInvalidation) => {
    const userId = activeUserIdRef.current;
    setReadModelInvalidations((items) => recordReadModelInvalidation(items, invalidation, userId));
  }, []);

  const receiveClientUpdateAvailable = useCallback((update: ClientUpdateAvailable) => {
    requestClientUpdateCheck({ releaseVersion: update.releaseVersion });
  }, []);

  const refreshWorkLogReminderState = useCallback(async () => {
    const generation = sessionGenerationRef.current;
    const expectedUserId = activeUserIdRef.current;
    const version = ++workLogReminderVersionRef.current;
    const response = await getWorkLogReminderState();
    if (!isCurrentSession(generation, expectedUserId) || version < latestAppliedWorkLogReminderVersionRef.current) {
      return;
    }
    latestAppliedWorkLogReminderVersionRef.current = version;
    setWorkLogReminderState(response.reminder);
  }, [isCurrentSession]);

  const snoozeWorkLogReminder = useCallback(async () => {
    const generation = sessionGenerationRef.current;
    const expectedUserId = activeUserIdRef.current;
    const version = ++workLogReminderVersionRef.current;
    const response = await snoozeWorkLogReminderRequest();
    if (!isCurrentSession(generation, expectedUserId)) {
      return;
    }
    latestAppliedWorkLogReminderVersionRef.current = Math.max(latestAppliedWorkLogReminderVersionRef.current, version);
    setWorkLogReminderState(response.reminder);
  }, [isCurrentSession]);

  const refreshChatUnreadSummary = useCallback(async (options?: { signal?: AbortSignal }) => {
    const generation = sessionGenerationRef.current;
    const expectedUserId = activeUserIdRef.current;
    const version = ++chatUnreadSummaryVersionRef.current;
    const summary = await getChatUnreadSummary(options);
    if (!isCurrentSession(generation, expectedUserId) || version < latestAppliedChatUnreadSummaryVersionRef.current) {
      return summary;
    }
    latestAppliedChatUnreadSummaryVersionRef.current = version;
    setChatUnreadSummary(summary);
    return summary;
  }, [isCurrentSession]);

  const reconcileAttentionSummaryState = useCallback(async (_request: unknown, signal?: AbortSignal) => {
    const generation = sessionGenerationRef.current;
    const requestUserId = currentUser?.id ?? null;
    const settledRealtimeEventIds = new Set(chatRealtimeAttentionIntentsRef.current.map((intent) => intent.eventId));
    await Promise.all([
      refreshChatUnreadSummary({ signal }),
      refreshNotifications({ signal }),
    ]);
    if (!isCurrentSession(generation, requestUserId)) return;
    if (settledRealtimeEventIds.size > 0) {
      const remainingIntents = chatRealtimeAttentionIntentsRef.current.filter((intent) => !settledRealtimeEventIds.has(intent.eventId));
      chatRealtimeAttentionIntentsRef.current = remainingIntents;
      setChatRealtimeAttentionIntents(remainingIntents);
    }
  }, [currentUser?.id, isCurrentSession, refreshChatUnreadSummary, refreshNotifications]);

  const reconcileChatSyncState = useCallback(async (request: { epoch: number; reason: string }, signal?: AbortSignal) => {
    const generation = sessionGenerationRef.current;
    const requestUserId = currentUser?.id ?? null;
    if (requestUserId && canReadChat) {
      const startTeamId = getActiveChatSyncTeamId(requestUserId);
      const startTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(requestUserId);
      const storedCursor = startTeamId
        ? readChatSyncCursor(requestUserId, { teamId: startTeamId })
        : null;
      const syncResult = await resolveChatSyncRecovery({
        fetchPage: getChatSync,
        signal,
        storedCursor,
      });
      if (!isCurrentSession(generation, requestUserId)) return;
      const currentTeamId = getActiveChatSyncTeamId(requestUserId);
      const currentTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(requestUserId);
      if (!shouldCommitChatSyncResult({
        aborted: signal?.aborted,
        currentTeamId,
        currentTeamSwitchEpoch,
        responseTeamId: syncResult.checkpoint.teamId,
        startTeamId,
        startTeamSwitchEpoch,
      })) {
        return;
      }
      const teamChanged = Boolean(startTeamId && syncResult.checkpoint.teamId !== startTeamId);
      // Commit team-scoped tab cursor and preserve exact affected IDs before any full disconnect widening.
      writeChatSyncCursor(
        requestUserId,
        { ...syncResult.checkpoint, mode: syncResult.mode },
        { teamId: syncResult.checkpoint.teamId },
      );
      if (teamChanged || !currentTeamId) {
        setActiveChatSyncTeamId(requestUserId, syncResult.checkpoint.teamId);
      }
      const forceFullAfterDisconnect =
        teamChanged ||
        request.reason === "online" ||
        (request.reason === "connection" && request.epoch > 1);
      applyChatSyncRecoveryInvalidations({
        evictChannel: evictChatFeedChannelSnapshot,
        forceFull: forceFullAfterDisconnect,
        invalidateBootstrap: invalidateChatBootstrap,
        invalidatePreviews: invalidateChatFeedPreviews,
        publishSync: (changes) => publishChatRealtimeEvent({ eventType: "sync", ...changes }),
        recordAffectedMessages: recordChatFeedAffectedMessages,
        syncChanges: syncResult.changes,
      });
    }
  }, [canReadChat, currentUser?.id, isCurrentSession]);

  const reserveChatNotification = useCallback((messageId: string) => {
    const messageIds = notifiedChatMessageIdsRef.current;
    if (messageIds.includes(messageId)) return false;
    messageIds.push(messageId);
    if (messageIds.length > 160) {
      messageIds.splice(0, messageIds.length - 160);
    }
    return true;
  }, []);

  const receiveRealtimeChatEvent = useCallback((event: ChatRealtimeEvent) => {
    const scope = chatRealtimeReconciliationScope(event.eventType);
    if (scope.bootstrap) invalidateChatBootstrap();
    if (event.eventType === "channel.archived") {
      evictChatFeedChannelSnapshot(event.channelId);
    } else if (scope.feed) {
      invalidateChatFeedPreviews([event.channelId]);
      if (event.messageId && !event.rootMessageId) {
        recordChatFeedAffectedMessages(event.channelId, [event.messageId]);
      }
    }
    publishChatRealtimeEvent(event);
    if (event.eventType === "typing") return;
    const viewState = getChatNativeNotificationViewState();
    const focus = {
      activeChannelId: viewState.activeChannelId ?? chatRouteChannelIdFromPathname(location.pathname),
      activeThreadRootMessageId: viewState.activeThreadRootMessageId,
      appFocused: appAttentionState.activelyViewed,
    };
    const attentionIntent = buildChatRealtimeAttentionIntent({
      currentUserId: currentUser?.id,
      event,
      focus,
    });
    if (attentionIntent) {
      const nextIntents = [
        attentionIntent,
        ...chatRealtimeAttentionIntentsRef.current.filter((intent) => intent.eventId !== attentionIntent.eventId),
      ].slice(0, 32);
      chatRealtimeAttentionIntentsRef.current = nextIntents;
      setChatRealtimeAttentionIntents(nextIntents);
    }
    const decision = buildChatNativeNotificationDecision({
      currentUserId: currentUser?.id,
      event,
      focus,
    });
    if (decision.action === "notify" && reserveChatNotification(decision.notification.messageId)) {
      void sendNativeChatNotification(decision.notification).catch(() => undefined);
    }
    requestChatAttentionRealtimeReconciliationRef.current();
  }, [appAttentionState.activelyViewed, currentUser?.id, location.pathname, reserveChatNotification]);

  const receiveWorkLogReminderRequired = useCallback((event: { reminder: WorkLogReminderState }) => {
    latestAppliedWorkLogReminderVersionRef.current = ++workLogReminderVersionRef.current;
    setWorkLogReminderState(event.reminder);
    const toastIntent = attentionToastIntentFromWorkLogReminder(event.reminder, {
      appAttentionState,
      currentPath,
    });
    if (toastIntent) {
      sendDesktopAttentionToastIntent(toastIntent, "worklog");
    }
  }, [appAttentionState, currentPath, sendDesktopAttentionToastIntent]);

  const receiveWorkLogReminderResolved = useCallback((event: { reminder: WorkLogReminderState }) => {
    latestAppliedWorkLogReminderVersionRef.current = ++workLogReminderVersionRef.current;
    setWorkLogReminderState(event.reminder);
  }, []);

  useEffect(() => subscribeNativeChatNotificationOpen((targetPath) => {
    if (isSafeChatNotificationTargetPath(targetPath)) {
      navigate(targetPath);
    }
  }), [navigate]);

  useEffect(() => subscribeDesktopTargetOpen((targetPath) => {
    navigate(targetPath);
  }), [navigate]);

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved) return;
    void prepareNativeChatNotifications().catch(() => undefined);
  }, [authReady, authUserId, isApproved, isAuthenticated]);

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved) return;
    void registerOrfPushNotifications((targetPath) => {
      navigate(targetPath);
    }).catch(() => undefined);
  }, [authReady, authUserId, isApproved, isAuthenticated, navigate]);

  const activeTeamSwitchEpoch = useSyncExternalStore(
    subscribeActiveChatSyncTeam,
    () => getActiveChatSyncTeamSwitchEpoch(authUserId),
    () => 0,
  );
  const reconcilerSessionKey = authUserId
    ? `${authUserId}:${authSessionGeneration}:${activeTeamSwitchEpoch}`
    : null;

  const realtimeConnectionState = useRealtimeEvents({
    enabled: authReady && isAuthenticated && isApproved,
    sessionKey: reconcilerSessionKey,
    onChatEvent: receiveRealtimeChatEvent,
    onClientUpdateAvailable: receiveClientUpdateAvailable,
    onNotification: receiveRealtimeNotification,
    onReadModelInvalidation: receiveReadModelInvalidation,
    onWorkLogReminderRequired: receiveWorkLogReminderRequired,
    onWorkLogReminderResolved: receiveWorkLogReminderResolved,
  });

  const chatSyncReconciliation = useRealtimeReconciliation({
    connected: realtimeConnectionState.status === "connected",
    connectionEpoch: realtimeConnectionState.connectionEpoch,
    enabled: authReady && isAuthenticated && isApproved,
    reconcile: reconcileChatSyncState,
    sessionKey: reconcilerSessionKey,
  });

  const chatAttentionReconciliation = useRealtimeReconciliation({
    connected: realtimeConnectionState.status === "connected",
    connectionEpoch: realtimeConnectionState.connectionEpoch,
    enabled: authReady && isAuthenticated && isApproved,
    reconcile: reconcileAttentionSummaryState,
    sessionKey: reconcilerSessionKey,
  });

  const requestAttentionRecovery = useCallback((reason: "focus" | "online" | "visibility") => {
    chatSyncReconciliation.request(reason);
    chatAttentionReconciliation.request(reason);
  }, [chatAttentionReconciliation.request, chatSyncReconciliation.request]);

  useEffect(() => {
    requestChatAttentionRealtimeReconciliationRef.current = () => {
      chatAttentionReconciliation.request("realtime-event");
    };
    return () => {
      requestChatAttentionRealtimeReconciliationRef.current = () => undefined;
    };
  }, [chatAttentionReconciliation.request]);

  const chatRealtimeRecoveryState = useMemo(
    () => buildChatRealtimeRecoveryState(realtimeConnectionState, chatSyncReconciliation.state),
    [chatSyncReconciliation.state, realtimeConnectionState],
  );

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved) return;
    const handleOnline = () => requestAttentionRecovery("online");
    const handleFocus = () => requestAttentionRecovery("focus");
    const handleVisibilityChange = () => {
      if (document.visibilityState === "visible") requestAttentionRecovery("visibility");
    };
    window.addEventListener("online", handleOnline);
    window.addEventListener("focus", handleFocus);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("focus", handleFocus);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [authReady, isApproved, isAuthenticated, requestAttentionRecovery]);

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved) {
      clearTabChatSyncCursors();
      resetNotificationState();
      setChatUnreadSummary(emptyChatUnreadSummary);
      chatRealtimeAttentionIntentsRef.current = [];
      setChatRealtimeAttentionIntents([]);
      setReadModelInvalidations([]);
      setWorkLogReminderState(null);
      return;
    }

    void refreshNotifications().catch(() => undefined);
    void refreshChatUnreadSummary().catch(() => undefined);
    void refreshWorkLogReminderState().catch(() => undefined);
  }, [
    authReady,
    authUserId,
    isApproved,
    isAuthenticated,
    refreshChatUnreadSummary,
    refreshNotifications,
    refreshWorkLogReminderState,
    resetNotificationState,
  ]);

  useEffect(() => {
    const payload = isAuthenticated && isApproved
      ? {
        badgeCount: attentionState.badgeCount,
        body: attentionState.body,
        count: attentionState.badgeCount,
        latestEventId: attentionState.latestEventId,
        latestTargetPath: attentionState.latestTargetPath,
        level: attentionState.level,
        reason: attentionState.reason,
        title: attentionState.title,
        workItemCount: attentionState.count,
      }
      : {
        badgeCount: 0,
        body: "",
        count: 0,
        latestEventId: null,
        latestTargetPath: null,
        level: "none" as const,
        reason: null,
        title: "ORF",
        workItemCount: 0,
      };
    void syncDesktopAttentionState(payload).catch(() => undefined);
  }, [attentionState, isApproved, isAuthenticated]);

  const notificationsInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "notifications"),
    [readModelInvalidations],
  );

  useEffect(() => {
    if (!notificationsInvalidationKey || !authReady || !isAuthenticated || !isApproved) return;
    void refreshNotifications().catch(() => undefined);
  }, [authReady, isApproved, isAuthenticated, notificationsInvalidationKey, refreshNotifications]);

  const invalidationValue = useMemo<RealtimeInvalidationContextValue>(
    () => ({
      readModelInvalidations,
      realtimeConnectionEpoch: realtimeConnectionState.connectionEpoch,
    }),
    [readModelInvalidations, realtimeConnectionState.connectionEpoch],
  );

  const value = useMemo<AttentionRealtimeContextValue>(
    () => ({
      appAttentionState,
      attentionState,
      chatRealtimeRecoveryState,
      chatUnreadSummary,
      markAllNotificationsRead,
      markNotificationRead,
      notifications,
      readModelInvalidations,
      refreshChatUnreadSummary,
      refreshNotifications,
      refreshWorkLogReminderState,
      snoozeWorkLogReminder,
      unreadNotificationCount,
      workLogReminderState,
    }),
    [
      appAttentionState,
      attentionState,
      chatRealtimeRecoveryState,
      chatUnreadSummary,
      markAllNotificationsRead,
      markNotificationRead,
      notifications,
      readModelInvalidations,
      refreshChatUnreadSummary,
      refreshNotifications,
      refreshWorkLogReminderState,
      snoozeWorkLogReminder,
      unreadNotificationCount,
      workLogReminderState,
    ],
  );

  return (
    <RealtimeInvalidationContext.Provider value={invalidationValue}>
      <AttentionRealtimeContext.Provider value={value}>
        {children}
        <GlobalWorkLogReminderModal
          reminder={workLogReminderState}
          onSnooze={snoozeWorkLogReminder}
        />
      </AttentionRealtimeContext.Provider>
    </RealtimeInvalidationContext.Provider>
  );
}

export function useAttentionRealtime(): AttentionRealtimeContextValue {
  const context = useContext(AttentionRealtimeContext);
  if (!context) {
    throw new Error("useAttentionRealtime must be used inside AttentionRealtimeProvider");
  }
  return context;
}

export function useRealtimeInvalidations(): RealtimeInvalidationContextValue {
  const context = useContext(RealtimeInvalidationContext);
  if (!context) {
    throw new Error("useRealtimeInvalidations must be used inside AttentionRealtimeProvider");
  }
  return context;
}
