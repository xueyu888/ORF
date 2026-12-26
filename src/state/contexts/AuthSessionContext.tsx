import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { clearUserVisualBackgroundCache } from "../../features/appearance/background/visualBackgroundCache";
import { clearChatFeedSessionCache } from "../../features/chat/chatFeedSessionCache";
import { revokeOrfPushNotifications } from "../../features/push/orfPushRegistration";
import { clearWorkbenchNavigationMemory } from "../../features/workbench-navigation";
import type { OrfState, OrfUser } from "../../types/orf";
import {
  clearLegacyUnscopedChatDrafts,
  clearLegacyUnscopedPopoutPayloads,
  clearUserScopedStorage,
} from "../../utils/clientStorage";
import { subscribePersonalPreferencesChanged } from "../../utils/personalPreferences";
import { clearPreparedVisualBackgrounds } from "../../utils/visualBackgrounds";
import {
  API_AUTHENTICATION_EXPIRED_EVENT,
  apiJson,
  apiRequest,
  getCurrentUserAccess,
  getUserPreferences,
  type PermissionRulesResponse,
} from "../apiClient";
import {
  type ApiAuthenticationExpiryConfirmation,
  type AuthResult,
  authenticateWithPasswordRequest,
  authFailureMessage,
  executeLogoutTeardown,
  fetchCurrentAuthSession,
} from "../orfProviderAuth";
import {
  getActiveAuthSessionSnapshot,
  invalidateActiveAuthSession,
  isAuthSessionSnapshotCurrent,
  setActiveAuthSessionUser,
  type AuthSessionSnapshot,
} from "../authSessionGuard";
import { clearReadModelCache } from "../readModelCache";
import { useSetToastEnabled, useUiFeedbackActions } from "./UiFeedbackContext";

export type { AuthSessionSnapshot };

export interface AuthSessionContextValue {
  authSessionGeneration: number;
  authUserId: string | null;
  currentUser: OrfUser | null;
  permissionRules: OrfState["permissionRules"];
  authConnectionError: string | null;
  authReady: boolean;
  isAuthenticated: boolean;
  isApproved: boolean;
  isAdmin: boolean;
  getAuthSessionSnapshot: () => AuthSessionSnapshot;
  isAuthSessionCurrent: (expected: AuthSessionSnapshot) => boolean;
  login: (email: string, password: string) => Promise<AuthResult>;
  loginWithPassword: (email: string, password: string) => Promise<AuthResult>;
  registerWithPassword: (input: { name: string; email: string; password: string }) => Promise<AuthResult>;
  logout: () => void;
  refreshSession: () => Promise<void>;
  refreshCurrentUserAccess: () => Promise<void>;
  refreshPermissionRules: () => Promise<void>;
}

export interface AuthSessionSyncValue {
  syncCurrentUser: (user: OrfUser, options?: { ignorePresenceOnly?: boolean }) => void;
  syncPermissionRules: (
    rules: OrfState["permissionRules"],
    expectedSession: AuthSessionSnapshot,
  ) => boolean;
  clearSessionIfUserMatches: (userId: string) => void;
}

const AuthSessionContext = createContext<AuthSessionContextValue | null>(null);
const AuthSessionSyncContext = createContext<AuthSessionSyncValue | null>(null);

export { executeLogoutTeardown };

function sameSessionUserProfile(left: OrfUser | null, right: OrfUser) {
  if (!left) return false;
  return left.id === right.id
    && left.name === right.name
    && left.email === right.email
    && left.role === right.role
    && left.status === right.status
    && left.authLinked === right.authLinked
    && (left.avatarUrl ?? null) === (right.avatarUrl ?? null);
}

export function AuthSessionProvider({ children }: { children: ReactNode }) {
  const { notify } = useUiFeedbackActions();
  const setToastEnabled = useSetToastEnabled();
  const [currentUser, setCurrentUser] = useState<OrfUser | null>(null);
  const [permissionRules, setPermissionRules] = useState<OrfState["permissionRules"]>([]);
  const [authReady, setAuthReady] = useState(false);
  const [authConnectionError, setAuthConnectionError] = useState<string | null>(null);
  const [authSessionGeneration, setAuthSessionGeneration] = useState(
    () => getActiveAuthSessionSnapshot().generation,
  );
  const authenticationExpiryConfirmationRef = useRef<Promise<void> | null>(null);
  const accessRequest = useRef(0);
  const authSessionVersionRef = useRef(authSessionGeneration);
  const currentUserRef = useRef<OrfUser | null>(null);
  currentUserRef.current = currentUser;

  const authUserId = currentUser?.id ?? null;
  const isAuthenticated = currentUser !== null;
  const isApproved = currentUser?.status === "active";
  const isAdmin = currentUser?.role === "admin";

  const getAuthSessionSnapshot = useCallback<() => AuthSessionSnapshot>(() => ({
    generation: authSessionVersionRef.current,
    userId: currentUserRef.current?.id ?? null,
  }), []);

  const isAuthSessionCurrent = useCallback((expected: AuthSessionSnapshot) => (
    authSessionVersionRef.current === expected.generation
    && (currentUserRef.current?.id ?? null) === expected.userId
    && isAuthSessionSnapshotCurrent(expected)
  ), []);

  const applyAuthenticatedUser = useCallback((user: OrfUser) => {
    const previousUserId = currentUserRef.current?.id ?? null;
    if (previousUserId !== user.id) {
      const nextSession = setActiveAuthSessionUser(user.id);
      authSessionVersionRef.current = nextSession.generation;
      setAuthSessionGeneration(nextSession.generation);
      setPermissionRules([]);
    }
    currentUserRef.current = user;
    setCurrentUser(user);
  }, []);

  const clearAuthenticatedSession = useCallback(() => {
    if (currentUserRef.current !== null) {
      const nextSession = setActiveAuthSessionUser(null);
      authSessionVersionRef.current = nextSession.generation;
      setAuthSessionGeneration(nextSession.generation);
    }
    currentUserRef.current = null;
    setCurrentUser(null);
    setPermissionRules([]);
  }, []);

  const refreshSession = useCallback(async () => {
    const sessionVersion = authSessionVersionRef.current;
    try {
      const session = await fetchCurrentAuthSession();
      if (authSessionVersionRef.current !== sessionVersion) return;
      setAuthConnectionError(null);
      if (!session.authenticated) {
        clearAuthenticatedSession();
        return;
      }
      applyAuthenticatedUser(session.user);
    } catch (error) {
      if (authSessionVersionRef.current !== sessionVersion) return;
      setAuthConnectionError(authFailureMessage(error, "login"));
      clearAuthenticatedSession();
    } finally {
      setAuthReady(true);
    }
  }, [applyAuthenticatedUser, clearAuthenticatedSession]);

  const confirmApiAuthenticationExpired = useCallback(async (): Promise<ApiAuthenticationExpiryConfirmation> => {
    const sessionVersion = authSessionVersionRef.current;
    try {
      const session = await fetchCurrentAuthSession();
      if (authSessionVersionRef.current !== sessionVersion) {
        return currentUserRef.current ? "authenticated" : "expired";
      }
      setAuthConnectionError(null);
      if (!session.authenticated) {
        clearAuthenticatedSession();
        return "expired";
      }
      applyAuthenticatedUser(session.user);
      return "authenticated";
    } catch (error) {
      if (authSessionVersionRef.current !== sessionVersion) {
        return currentUserRef.current ? "authenticated" : "expired";
      }
      setAuthConnectionError(authFailureMessage(error, "login"));
      return "unavailable";
    }
  }, [applyAuthenticatedUser, clearAuthenticatedSession]);

  const authenticate = useCallback(
    async (path: "/api/auth/login" | "/api/auth/registration", body: unknown): Promise<AuthResult> => {
      const result = await authenticateWithPasswordRequest(path, body);
      if (result.ok) {
        applyAuthenticatedUser(result.user);
        setAuthConnectionError(null);
      }
      return result;
    },
    [applyAuthenticatedUser],
  );

  const loginWithPassword = useCallback(
    (email: string, password: string) => authenticate("/api/auth/login", { email, password }),
    [authenticate],
  );

  const registerWithPassword = useCallback(
    (input: { name: string; email: string; password: string }) => authenticate("/api/auth/registration", input),
    [authenticate],
  );

  const refreshCurrentUserAccess = useCallback(async () => {
    const session = getAuthSessionSnapshot();
    const request = ++accessRequest.current;
    const data = await getCurrentUserAccess();
    if (!isAuthSessionCurrent(session) || request !== accessRequest.current || data.user.id !== session.userId) return;
    applyAuthenticatedUser(data.user);
    setPermissionRules(data.permissionRules);
  }, [applyAuthenticatedUser, getAuthSessionSnapshot, isAuthSessionCurrent]);

  const refreshPermissionRules = useCallback(async () => {
    const sessionVersion = authSessionVersionRef.current;
    const expectedUserId = currentUserRef.current?.id ?? null;
    const request = ++accessRequest.current;
    const data = await apiJson<PermissionRulesResponse>("/api/permissions");
    if (authSessionVersionRef.current !== sessionVersion || currentUserRef.current?.id !== expectedUserId || request !== accessRequest.current) return;
    setPermissionRules(data.permissionRules);
  }, []);

  const logout = useCallback(() => {
    const loggingOutUserId = currentUserRef.current?.id ?? null;
    const nextSession = invalidateActiveAuthSession(null);
    authSessionVersionRef.current = nextSession.generation;
    setAuthSessionGeneration(nextSession.generation);
    currentUserRef.current = null;
    setCurrentUser(null);
    setPermissionRules([]);
    clearReadModelCache();
    clearChatFeedSessionCache();
    clearPreparedVisualBackgrounds();
    clearLegacyUnscopedChatDrafts();
    clearLegacyUnscopedPopoutPayloads();
    let backgroundCacheCleanup: Promise<boolean> = Promise.resolve(false);
    if (loggingOutUserId) {
      clearUserScopedStorage({ userId: loggingOutUserId });
      clearWorkbenchNavigationMemory(loggingOutUserId);
      backgroundCacheCleanup = clearUserVisualBackgroundCache(loggingOutUserId).catch(() => false);
    }
    void executeLogoutTeardown({
      backgroundCacheCleanup,
      redirectToAuth: () => window.location.assign("/auth"),
      revokePushNotifications: revokeOrfPushNotifications,
      revokeServerSession: () => apiRequest("/api/auth/logout", { method: "POST" }),
    });
  }, []);

  const syncCurrentUser = useCallback((user: OrfUser, options?: { ignorePresenceOnly?: boolean }) => {
    setCurrentUser((current) => {
      if (!current || current.id !== user.id) return current;
      if (options?.ignorePresenceOnly && sameSessionUserProfile(current, user)) {
        return current;
      }
      return user;
    });
  }, []);

  const syncPermissionRules = useCallback((
    rules: OrfState["permissionRules"],
    expectedSession: AuthSessionSnapshot,
  ) => {
    if (!expectedSession.userId || !isAuthSessionCurrent(expectedSession)) {
      return false;
    }
    accessRequest.current++;
    setPermissionRules(rules);
    return true;
  }, [isAuthSessionCurrent]);

  const clearSessionIfUserMatches = useCallback((userId: string) => {
    if (currentUserRef.current?.id === userId) {
      clearAuthenticatedSession();
    }
  }, [clearAuthenticatedSession]);

  useEffect(() => {
    void refreshSession();
  }, [refreshSession]);

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved) {
      if (!isAuthenticated) {
        setPermissionRules([]);
      }
      return undefined;
    }

    void refreshCurrentUserAccess().catch(() => undefined);
    return () => { accessRequest.current++; };
  }, [authReady, authUserId, isApproved, isAuthenticated, refreshCurrentUserAccess]);

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved || !authUserId) {
      setToastEnabled(true);
      return undefined;
    }

    let cancelled = false;
    const sessionVersion = authSessionVersionRef.current;
    const refreshPersonalPreferences = () => {
      void getUserPreferences({ userId: authUserId })
        .then((preferences) => {
          if (
            !cancelled
            && authSessionVersionRef.current === sessionVersion
            && currentUserRef.current?.id === authUserId
          ) {
            setToastEnabled(preferences.notificationDisplay.toastEnabled);
          }
        })
        .catch(() => undefined);
    };

    refreshPersonalPreferences();
    const unsubscribe = subscribePersonalPreferencesChanged(refreshPersonalPreferences);

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [authReady, authUserId, isApproved, isAuthenticated, setToastEnabled]);

  useEffect(() => {
    const handleAuthenticationExpired = () => {
      if (authenticationExpiryConfirmationRef.current) {
        return;
      }

      authenticationExpiryConfirmationRef.current = confirmApiAuthenticationExpired()
        .then((result) => {
          if (result === "expired") {
            notify("登录已失效，请重新登录。");
          } else if (result === "unavailable") {
            notify("登录状态暂时无法确认，请稍后重试。");
          }
        })
        .finally(() => {
          authenticationExpiryConfirmationRef.current = null;
        });
    };

    window.addEventListener(API_AUTHENTICATION_EXPIRED_EVENT, handleAuthenticationExpired);
    return () => window.removeEventListener(API_AUTHENTICATION_EXPIRED_EVENT, handleAuthenticationExpired);
  }, [confirmApiAuthenticationExpired, notify]);

  const syncValue = useMemo<AuthSessionSyncValue>(
    () => ({
      clearSessionIfUserMatches,
      syncCurrentUser,
      syncPermissionRules,
    }),
    [clearSessionIfUserMatches, syncCurrentUser, syncPermissionRules],
  );

  const value = useMemo<AuthSessionContextValue>(
    () => ({
      authConnectionError,
      authReady,
      authSessionGeneration,
      authUserId,
      currentUser,
      getAuthSessionSnapshot,
      isAdmin,
      isApproved,
      isAuthenticated,
      isAuthSessionCurrent,
      login: loginWithPassword,
      loginWithPassword,
      logout,
      permissionRules,
      refreshCurrentUserAccess,
      refreshPermissionRules,
      refreshSession,
      registerWithPassword,
    }),
    [
      authConnectionError,
      authReady,
      authSessionGeneration,
      authUserId,
      currentUser,
      getAuthSessionSnapshot,
      isAdmin,
      isApproved,
      isAuthenticated,
      isAuthSessionCurrent,
      loginWithPassword,
      logout,
      permissionRules,
      refreshCurrentUserAccess,
      refreshPermissionRules,
      refreshSession,
      registerWithPassword,
    ],
  );

  return (
    <AuthSessionSyncContext.Provider value={syncValue}>
      <AuthSessionContext.Provider value={value}>
        {children}
      </AuthSessionContext.Provider>
    </AuthSessionSyncContext.Provider>
  );
}

export function useAuthSession(): AuthSessionContextValue {
  const context = useContext(AuthSessionContext);
  if (!context) {
    throw new Error("useAuthSession must be used inside AuthSessionProvider");
  }
  return context;
}

export function useAuthSessionSync(): AuthSessionSyncValue {
  const context = useContext(AuthSessionSyncContext);
  if (!context) {
    throw new Error("useAuthSessionSync must be used inside AuthSessionProvider");
  }
  return context;
}
