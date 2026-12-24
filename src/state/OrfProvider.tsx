import { type ReactNode, useLayoutEffect, useMemo, useState } from "react";
import { clearChatFeedSessionCache } from "../features/chat/chatFeedSessionCache";
import { clearWorkbenchNavigationMemory } from "../features/workbench-navigation";
import { clearUserScopedStorage } from "../utils/clientStorage";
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
  const { authUserId } = useAuthSession();
  const [readModelSessionUserId, setReadModelSessionUserId] = useState<string | null>(null);

  useLayoutEffect(() => {
    if (readModelSessionUserId === authUserId) return;
    const previousUserId = readModelSessionUserId;
    clearReadModelCache();
    clearChatFeedSessionCache();
    clearPreparedVisualBackgrounds();
    if (previousUserId !== null) {
      clearUserScopedStorage({ userId: previousUserId });
      clearWorkbenchNavigationMemory(previousUserId);
    }
    setReadModelSessionUserId(authUserId);
  }, [authUserId, readModelSessionUserId]);

  return readModelSessionUserId === authUserId ? <>{children}</> : null;
}

export function OrfProvider({ children }: { children: ReactNode }) {
  return (
    <UiFeedbackProvider>
      <AuthSessionProvider>
        <AttentionRealtimeProvider>
          <DomainDataProvider>
            <OrfSessionBoundary>{children}</OrfSessionBoundary>
          </DomainDataProvider>
        </AttentionRealtimeProvider>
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
