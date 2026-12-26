import "../styles/pages/system-management.css";
import { Save, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Tabs } from "../components/primitives/Tabs";
import { Button } from "../components/ui";
import { userRoleLabel } from "../domain/userPresentation";
import { permissionDefinitions, rolePermissionKeys, type PermissionKey } from "../config/permissions";
import { useAuthSession, useDirectory } from "../state/OrfProvider";
import type { PermissionRule, UserRole } from "../types/orf";

const roles: UserRole[] = ["member", "admin"];
type PermissionCategory = (typeof permissionDefinitions)[number]["category"];
type PermissionCategoryFilter = PermissionCategory | "all";

const permissionCategories = [...new Set(permissionDefinitions.map((permission) => permission.category))] as PermissionCategory[];
const categoryTabs = [
  { value: "all", label: "全部", badge: permissionDefinitions.length },
  ...permissionCategories.map((category) => ({
    value: category,
    label: category,
    badge: permissionDefinitions.filter((permission) => permission.category === category).length,
  })),
] as const;

function normalizedRoleRule(role: UserRole, permissionRules: readonly PermissionRule[]): PermissionRule {
  return {
    role,
    permissions: rolePermissionKeys(permissionRules, role),
  };
}

function setRolePermissionAllowed(permissionRules: PermissionRule[], role: UserRole, key: PermissionKey, allowed: boolean) {
  const currentRule = normalizedRoleRule(role, permissionRules);
  const nextPermissions = allowed
    ? rolePermissionKeys([{ ...currentRule, permissions: [...currentRule.permissions, key] }], role)
    : currentRule.permissions.filter((item) => item !== key);

  const nextRule: PermissionRule = {
    role,
    permissions: nextPermissions,
  };

  return [...permissionRules.filter((rule) => rule.role !== role), nextRule];
}

export function PermissionsPage() {
  const { users, updateRolePermissionRules } = useDirectory();
  const { permissionRules: savedPermissionRules } = useAuthSession();
  const [selectedRole, setSelectedRole] = useState<UserRole>("member");
  const [selectedCategory, setSelectedCategory] = useState<PermissionCategoryFilter>(() => (
    typeof window !== "undefined" && window.matchMedia("(max-width: 560px)").matches ? permissionCategories[0] : "all"
  ));
  const [permissionQuery, setPermissionQuery] = useState("");
  const [draftPermissionRules, setDraftPermissionRules] = useState(savedPermissionRules);
  const [isSavingPermissions, setIsSavingPermissions] = useState(false);
  const selectedRoleUserCount = users.filter((user) => user.role === selectedRole).length;
  const locked = selectedRole === "admin";
  const memberPermissions = new Set(rolePermissionKeys(draftPermissionRules, "member"));
  const savedPermissions = new Set(rolePermissionKeys(savedPermissionRules, "member"));
  const changeCount = permissionDefinitions.filter(({ key }) => savedPermissions.has(key) !== memberPermissions.has(key)).length;

  useEffect(() => {
    setDraftPermissionRules(savedPermissionRules);
  }, [savedPermissionRules]);

  const visiblePermissionDefinitions = useMemo(() => {
    const normalizedQuery = permissionQuery.trim().toLocaleLowerCase("zh-CN");
    return permissionDefinitions.filter((permission) => {
      if (selectedCategory !== "all" && permission.category !== selectedCategory) return false;
      if (!normalizedQuery) return true;
      return [permission.category, permission.key, permission.label, permission.location]
        .some((value) => value.toLocaleLowerCase("zh-CN").includes(normalizedQuery));
    });
  }, [permissionQuery, selectedCategory]);

  const handleDraftPermissionChange = (key: PermissionKey, allowed: boolean) => {
    setDraftPermissionRules((current) => setRolePermissionAllowed(current, selectedRole, key, allowed));
  };

  const handleSaveRolePermissions = async () => {
    if (locked || !changeCount || isSavingPermissions) {
      return;
    }

    setIsSavingPermissions(true);
    try {
      await updateRolePermissionRules(selectedRole, [normalizedRoleRule(selectedRole, draftPermissionRules)]);
    } finally {
      setIsSavingPermissions(false);
    }
  };

  return (
    <div className="orf-user-management-page">
      <section className="orf-role-permissions-shell">
        <div className="orf-role-action-bar">
          <div className="orf-segmented-control" role="group" aria-label="选择角色">
            {roles.map((role) => (
              <button
                key={role}
                type="button"
                className="orf-segmented-option"
                aria-pressed={selectedRole === role}
                onClick={() => setSelectedRole(role)}
              >
                {userRoleLabel[role]}
                <span>{users.filter((user) => user.role === role).length} 人</span>
                {role === "member" && changeCount > 0 && <span className="orf-role-draft" aria-label="有未保存更改" />}
              </button>
            ))}
          </div>
          <div className="orf-permission-metrics" aria-label="权限概览">
            <span>已允许 <strong>{locked ? permissionDefinitions.length : memberPermissions.size}</strong> 项</span>
          </div>
        </div>

        <div className="orf-permission-browser-controls">
          <label className="orf-system-search">
            <Search className="h-4 w-4" aria-hidden="true" />
            <input
              className="orf-input"
              aria-label="搜索权限"
              type="search"
              value={permissionQuery}
              placeholder="搜索权限、key 或位置"
              onChange={(event) => setPermissionQuery(event.target.value)}
            />
          </label>
          <Tabs<PermissionCategoryFilter>
            className="orf-permission-category-tabs"
            variant="underline"
            ariaLabel="按业务域筛选权限"
            items={categoryTabs}
            value={selectedCategory}
            onChange={setSelectedCategory}
          />
          <p>
            显示 <strong>{visiblePermissionDefinitions.length}</strong> / {permissionDefinitions.length} 项权限
          </p>
        </div>

        <div className="orf-role-permission-table-wrap">
          <table className="orf-role-permission-table">
            <thead>
              <tr>
                <th>分组</th>
                <th>权限 key</th>
                <th>含义</th>
                <th>使用位置</th>
                <th>允许</th>
              </tr>
            </thead>
            <tbody>
              {visiblePermissionDefinitions.map((permission) => {
                const allowed = locked || memberPermissions.has(permission.key);

                return (
                  <tr key={permission.key}>
                    <th className="orf-role-stage-cell" scope="row">
                      {permission.category}
                    </th>
                    <td className="orf-permission-key-cell">{permission.key}</td>
                    <td>{permission.label}</td>
                    <td>{permission.location}</td>
                    <td>
                      <button
                        type="button"
                        role="switch"
                        className="orf-permission-toggle"
                        aria-checked={allowed}
                        aria-label={`${userRoleLabel[selectedRole]} ${permission.label}`}
                        title={locked ? "管理员默认全权限" : permission.label}
                        disabled={locked || isSavingPermissions}
                        onClick={() => handleDraftPermissionChange(permission.key, !allowed)}
                      />
                    </td>
                  </tr>
                );
              })}
              {visiblePermissionDefinitions.length === 0 ? (
                <tr className="orf-permission-empty-row">
                  <td colSpan={5}>没有匹配的权限，试试其他业务域或关键词。</td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
        <footer className="orf-role-permission-footer">
          <span>
            {locked ? "管理员默认拥有全部权限，不需要单独配置。" : `角色权限变更将影响 ${selectedRoleUserCount} 名成员。`}
          </span>
          {!locked && (
            <div className="orf-permission-actions">
              <strong role="status">{changeCount ? `已修改 ${changeCount} 项` : "无未保存更改"}</strong>
              <Button size="sm" variant="secondary" disabled={!changeCount || isSavingPermissions} onClick={() => setDraftPermissionRules(savedPermissionRules)}>
                撤销修改
              </Button>
              <Button size="sm" disabled={!changeCount || isSavingPermissions} loading={isSavingPermissions} onClick={handleSaveRolePermissions}>
                <Save className="h-4 w-4" />
                {isSavingPermissions ? "保存中" : "保存角色权限"}
              </Button>
            </div>
          )}
        </footer>
      </section>
    </div>
  );
}
