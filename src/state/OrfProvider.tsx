import { type ReactNode, useLayoutEffect, useState } from "react";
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
  DirectoryProvider,
  UiFeedbackProvider,
  useAttentionRealtime,
  useAuthSession,
  useDirectory,
  useRealtimeInvalidations,
  useUiFeedback,
  useUiFeedbackActions,
} from "./contexts";

export { authFailureMessage } from "./orfProviderAuth";
export {
  useAttentionRealtime,
  useAuthSession,
  useDirectory,
  useRealtimeInvalidations,
  useUiFeedback,
  useUiFeedbackActions,
};

function OrfSessionBoundary({ children }: { children: ReactNode }) {
  const { authSessionGeneration, authUserId, currentUser } = useAuthSession();
  const { closeModal } = useUiFeedbackActions();
  const [sessionState, setSessionState] = useState<{
    authSessionGeneration: number;
    generation: number;
    role: string | undefined;
    userId: string | null;
  }>(() => ({
    authSessionGeneration,
    generation: 0,
    role: currentUser?.role,
    userId: authUserId,
  }));

  const identityChanged =
    sessionState.userId !== authUserId
    || sessionState.authSessionGeneration !== authSessionGeneration;

  const sessionChanged = identityChanged || sessionState.role !== currentUser?.role;

  useLayoutEffect(() => {
    clearLegacyUnscopedChatDrafts();
    clearLegacyUnscopedPopoutPayloads();
    if (!sessionChanged) return;
    const previousUserId = sessionState.userId;
    clearReadModelCache();
    clearChatFeedSessionCache();
    clearPreparedVisualBackgrounds();
    if (previousUserId !== null && identityChanged) {
      closeModal();
      clearUserScopedStorage({ userId: previousUserId });
      clearWorkbenchNavigationMemory(previousUserId);
      void clearUserVisualBackgroundCache(previousUserId);
    }
    setSessionState((current) => ({
      authSessionGeneration,
      generation: current.generation + 1,
      role: currentUser?.role,
      userId: authUserId,
    }));
  }, [authSessionGeneration, authUserId, closeModal, currentUser?.role, identityChanged, sessionChanged, sessionState.userId]);

  if (sessionChanged) {
    return null;
  }

  const sessionKey = `${sessionState.generation}:${sessionState.authSessionGeneration}:${sessionState.userId ?? "anonymous"}`;
  return (
    <AttentionRealtimeProvider key={sessionKey}>
      <DirectoryProvider>
        {children}
      </DirectoryProvider>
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
