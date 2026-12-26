import type { CurrentUserAccessData, OrfUser, PermissionRule } from "../../types/orf";
import { apiJson } from "./httpClient";

export type AuthSession = { authenticated: false; user: null } | { authenticated: true; user: OrfUser };
export type PermissionRulesResponse = { permissionRules: PermissionRule[] };
export type UsersResponse = { users: OrfUser[] };
export type CurrentUserResponse = { user: OrfUser };
export type RegistrationRequestsResponse = { users: OrfUser[] };

export async function getCurrentUserAccess() {
  return apiJson<CurrentUserAccessData>("/api/me/access");
}

export async function uploadCurrentUserAvatarRequest(file: File) {
  const formData = new FormData();
  formData.set("file", file);

  return apiJson<CurrentUserResponse>("/api/users/me/avatar", {
    method: "POST",
    body: formData,
  });
}

export async function deleteCurrentUserAvatarRequest() {
  return apiJson<CurrentUserResponse>("/api/users/me/avatar", {
    method: "DELETE",
  });
}
