import { type Dispatch, type SetStateAction, useMemo } from "react";
import {
  apiJson,
  deleteCurrentUserAvatarRequest,
  type PermissionRulesResponse,
  uploadCurrentUserAvatarRequest,
  type UsersResponse,
} from "./apiClient";
import { type AuthSessionSnapshot } from "./authSessionGuard";
import { mergePermissionRules, mergeUsers } from "./orfProviderData";
import { avatarMutationFailureMessage, userMutationFailureMessage } from "./orfProviderMutationMessages";
import { mergeUserDisplayProfiles } from "../domain/userDisplayProfile";
import type { OrfState, OrfUser, UserRole } from "../types/orf";

interface UserActionOptions {
  authUserId: string | null;
  clearSessionIfUserMatches: (userId: string) => void;
  getAuthSessionSnapshot: () => AuthSessionSnapshot;
  isAuthSessionCurrent: (expected: AuthSessionSnapshot) => boolean;
  notify: (message: string) => void;
  refreshPermissionRules: () => Promise<void>;
  refreshUsers: () => Promise<void>;
  setState: Dispatch<SetStateAction<OrfState>>;
  syncCurrentUser: (user: OrfUser, options?: { ignorePresenceOnly?: boolean }) => void;
  syncPermissionRules: (
    rules: OrfState["permissionRules"],
    expectedSession: AuthSessionSnapshot,
  ) => boolean;
}

function mergeUser(state: OrfState, user: OrfUser): OrfState {
  const exists = state.users.some((item) => item.id === user.id);
  return {
    ...state,
    users: exists ? state.users.map((item) => (item.id === user.id ? user : item)) : [...state.users, user],
    userProfiles: mergeUserDisplayProfiles(state.userProfiles, [user]),
    currentUserId: state.currentUserId || user.id,
  };
}

export function useOrfProviderUserActions({
  authUserId,
  clearSessionIfUserMatches,
  getAuthSessionSnapshot,
  isAuthSessionCurrent,
  notify,
  refreshPermissionRules,
  refreshUsers,
  setState,
  syncCurrentUser,
  syncPermissionRules,
}: UserActionOptions) {
  return useMemo(
    () => ({
      createUser: async (input: { name: string; email: string; role: UserRole }) => {
        try {
          const data = await apiJson<UsersResponse>("/api/users", {
            method: "POST",
            body: JSON.stringify(input),
          });
          setState((current) => mergeUsers(current, data));
          notify("用户已添加");
          return true;
        } catch (error) {
          notify(userMutationFailureMessage(error, "用户添加失败"));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      },
      uploadCurrentUserAvatar: async (file: File) => {
        try {
          const data = await uploadCurrentUserAvatarRequest(file);
          setState((current) => mergeUser(current, data.user));
          syncCurrentUser(data.user);
          notify("头像已更新");
          return true;
        } catch (error) {
          notify(avatarMutationFailureMessage(error, "头像更新失败"));
          return false;
        }
      },
      deleteCurrentUserAvatar: async () => {
        try {
          const data = await deleteCurrentUserAvatarRequest();
          setState((current) => mergeUser(current, data.user));
          syncCurrentUser(data.user);
          notify("头像已删除");
          return true;
        } catch (error) {
          notify(avatarMutationFailureMessage(error, "头像删除失败"));
          return false;
        }
      },
      updateUser: async (userId: string, input: { name: string; email: string; role: UserRole }) => {
        try {
          const data = await apiJson<UsersResponse>(`/api/users/${encodeURIComponent(userId)}`, {
            method: "PATCH",
            body: JSON.stringify(input),
          });
          setState((current) => mergeUsers(current, data));
          if (authUserId === userId) {
            const updatedCurrentUser = data.users.find((user) => user.id === userId);
            if (updatedCurrentUser) syncCurrentUser(updatedCurrentUser);
          }
          notify("用户已更新");
          return true;
        } catch (error) {
          notify(userMutationFailureMessage(error, "用户更新失败"));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      },
      resetUserPassword: async (userId: string, input: { password: string }) => {
        try {
          const data = await apiJson<UsersResponse>(`/api/users/${encodeURIComponent(userId)}/password`, {
            method: "PATCH",
            body: JSON.stringify(input),
          });
          setState((current) => mergeUsers(current, data));
          notify("密码已重置");
          return true;
        } catch (error) {
          notify(userMutationFailureMessage(error, "密码重置失败"));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      },
      deleteUser: async (userId: string) => {
        try {
          const data = await apiJson<UsersResponse>(`/api/users/${encodeURIComponent(userId)}`, { method: "DELETE" });
          setState((current) => mergeUsers(current, data));
          notify("用户已删除");
          clearSessionIfUserMatches(userId);
          return true;
        } catch (error) {
          notify(userMutationFailureMessage(error, "用户删除失败"));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      },
      disableUser: async (userId: string) => {
        try {
          const data = await apiJson<UsersResponse>(`/api/users/${encodeURIComponent(userId)}/disable`, { method: "PATCH" });
          setState((current) => mergeUsers(current, data));
          notify("用户已停用");
          return true;
        } catch (error) {
          notify(userMutationFailureMessage(error, "用户停用失败"));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      },
      enableUser: async (userId: string) => {
        try {
          const data = await apiJson<UsersResponse>(`/api/users/${encodeURIComponent(userId)}/enable`, { method: "PATCH" });
          setState((current) => mergeUsers(current, data));
          notify("用户已启用");
          return true;
        } catch (error) {
          notify(userMutationFailureMessage(error, "用户启用失败"));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      },
      approveRegistrationRequest: async (userId: string) => {
        try {
          const data = await apiJson<UsersResponse>(`/api/registration-requests/${encodeURIComponent(userId)}/approve`, { method: "PATCH" });
          setState((current) => mergeUsers(current, data));
          notify("注册申请已通过");
          return true;
        } catch (error) {
          notify(userMutationFailureMessage(error, "注册审核失败"));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      },
      rejectRegistrationRequest: async (userId: string) => {
        try {
          const data = await apiJson<UsersResponse>(`/api/registration-requests/${encodeURIComponent(userId)}/reject`, { method: "PATCH" });
          setState((current) => mergeUsers(current, data));
          notify("注册申请已拒绝");
          return true;
        } catch (error) {
          notify(userMutationFailureMessage(error, "注册审核失败"));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      },
      updateRolePermissionRules: async (role: UserRole, rules: OrfState["permissionRules"]) => {
        const capturedSession = getAuthSessionSnapshot();
        if (!capturedSession.userId) {
          return false;
        }
        try {
          const data = await apiJson<PermissionRulesResponse>(`/api/permissions/${encodeURIComponent(role)}`, {
            method: "PUT",
            body: JSON.stringify({ permissionRules: rules }),
          });
          if (!isAuthSessionCurrent(capturedSession)) {
            return false;
          }
          setState((current) => mergePermissionRules(current, data));
          if (!syncPermissionRules(data.permissionRules, capturedSession)) {
            return false;
          }
          notify("角色权限已保存");
          return true;
        } catch {
          if (!isAuthSessionCurrent(capturedSession)) {
            return false;
          }
          notify("角色权限保存失败");
          void refreshPermissionRules().catch(() => undefined);
          return false;
        }
      },
    }),
    [
      authUserId,
      clearSessionIfUserMatches,
      getAuthSessionSnapshot,
      isAuthSessionCurrent,
      notify,
      refreshPermissionRules,
      refreshUsers,
      setState,
      syncCurrentUser,
      syncPermissionRules,
    ],
  );
}
