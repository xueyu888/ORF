import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { activeDirectoryMembers } from "../../domain/userDisplayProfile";
import { readModelInvalidationKey } from "../../features/realtime/readModelInvalidations";
import type { DirectoryMember, OrfUser } from "../../types/orf";
import { apiJson } from "../api/httpClient";
import type { UsersResponse } from "../api/authApi";
import { useOrfProviderUserActions } from "../orfProviderUserActions";
import { useDirectorySynchronization } from "../useDirectorySynchronization";
import { useOnlinePresence } from "../useOnlinePresence";
import { useProjects } from "../useProjects";
import { useRealtimeInvalidations } from "./AttentionRealtimeContext";
import { useAuthSession, useAuthSessionSync } from "./AuthSessionContext";
import { useUiFeedbackActions } from "./UiFeedbackContext";

type DirectoryValue = ReturnType<typeof useProjects> & ReturnType<typeof useOrfProviderUserActions> & {
  members: DirectoryMember[];
  users: OrfUser[];
  usersSyncFailed: boolean;
};

const DirectoryContext = createContext<DirectoryValue | null>(null);

export function DirectoryProvider({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  const {
    authReady, authUserId, currentUser, getAuthSessionSnapshot, isAdmin, isApproved,
    isAuthSessionCurrent, refreshCurrentUserAccess, refreshPermissionRules,
  } = useAuthSession();
  const { clearSessionIfUserMatches, syncCurrentUser, syncPermissionRules } = useAuthSessionSync();
  const { notify } = useUiFeedbackActions();
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const userId = authReady && isApproved ? authUserId : null;
  const [directory, setDirectory] = useState<DirectoryMember[]>([]);
  const [adminUsers, setAdminUsers] = useState<OrfUser[]>([]);
  const version = useRef(0);
  useOnlinePresence(userId, setAdminUsers);

  const applyUsers = useCallback((users: OrfUser[]) => {
    version.current++;
    setAdminUsers(users);
    const self = users.find((user) => user.id === authUserId);
    if (self && isAdmin) syncCurrentUser(self, { ignorePresenceOnly: true });
  }, [authUserId, isAdmin, syncCurrentUser]);

  const refreshUsers = useCallback(async () => {
    const session = getAuthSessionSnapshot();
    const requestVersion = ++version.current;
    const current = () => isAuthSessionCurrent(session) && requestVersion === version.current;
    if (isAdmin) {
      const { users } = await apiJson<UsersResponse>("/api/users");
      if (current()) applyUsers(users);
    } else {
      const { users } = await apiJson<{ users: DirectoryMember[] }>("/api/users/directory");
      if (current()) setDirectory(users);
    }
  }, [applyUsers, getAuthSessionSnapshot, isAdmin, isAuthSessionCurrent]);

  const usersKey = readModelInvalidationKey(readModelInvalidations, "users", { excludeReasons: ["user.presence.changed"] });
  const selfKey = readModelInvalidationKey(readModelInvalidations, "users", { includeReasons: ["user.changed"], targetId: userId ?? undefined });
  const permissionsKey = readModelInvalidationKey(readModelInvalidations, "permissions");
  const userSync = useDirectorySynchronization({
    connectionEpoch: realtimeConnectionEpoch,
    invalidationKey: usersKey,
    refreshOnFocus: isAdmin && pathname === "/system/members",
    refresh: refreshUsers,
    userId,
  });
  const projects = useProjects({
    connectionEpoch: realtimeConnectionEpoch,
    invalidationKey: readModelInvalidationKey(readModelInvalidations, "projects"),
    isAdmin, notify, userId,
  });

  useEffect(() => {
    if (!userId || (!permissionsKey && !selfKey && realtimeConnectionEpoch < 2)) return;
    void refreshCurrentUserAccess().catch(() => notify("当前用户权限刷新失败"));
  }, [notify, permissionsKey, realtimeConnectionEpoch, refreshCurrentUserAccess, selfKey, userId]);

  const actions = useOrfProviderUserActions({
    clearSessionIfUserMatches, getAuthSessionSnapshot, isAuthSessionCurrent, notify,
    refreshPermissionRules, refreshUsers, applyUsers, syncCurrentUser, syncPermissionRules,
  });
  const users = useMemo(() => {
    const members = adminUsers;
    if (!currentUser) return members;
    if (!members.some((member) => member.id === currentUser.id)) return [...members, currentUser];
    return members.map((member) => member.id === currentUser.id
      ? { ...member, ...currentUser, lastOnlineAt: member.lastOnlineAt ?? currentUser.lastOnlineAt }
      : member);
  }, [adminUsers, currentUser]);
  const members = useMemo(() => isAdmin ? activeDirectoryMembers(adminUsers) : directory, [adminUsers, directory, isAdmin]);

  return (
    <DirectoryContext.Provider value={{ users, members, usersSyncFailed: userSync.status === "retrying", ...projects, ...actions }}>
      {children}
    </DirectoryContext.Provider>
  );
}

export function useDirectory() {
  const value = useContext(DirectoryContext);
  if (!value) throw new Error("useDirectory must be used inside DirectoryProvider");
  return value;
}
