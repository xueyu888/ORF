import { type Dispatch, type SetStateAction, useCallback, useEffect, useRef, useState } from "react";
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
  const lastOnlineActivitySentAt = useRef(0);
  const lastUserInteractionAt = useRef<string | null>(new Date().toISOString());
  const loadedReadModelsRef = useRef(new Set<string>());
  const loadedIdentityRef = useRef<string | null>(null);

  useEffect(() => {
    if (loadedIdentityRef.current === authUserId) return;
    const previousIdentity = loadedIdentityRef.current;
    loadedReadModelsRef.current.clear();
    loadedIdentityRef.current = authUserId;
    if (previousIdentity !== null) {
      setState(loadEmptyOrfStateSnapshot());
    }
    setDataReady(false);
  }, [authUserId, setState]);

  const applyTaskManagementData = useCallback(
    (data: TaskManagementData) => {
      setState((current) => mergeTaskManagementData(current, data));
      invalidateReportsPage();
    },
    [setState],
  );

  const refreshTaskManagementData = useCallback(async () => {
    const data = await apiJson<TaskManagementData>(taskManagementPathForRole(currentUserRole));
    applyTaskManagementData(data);
    loadedReadModelsRef.current.add(`task-management:${currentUserRole ?? "unknown"}`);
    setDataReady(true);
  }, [applyTaskManagementData, currentUserRole]);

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

  const usersRequestVersion = useRef(0);
  const refreshUsers = useCallback(async () => {
    const version = ++usersRequestVersion.current;
    const data = await apiJson<UsersResponse>("/api/users");
    if (loadedIdentityRef.current === authUserId && version === usersRequestVersion.current) applyUsers(data);
  }, [applyUsers, authUserId]);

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
      return;
    }

    const readModelKey = `task-management:${currentUserRole ?? "unknown"}`;
    if (loadedReadModelsRef.current.has(readModelKey)) {
      setDataReady(true);
      return;
    }
    let cancelled = false;
    setDataReady(false);
    void apiJson<TaskManagementData>(taskManagementPathForRole(currentUserRole))
      .then((data) => {
        if (!cancelled) applyTaskManagementData(data);
      })
      .then(() => {
        if (!cancelled) loadedReadModelsRef.current.add(readModelKey);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setDataReady(true);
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
  ]);

  useEffect(() => {
    if (!authReady || !isAuthenticated || !isApproved) {
      lastOnlineActivitySentAt.current = 0;
      return undefined;
    }

    let cancelled = false;
    const reportActivity = (force = false) => {
      const now = Date.now();
      if (!force && now - lastOnlineActivitySentAt.current < ONLINE_ACTIVITY_THROTTLE_MS) {
        return;
      }

      lastOnlineActivitySentAt.current = now;
      void buildPresenceActivityPayload(lastUserInteractionAt.current)
        .then((payload) => {
          if (cancelled) return null;
          return apiJson<OnlineActivityResponse>("/api/users/me/activity", {
            body: JSON.stringify(payload),
            keepalive: force,
            method: "POST",
          });
        })
        .then((activity) => {
          if (!activity?.lastOnlineAt || !authUserId) {
            return;
          }

          setState((current) => ({
            ...current,
            users: current.users.map((user) => (user.id === authUserId ? { ...user, lastOnlineAt: activity.lastOnlineAt } : user)),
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
  }, [authReady, authUserId, isAuthenticated, isApproved, setState]);

  return {
    applyCommentThread,
    applyRemovedCommentThread,
    dataReady,
    refreshTaskManagementData,
    refreshUsers,
  };
}
