import { type Dispatch, type SetStateAction, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { apiJson, type CurrentUserAccessData, type PermissionRulesResponse, type TaskManagementData, type UsersResponse } from "./apiClient";
import { loadEmptyOrfStateSnapshot, normalizeState } from "./orfStateSnapshot";
import { taskManagementPathForRole } from "./orfDataLoading";
import { mergeUserDisplayProfiles, userDisplayProfilesFromUsers } from "../domain/userDisplayProfile";
import { invalidateReportsPage } from "./readModelQueries";
import { getDesktopSystemIdleSnapshot, getDesktopWindowState, isDesktopShellAvailable } from "../features/desktop/desktopShellRuntime";
import { readBrowserDocumentAttentionSnapshot } from "../features/interaction/appAttentionState";
import { getRealtimeClientId } from "../features/realtime/realtimeClientId";
import type { CommentThread, OrfState, OrfUser, UserPresenceActivityInput, UserRole } from "../types/orf";

const ONLINE_ACTIVITY_THROTTLE_MS = 60_000;
const PRESENCE_HEARTBEAT_MS = 60_000;

type OnlineActivityResponse = { ok: boolean; lastOnlineAt?: string | null };

export type TaskManagementLoadStatus = "idle" | "loading" | "ready" | "error";

async function buildPresenceActivityPayload(lastInteractionAt: string | null): Promise<UserPresenceActivityInput> {
  const browserSnapshot = readBrowserDocumentAttentionSnapshot();
  const payload: UserPresenceActivityInput = {
    clientId: getRealtimeClientId(),
    documentFocused: browserSnapshot.documentFocused,
    documentVisible: browserSnapshot.visibilityState === "visible",
    lastInteractionAt,
    occurredAt: new Date().toISOString(),
    source: isDesktopShellAvailable() ? "desktop" : "browser",
  };

  if (!isDesktopShellAvailable()) return payload;

  const [windowStateResult, idleResult] = await Promise.all([
    getDesktopWindowState().catch(() => null),
    getDesktopSystemIdleSnapshot().catch(() => null),
  ]);
  if (windowStateResult?.status === "success" && windowStateResult.data) {
    payload.windowFocused = windowStateResult.data.isFocused === true;
    payload.windowMinimized = windowStateResult.data.isMinimized === true;
    payload.windowVisible = windowStateResult.data.isVisible !== false;
  }
  if (idleResult?.status === "success" && idleResult.data) {
    payload.systemIdleSeconds = idleResult.data.idleSeconds;
    payload.systemIdleState = idleResult.data.state;
  }

  return payload;
}

interface OrfDataStateOptions {
  authReady: boolean;
  authUserId: string | null;
  currentUserRole: UserRole | null;
  isApproved: boolean;
  isAuthenticated: boolean;
  onSyncCurrentUser?: (user: OrfUser, options?: { ignorePresenceOnly?: boolean }) => void;
  setState: Dispatch<SetStateAction<OrfState>>;
}

export function mergeTaskManagementData(state: OrfState, data: TaskManagementData): OrfState {
  return normalizeState({
    ...state,
    projects: data.projects ?? state.projects ?? [],
    objectives: data.objectives,
    results: data.results,
    tasks: data.tasks,
    evidence: data.evidence,
    comments: data.comments ?? state.comments ?? [],
    objectiveLoot: data.objectiveLoot ?? state.objectiveLoot ?? [],
    objectiveTrialReviews: data.objectiveTrialReviews ?? state.objectiveTrialReviews ?? [],
    objectiveAcceptanceReviews: data.objectiveAcceptanceReviews ?? state.objectiveAcceptanceReviews ?? [],
    objectiveAlignmentRequests: data.objectiveAlignmentRequests ?? state.objectiveAlignmentRequests ?? [],
    objectiveSettlementEvents: data.objectiveSettlementEvents ?? state.objectiveSettlementEvents ?? [],
    pointLedger: data.pointLedger ?? state.pointLedger ?? [],
    userProfiles: data.userProfiles ?? state.userProfiles ?? userDisplayProfilesFromUsers(state.users),
  });
}

function mergeCurrentUser(users: OrfUser[], user: OrfUser) {
  return [...users.filter((item) => item.id !== user.id && item.email.toLowerCase() !== user.email.toLowerCase()), user];
}

export function mergeCurrentUserAccess(state: OrfState, data: CurrentUserAccessData): OrfState {
  return {
    ...state,
    users: mergeCurrentUser(state.users, data.user),
    userProfiles: mergeUserDisplayProfiles(state.userProfiles, [data.user]),
    currentUserId: data.user.id,
    permissionRules: data.permissionRules,
  };
}

export function mergePermissionRules(state: OrfState, data: PermissionRulesResponse): OrfState {
  return {
    ...state,
    permissionRules: data.permissionRules,
  };
}

export function mergeUsers(state: OrfState, data: UsersResponse): OrfState {
  return {
    ...state,
    users: data.users,
    userProfiles: userDisplayProfilesFromUsers(data.users),
    currentUserId: data.users.some((user) => user.id === state.currentUserId) ? state.currentUserId : data.users[0]?.id ?? state.currentUserId,
  };
}

function mergeCommentThread(state: OrfState, commentThread: CommentThread): OrfState {
  const comments = state.comments.filter(
    (thread) =>
      thread.id !== commentThread.id &&
      !(thread.targetType === commentThread.targetType && thread.targetId === commentThread.targetId && thread.status === commentThread.status),
  );

  return {
    ...state,
    comments: [commentThread, ...comments].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
  };
}

function removeCommentThread(state: OrfState, threadId: string): OrfState {
  return {
    ...state,
    comments: state.comments.filter((thread) => thread.id !== threadId),
  };
}

export function useOrfDataState({
  authReady,
  authUserId,
  currentUserRole,
  isApproved,
  isAuthenticated,
  onSyncCurrentUser,
  setState,
}: OrfDataStateOptions) {
  const [dataReady, setDataReady] = useState(false);
  const [taskManagementStatus, setTaskManagementStatus] = useState<TaskManagementLoadStatus>("idle");
  const [taskManagementFresh, setTaskManagementFresh] = useState(false);
  const [taskManagementError, setTaskManagementError] = useState<string | null>(null);
  const lastOnlineActivitySentAt = useRef(0);
  const lastUserInteractionAt = useRef<string | null>(new Date().toISOString());
  const loadedReadModelsRef = useRef(new Set<string>());
  const loadedIdentityRef = useRef<string | null>(authUserId);
  const activeIdentityRef = useRef<string | null>(authUserId);
  const mountedRef = useRef(true);
  const sessionTokenRef = useRef(0);
  const taskManagementRequestVersionRef = useRef(0);
  const latestAppliedTaskManagementVersionRef = useRef(0);
  const usersRequestVersion = useRef(0);

  activeIdentityRef.current = authUserId;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionTokenRef.current += 1;
    };
  }, []);

  const isCurrentSession = useCallback(
    (sessionToken: number, expectedUserId: string | null) =>
      mountedRef.current
      && sessionTokenRef.current === sessionToken
      && activeIdentityRef.current === expectedUserId,
    [],
  );

  useLayoutEffect(() => {
    if (loadedIdentityRef.current === authUserId) return;
    const previousIdentity = loadedIdentityRef.current;
    loadedReadModelsRef.current.clear();
    loadedIdentityRef.current = authUserId;
    sessionTokenRef.current += 1;
    taskManagementRequestVersionRef.current = 0;
    latestAppliedTaskManagementVersionRef.current = 0;
    usersRequestVersion.current += 1;
    if (previousIdentity !== null) {
      setState(loadEmptyOrfStateSnapshot());
    }
    setDataReady(false);
    setTaskManagementStatus("idle");
    setTaskManagementFresh(false);
    setTaskManagementError(null);
  }, [authUserId, setState]);

  const applyTaskManagementData = useCallback(
    (data: TaskManagementData) => {
      setState((current) => mergeTaskManagementData(current, data));
    },
    [setState],
  );

  const loadAndApplyTaskManagementData = useCallback(async (
    invalidateReports: boolean,
    options?: { markStaleWhileRefreshing?: boolean },
  ) => {
    const sessionToken = sessionTokenRef.current;
    const expectedUserId = activeIdentityRef.current;
    const requestRole = currentUserRole;
    const readModelKey = `task-management:${requestRole ?? "unknown"}`;
    const requestVersion = ++taskManagementRequestVersionRef.current;
    if (options?.markStaleWhileRefreshing && isCurrentSession(sessionToken, expectedUserId)) {
      setTaskManagementFresh(false);
    }
    try {
      const data = await apiJson<TaskManagementData>(taskManagementPathForRole(requestRole));
      if (
        !isCurrentSession(sessionToken, expectedUserId)
        || requestVersion < latestAppliedTaskManagementVersionRef.current
      ) {
        return;
      }
      latestAppliedTaskManagementVersionRef.current = requestVersion;
      applyTaskManagementData(data);
      loadedReadModelsRef.current.add(readModelKey);
      setDataReady(true);
      if (requestVersion === taskManagementRequestVersionRef.current) {
        setTaskManagementStatus("ready");
        setTaskManagementFresh(true);
        setTaskManagementError(null);
      }
      if (invalidateReports) {
        invalidateReportsPage();
      }
    } catch (error) {
      if (
        isCurrentSession(sessionToken, expectedUserId)
        && requestVersion >= latestAppliedTaskManagementVersionRef.current
      ) {
        setTaskManagementStatus("error");
        setTaskManagementFresh(false);
        setTaskManagementError(error instanceof Error ? error.message : "任务管理数据加载失败");
      }
      throw error;
    }
  }, [applyTaskManagementData, currentUserRole, isCurrentSession]);

  const refreshTaskManagementData = useCallback(
    () => loadAndApplyTaskManagementData(true),
    [loadAndApplyTaskManagementData],
  );

  const syncTaskManagementDataFromRealtime = useCallback(
    () => loadAndApplyTaskManagementData(false, { markStaleWhileRefreshing: true }),
    [loadAndApplyTaskManagementData],
  );

  const applyUsers = useCallback(
    (data: UsersResponse) => {
      setState((current) => mergeUsers(current, data));
      if (authUserId && onSyncCurrentUser) {
        const updatedCurrentUser = data.users.find((user) => user.id === authUserId);
        if (updatedCurrentUser) {
          onSyncCurrentUser(updatedCurrentUser, { ignorePresenceOnly: true });
        }
      }
    },
    [authUserId, onSyncCurrentUser, setState],
  );

  const refreshUsers = useCallback(async () => {
    const sessionToken = sessionTokenRef.current;
    const expectedUserId = activeIdentityRef.current;
    const version = ++usersRequestVersion.current;
    const data = await apiJson<UsersResponse>("/api/users");
    if (isCurrentSession(sessionToken, expectedUserId) && version === usersRequestVersion.current) {
      applyUsers(data);
    }
  }, [applyUsers, isCurrentSession]);

  const applyCommentThread = useCallback(
    (commentThread: CommentThread) => {
      setState((current) => mergeCommentThread(current, commentThread));
    },
    [setState],
  );

  const applyRemovedCommentThread = useCallback(
    (threadId: string) => {
      setState((current) => removeCommentThread(current, threadId));
    },
    [setState],
  );

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved) {
      loadedReadModelsRef.current.clear();
      setDataReady(false);
      setTaskManagementStatus("idle");
      setTaskManagementFresh(false);
      setTaskManagementError(null);
      return;
    }

    const readModelKey = `task-management:${currentUserRole ?? "unknown"}`;
    if (loadedReadModelsRef.current.has(readModelKey)) {
      setDataReady(true);
      return;
    }
    let cancelled = false;
    const sessionToken = sessionTokenRef.current;
    const expectedUserId = authUserId;
    const requestVersion = ++taskManagementRequestVersionRef.current;
    setDataReady(false);
    setTaskManagementStatus("loading");
    setTaskManagementFresh(false);
    setTaskManagementError(null);
    void apiJson<TaskManagementData>(taskManagementPathForRole(currentUserRole))
      .then((data) => {
        if (
          cancelled
          || !isCurrentSession(sessionToken, expectedUserId)
          || requestVersion < latestAppliedTaskManagementVersionRef.current
        ) {
          return;
        }
        latestAppliedTaskManagementVersionRef.current = requestVersion;
        applyTaskManagementData(data);
        loadedReadModelsRef.current.add(readModelKey);
        if (requestVersion === taskManagementRequestVersionRef.current) {
          setTaskManagementStatus("ready");
          setTaskManagementFresh(true);
          setTaskManagementError(null);
        }
      })
      .catch((error) => {
        if (
          cancelled
          || !isCurrentSession(sessionToken, expectedUserId)
          || requestVersion < latestAppliedTaskManagementVersionRef.current
        ) {
          return;
        }
        setTaskManagementStatus("error");
        setTaskManagementFresh(false);
        setTaskManagementError(error instanceof Error ? error.message : "任务管理数据加载失败");
      })
      .finally(() => {
        if (!cancelled && isCurrentSession(sessionToken, expectedUserId)) {
          setDataReady(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    applyTaskManagementData,
    authReady,
    authUserId,
    currentUserRole,
    isApproved,
    isAuthenticated,
    isCurrentSession,
  ]);

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved) {
      lastOnlineActivitySentAt.current = 0;
      return undefined;
    }

    let cancelled = false;
    const sessionToken = sessionTokenRef.current;
    const expectedUserId = authUserId;
    const reportActivity = (force = false) => {
      const now = Date.now();
      if (!force && now - lastOnlineActivitySentAt.current < ONLINE_ACTIVITY_THROTTLE_MS) {
        return;
      }

      lastOnlineActivitySentAt.current = now;
      void buildPresenceActivityPayload(lastUserInteractionAt.current)
        .then((payload) => {
          if (cancelled || !isCurrentSession(sessionToken, expectedUserId)) return null;
          return apiJson<OnlineActivityResponse>("/api/users/me/activity", {
            body: JSON.stringify(payload),
            keepalive: force,
            method: "POST",
          });
        })
        .then((activity) => {
          if (cancelled || !activity?.lastOnlineAt || !expectedUserId || !isCurrentSession(sessionToken, expectedUserId)) {
            return;
          }

          setState((current) => ({
            ...current,
            users: current.users.map((user) => (user.id === expectedUserId ? { ...user, lastOnlineAt: activity.lastOnlineAt } : user)),
          }));
        })
        .catch(() => undefined);
    };
    const reportVisibleActivity = () => {
      if (document.visibilityState === "visible") {
        reportActivity();
      }
    };
    const handleActivity = () => {
      lastUserInteractionAt.current = new Date().toISOString();
      reportActivity();
    };
    const reportFinalActivity = () => reportActivity(true);
    const heartbeat = window.setInterval(() => reportActivity(), PRESENCE_HEARTBEAT_MS);

    document.addEventListener("pointerdown", handleActivity, { capture: true });
    document.addEventListener("keydown", handleActivity, { capture: true });
    document.addEventListener("wheel", handleActivity, { capture: true, passive: true });
    document.addEventListener("touchstart", handleActivity, { capture: true, passive: true });
    window.addEventListener("focus", handleActivity);
    window.addEventListener("pagehide", reportFinalActivity);
    document.addEventListener("visibilitychange", reportVisibleActivity);

    return () => {
      cancelled = true;
      window.clearInterval(heartbeat);
      document.removeEventListener("pointerdown", handleActivity, { capture: true });
      document.removeEventListener("keydown", handleActivity, { capture: true });
      document.removeEventListener("wheel", handleActivity, { capture: true });
      document.removeEventListener("touchstart", handleActivity, { capture: true });
      window.removeEventListener("focus", handleActivity);
      window.removeEventListener("pagehide", reportFinalActivity);
      document.removeEventListener("visibilitychange", reportVisibleActivity);
    };
  }, [authReady, authUserId, isApproved, isAuthenticated, isCurrentSession, setState]);

  return {
    applyCommentThread,
    applyRemovedCommentThread,
    dataReady,
    refreshTaskManagementData,
    refreshUsers,
    syncTaskManagementDataFromRealtime,
    taskManagementError,
    taskManagementFresh,
    taskManagementLoaded: taskManagementStatus === "ready" && taskManagementFresh,
    taskManagementStatus,
  };
}
