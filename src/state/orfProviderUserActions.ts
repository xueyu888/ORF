import { useMemo } from "react";
import {
  apiJson,
  deleteCurrentUserAvatarRequest,
  type PermissionRulesResponse,
  uploadCurrentUserAvatarRequest,
  type UsersResponse,
} from "./apiClient";
import { type AuthSessionSnapshot } from "./authSessionGuard";
import { avatarMutationFailureMessage, userMutationFailureMessage } from "./orfProviderMutationMessages";
import type { OrfState, OrfUser, UserRole } from "../types/orf";

interface UserActionOptions {
  clearSessionIfUserMatches: (userId: string) => void;
  getAuthSessionSnapshot: () => AuthSessionSnapshot;
  isAuthSessionCurrent: (expected: AuthSessionSnapshot) => boolean;
  notify: (message: string) => void;
  refreshPermissionRules: () => Promise<void>;
  refreshUsers: () => Promise<void>;
  applyUsers: (users: OrfUser[]) => void;
  syncCurrentUser: (user: OrfUser, options?: { ignorePresenceOnly?: boolean }) => void;
  syncPermissionRules: (
    rules: OrfState["permissionRules"],
    expectedSession: AuthSessionSnapshot,
  ) => boolean;
}

export function useOrfProviderUserActions({
  clearSessionIfUserMatches,
  getAuthSessionSnapshot,
  isAuthSessionCurrent,
  notify,
  refreshPermissionRules,
  refreshUsers,
  applyUsers,
  syncCurrentUser,
  syncPermissionRules,
}: UserActionOptions) {
  return useMemo(
    () => {
      async function mutateUsers(
        path: string, method: "POST" | "PATCH" | "DELETE", input: object | undefined, success: string, failure: string,
      ) {
        const session = getAuthSessionSnapshot();
        try {
          const { users } = await apiJson<UsersResponse>(path, { method, body: JSON.stringify(input) });
          if (!isAuthSessionCurrent(session)) return false;
          applyUsers(users);
          notify(success);
          return true;
        } catch (error) {
          if (!isAuthSessionCurrent(session)) return false;
          notify(userMutationFailureMessage(error, failure));
          void refreshUsers().catch(() => undefined);
          return false;
        }
      }

      async function mutateAvatar(request: typeof deleteCurrentUserAvatarRequest, success: string, failure: string) {
        const session = getAuthSessionSnapshot();
        try {
          const { user } = await request();
          if (!isAuthSessionCurrent(session)) return false;
          syncCurrentUser(user);
          notify(success);
          return true;
        } catch (error) {
          if (isAuthSessionCurrent(session)) notify(avatarMutationFailureMessage(error, failure));
          return false;
        }
      }

      const userPath = (userId: string) => "/api/users/" + encodeURIComponent(userId);
      const registrationPath = (userId: string) => "/api/registration-requests/" + encodeURIComponent(userId);
      return {
        createUser: (input: { name: string; email: string; role: UserRole }) =>
          mutateUsers("/api/users", "POST", input, "用户已添加", "用户添加失败"),
        uploadCurrentUserAvatar: (file: File) =>
          mutateAvatar(() => uploadCurrentUserAvatarRequest(file), "头像已更新", "头像更新失败"),
        deleteCurrentUserAvatar: () => mutateAvatar(deleteCurrentUserAvatarRequest, "头像已删除", "头像删除失败"),
        updateUser: (userId: string, input: { name: string; email: string; role: UserRole }) =>
          mutateUsers(userPath(userId), "PATCH", input, "用户已更新", "用户更新失败"),
        resetUserPassword: (userId: string, input: { password: string }) =>
          mutateUsers(userPath(userId) + "/password", "PATCH", input, "密码已重置", "密码重置失败"),
        deleteUser: async (userId: string) => {
          const deleted = await mutateUsers(userPath(userId), "DELETE", undefined, "用户已删除", "用户删除失败");
          if (deleted) clearSessionIfUserMatches(userId);
          return deleted;
        },
        disableUser: (userId: string) =>
          mutateUsers(userPath(userId) + "/disable", "PATCH", undefined, "用户已停用", "用户停用失败"),
        enableUser: (userId: string) =>
          mutateUsers(userPath(userId) + "/enable", "PATCH", undefined, "用户已启用", "用户启用失败"),
        approveRegistrationRequest: (userId: string) =>
          mutateUsers(registrationPath(userId) + "/approve", "PATCH", undefined, "注册申请已通过", "注册审核失败"),
        rejectRegistrationRequest: (userId: string) =>
          mutateUsers(registrationPath(userId) + "/reject", "PATCH", undefined, "注册申请已拒绝", "注册审核失败"),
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
      };
    },
    [
      clearSessionIfUserMatches, getAuthSessionSnapshot, isAuthSessionCurrent, notify,
      refreshPermissionRules, refreshUsers, applyUsers, syncCurrentUser, syncPermissionRules,
    ],
  );
}
