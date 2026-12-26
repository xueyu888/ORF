import type { OrfUser, PermissionRule, UserRole } from "../types/orf";

export const permissionDefinitions = [
  { key: "comment.manage", label: "管理所有评论", category: "评论", location: "评论组件" },
  { key: "chat.read", label: "查看聊天", category: "聊天", location: "聊天中心" },
  { key: "chat.write", label: "发送聊天消息", category: "聊天", location: "聊天中心消息输入框" },
  { key: "chat.channel.create", label: "创建私有频道", category: "聊天", location: "聊天中心频道创建入口" },
  { key: "chat.channel.manage", label: "管理聊天频道", category: "聊天", location: "聊天中心频道设置和归档入口" },
  { key: "chat.member.manage", label: "管理聊天成员", category: "聊天", location: "聊天中心成员面板" },
] as const;

export type PermissionKey = (typeof permissionDefinitions)[number]["key"];

export const permissionKeys = permissionDefinitions.map((item) => item.key) as [PermissionKey, ...PermissionKey[]];

export function normalizePermissionKeys(keys: readonly string[]): PermissionKey[] {
  return permissionKeys.filter((key) => keys.includes(key));
}

export function rolePermissionKeys(rules: readonly PermissionRule[], role: UserRole): PermissionKey[] {
  return normalizePermissionKeys(rules.find((rule) => rule.role === role)?.permissions ?? []);
}

export function hasRolePermission(role: UserRole | undefined, rules: readonly PermissionRule[], key: PermissionKey) {
  if (role === "admin") {
    return true;
  }

  if (role !== "member") {
    return false;
  }

  return rolePermissionKeys(rules, role).includes(key);
}

export function hasPermission(user: OrfUser | null | undefined, rules: readonly PermissionRule[], key: PermissionKey) {
  return hasRolePermission(user?.role, rules, key);
}
