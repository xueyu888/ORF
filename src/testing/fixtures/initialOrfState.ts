import type { PermissionRule } from "../../types/orf";

// Only the TestD permission operators consume this fixture.
export const initialOrfState = {
  permissionRules: [
    { role: "member", permissions: ["chat.read", "chat.write", "chat.channel.create"] },
  ] satisfies PermissionRule[],
};
