import { type ReactNode, useLayoutEffect, useMemo, useState } from "react";
import { clearUserVisualBackgroundCache } from "../features/appearance/background/visualBackgroundCache";
import { clearChatFeedSessionCache } from "../features/chat/chatFeedSessionCache";
import { clearWorkbenchNavigationMemory } from "../features/workbench-navigation";
import {
  clearLegacyUnscopedChatDrafts,
  clearLegacyUnscopedPopoutPayloads,
  clearUserScopedStorage,
} from "../utils/clientStorage";
import { clearPreparedVisualBackgrounds } from "../utils/visualBackgrounds";
import { clearReadModelCache } from "./readModelCache";
import {
  AttentionRealtimeProvider,
  AuthSessionProvider,
  DomainDataProvider,
  UiFeedbackProvider,
  useAttentionRealtime,
  useAuthSession,
  useOrfDomainData,
  useRealtimeInvalidations,
  useUiFeedback,
  useUiFeedbackActions,
  type AttentionRealtimeContextValue,
  type AuthSessionContextValue,
  type DomainDataContextValue,
  type UiFeedbackContextValue,
} from "./contexts";

export { authFailureMessage } from "./orfProviderAuth";
export {
  useAttentionRealtime,
  useAuthSession,
  useOrfDomainData,
  useRealtimeInvalidations,
  useUiFeedback,
  useUiFeedbackActions,
};

export type OrfContextValue = DomainDataContextValue &
  Pick<
    AuthSessionContextValue,
    | "currentUser"
    | "authConnectionError"
    | "authReady"
    | "isAuthenticated"
    | "isApproved"
    | "isAdmin"
    | "loginWithPassword"
    | "registerWithPassword"
    | "logout"
  > &
  AttentionRealtimeContextValue &
  Pick<UiFeedbackContextValue, "modal" | "toasts" | "openModal" | "closeModal" | "notify" | "removeToast">;

function OrfSessionBoundary({ children }: { children: ReactNode }) {
  const { authSessionGeneration, authUserId } = useAuthSession();
  const { closeModal } = useUiFeedbackActions();
  const [sessionState, setSessionState] = useState<{
    authSessionGeneration: number;
    generation: number;
    userId: string | null;
  }>(() => ({
    authSessionGeneration,
    generation: 0,
    userId: authUserId,
  }));

  const sessionChanged =
    sessionState.userId !== authUserId
    || sessionState.authSessionGeneration !== authSessionGeneration;

  useLayoutEffect(() => {
    clearLegacyUnscopedChatDrafts();
    clearLegacyUnscopedPopoutPayloads();
    if (!sessionChanged) return;
    const previousUserId = sessionState.userId;
    clearReadModelCache();
    clearChatFeedSessionCache();
    clearPreparedVisualBackgrounds();
    if (previousUserId !== null) {
      closeModal();
      clearUserScopedStorage({ userId: previousUserId });
      clearWorkbenchNavigationMemory(previousUserId);
      void clearUserVisualBackgroundCache(previousUserId);
    }
    setSessionState((current) => ({
      authSessionGeneration,
      generation: current.generation + 1,
      userId: authUserId,
    }));
  }, [authSessionGeneration, authUserId, closeModal, sessionChanged, sessionState.userId]);

  if (sessionChanged) {
    return null;
  }

  const sessionKey = `${sessionState.generation}:${sessionState.authSessionGeneration}:${sessionState.userId ?? "anonymous"}`;
  return (
    <AttentionRealtimeProvider key={sessionKey}>
      <DomainDataProvider key={sessionKey}>
        {children}
      </DomainDataProvider>
    </AttentionRealtimeProvider>
  );
}

export function OrfProvider({ children }: { children: ReactNode }) {
  return (
    <UiFeedbackProvider>
      <AuthSessionProvider>
        <OrfSessionBoundary>{children}</OrfSessionBoundary>
      </AuthSessionProvider>
    </UiFeedbackProvider>
  );
}

export function useOrf(): OrfContextValue {
  const auth = useAuthSession();
  const ui = useUiFeedback();
  const attention = useAttentionRealtime();
  const domain = useOrfDomainData();

  return useMemo<OrfContextValue>(
    () => ({
      ...domain,
      currentUser: auth.currentUser,
      authConnectionError: auth.authConnectionError,
      authReady: auth.authReady,
      isAuthenticated: auth.isAuthenticated,
      isApproved: auth.isApproved,
      isAdmin: auth.isAdmin,
      loginWithPassword: auth.loginWithPassword,
      registerWithPassword: auth.registerWithPassword,
      logout: auth.logout,
      attentionState: attention.attentionState,
      appAttentionState: attention.appAttentionState,
      readModelInvalidations: attention.readModelInvalidations,
      systemBroadcasts: attention.systemBroadcasts,
      workLogReminderState: attention.workLogReminderState,
      chatUnreadSummary: attention.chatUnreadSummary,
      chatRealtimeRecoveryState: attention.chatRealtimeRecoveryState,
      notifications: attention.notifications,
      unreadNotificationCount: attention.unreadNotificationCount,
      markAllNotificationsRead: attention.markAllNotificationsRead,
      markNotificationRead: attention.markNotificationRead,
      dismissSystemBroadcast: attention.dismissSystemBroadcast,
      refreshChatUnreadSummary: attention.refreshChatUnreadSummary,
      refreshWorkLogReminderState: attention.refreshWorkLogReminderState,
      refreshNotifications: attention.refreshNotifications,
      snoozeWorkLogReminder: attention.snoozeWorkLogReminder,
      modal: ui.modal,
      toasts: ui.toasts,
      openModal: ui.openModal,
      closeModal: ui.closeModal,
      notify: ui.notify,
      removeToast: ui.removeToast,
    }),
    [attention, auth, domain, ui],
  );
}
