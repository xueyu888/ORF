import "../styles/pages/system-management.css";
import { Ban, CheckCircle2, Edit3, KeyRound, Plus, Search, Trash2, XCircle, type LucideIcon } from "lucide-react";
import { type FormEvent, useMemo, useState } from "react";
import { Dialog } from "../components/primitives/Dialog";
import { SelectMenu } from "../components/SelectMenu";
import { Button, type ButtonVariant } from "../components/ui";
import { useConfirmDialog } from "../components/ConfirmDialog";
import { userAccountLifecycleActions } from "../domain/userAccountLifecycle";
import { userRoleLabel, userStatusLabel } from "../domain/userPresentation";
import { UserAvatar } from "../components/UserAvatar";
import { useAuthSession, useDirectory, useUiFeedbackActions } from "../state/OrfProvider";
import type { OrfUser, UserRole } from "../types/orf";

type RoleFilter = "all" | UserRole;
type UserDialogState = {
  mode: "add" | "edit";
  userId?: string;
  name: string;
  email: string;
  role: UserRole;
} | null;

const roles: UserRole[] = ["admin", "member"];
const roleOptions = roles.map((role) => ({ value: role, label: userRoleLabel[role] }));

function MemberAction({ icon: Icon, label, text, variant = "secondary", disabled, onClick }: {
  icon: LucideIcon;
  label: string;
  text: string;
  variant?: ButtonVariant;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button aria-label={label} title={label} type="button" size="sm" variant={variant} disabled={disabled} onClick={onClick}>
      <Icon aria-hidden="true" />
      <span>{text}</span>
    </Button>
  );
}

function formatLastOnlineAt(value: string | null | undefined) {
  if (!value) {
    return "未在线";
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value.slice(0, 16).replace("T", " ");
  }

  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hour = String(date.getHours()).padStart(2, "0");
  const minute = String(date.getMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hour}:${minute}`;
}

export function MembersPage() {
  const confirm = useConfirmDialog();
  const {
    approveRegistrationRequest,
    createUser,
    deleteUser,
    disableUser,
    enableUser,
    rejectRegistrationRequest,
    resetUserPassword,
    users: members,
    usersSyncFailed,
    updateUser,
  } = useDirectory();
  const { currentUser } = useAuthSession();
  const { notify } = useUiFeedbackActions();
  const [query, setQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");
  const [dialog, setDialog] = useState<UserDialogState>(null);
  const [passwordDraft, setPasswordDraft] = useState("");
  const [passwordSubmitting, setPasswordSubmitting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [processingUserId, setProcessingUserId] = useState<string | null>(null);
  const currentUserId = currentUser?.id;
  const editingUser = dialog?.userId ? members.find((user) => user.id === dialog.userId) : null;
  const isCurrentUser = (user: OrfUser) => user.id === currentUserId;
  const isEditingCurrentAdmin = editingUser?.role === "admin" && editingUser.id === currentUserId;
  const dialogBusy = submitting || passwordSubmitting;

  const users = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();

    return members.filter((user) => {
      const matchesQuery = !normalizedQuery || user.name.toLowerCase().includes(normalizedQuery) || user.email.toLowerCase().includes(normalizedQuery);
      const matchesRole = roleFilter === "all" || user.role === roleFilter;
      return matchesQuery && matchesRole;
    });
  }, [query, roleFilter, members]);

  const openAddDialog = () => {
    setPasswordDraft("");
    setDialog({ mode: "add", name: "", email: "", role: "member" });
  };
  const openEditDialog = (user: OrfUser) => {
    setPasswordDraft("");
    setDialog({ mode: "edit", userId: user.id, name: user.name, email: user.email, role: user.role });
  };
  const dismissDialog = () => {
    setDialog(null);
    setPasswordDraft("");
  };

  const handleDialogSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!dialog || submitting) {
      return;
    }

    if (dialog.mode === "edit" && dialog.userId === currentUserId && dialog.role !== "admin") {
      return;
    }

    const normalizedInput = {
      name: dialog.name.trim(),
      email: dialog.email.trim().toLowerCase(),
      role: dialog.role,
    };

    if (!normalizedInput.name || !normalizedInput.email) {
      notify("请填写姓名和邮箱");
      return;
    }

    setSubmitting(true);
    let ok = false;
    try {
      ok = dialog.mode === "edit" && dialog.userId ? await updateUser(dialog.userId, normalizedInput) : await createUser(normalizedInput);
    } finally {
      setSubmitting(false);
    }

    if (ok) {
      dismissDialog();
    }
  };

  const handlePasswordReset = async () => {
    if (!dialog || dialog.mode !== "edit" || !dialog.userId || passwordSubmitting || submitting) {
      return;
    }

    if (!editingUser?.authLinked) {
      notify("该成员还没有绑定登录身份，不能重置密码");
      return;
    }

    if (passwordDraft.length < 8) {
      notify("密码至少 8 位");
      return;
    }

    setPasswordSubmitting(true);
    let ok = false;
    try {
      ok = await resetUserPassword(dialog.userId, { password: passwordDraft });
    } finally {
      setPasswordSubmitting(false);
    }

    if (ok) {
      setPasswordDraft("");
    }
  };

  const handleApprove = async (user: OrfUser) => {
    if (processingUserId) {
      return;
    }

    setProcessingUserId(user.id);
    await approveRegistrationRequest(user.id);
    setProcessingUserId(null);
  };

  const handleReject = async (user: OrfUser) => {
    if (processingUserId) {
      return;
    }

    if (!await confirm({
      title: "拒绝注册申请",
      description: `拒绝「${user.name}」的注册申请？`,
      confirmLabel: "拒绝申请",
      tone: "danger",
    })) {
      return;
    }

    setProcessingUserId(user.id);
    await rejectRegistrationRequest(user.id);
    setProcessingUserId(null);
  };

  const handleDisable = async (user: OrfUser) => {
    if (isCurrentUser(user) || processingUserId) {
      return;
    }

    if (!await confirm({
      title: "停用用户",
      description: `停用用户「${user.name}」？`,
      confirmLabel: "停用用户",
      tone: "danger",
    })) {
      return;
    }

    setProcessingUserId(user.id);
    await disableUser(user.id);
    setProcessingUserId(null);
  };

  const handleEnable = async (user: OrfUser) => {
    if (processingUserId) {
      return;
    }

    if (!await confirm({
      title: "启用用户",
      description: `启用用户「${user.name}」？`,
      confirmLabel: "启用用户",
    })) {
      return;
    }

    setProcessingUserId(user.id);
    await enableUser(user.id);
    setProcessingUserId(null);
  };

  const handleDelete = async (user: OrfUser) => {
    if (isCurrentUser(user) || processingUserId) {
      return;
    }

    if (!await confirm({
      title: "删除账号",
      description: `删除账号「${user.name}」？这会清理 ORF 用户、成员关系和已绑定登录身份；如果该成员已被 ORF 业务记录引用，后端会拒绝删除。`,
      confirmLabel: "删除账号",
      tone: "danger",
    })) {
      return;
    }

    setProcessingUserId(user.id);
    await deleteUser(user.id);
    setProcessingUserId(null);
  };

  return (
    <div className="orf-user-management-page">
      {usersSyncFailed && <p className="orf-user-sync-warning" role="status">成员列表暂时无法更新，正在自动重试。</p>}
      <section className="orf-user-table-shell">
        <div className="orf-user-toolbar">
          <label className="orf-system-search">
            <Search className="h-5 w-5" />
            <input className="orf-input" type="search" aria-label="搜索成员" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索姓名或邮箱" />
          </label>

          <SelectMenu<RoleFilter>
            ariaLabel="筛选角色"
            options={[{ value: "all", label: "全部角色" }, ...roleOptions]}
            value={roleFilter}
            onChange={setRoleFilter}
          />

          <div className="orf-user-toolbar-actions">
            <div className="orf-permission-metrics" aria-label="成员概览">
              <span>
                <strong>{members.length}</strong>用户
              </span>
              <span>
                <strong>{roles.length}</strong>角色
              </span>
            </div>
            <Button size="sm" type="button" onClick={openAddDialog}>
              <Plus className="h-5 w-5" />
              新增用户
            </Button>
          </div>
        </div>

        <div className="orf-user-table-wrap">
          <table className="orf-user-table">
            <thead>
              <tr>
                <th>用户</th>
                <th>邮箱</th>
                <th>角色</th>
                <th>状态</th>
                <th>最近在线</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => {
                const lifecycleActions = userAccountLifecycleActions(user.status);
                return (
                  <tr key={user.id}>
                    <td>
                      <div className="orf-user-name-cell">
                        <UserAvatar avatarUrl={user.avatarUrl} name={user.name} size="md" />
                        <span className="min-w-0">
                          <span className="orf-user-name">{user.name}</span>
                          {user.id === currentUserId && <span className="orf-user-current">当前</span>}
                        </span>
                      </div>
                    </td>
                    <td>
                      <span className="orf-user-email" title={user.email}>{user.email}</span>
                    </td>
                    <td>
                      <span className="orf-user-role" data-role={user.role}>
                        <span>{userRoleLabel[user.role]}</span>
                      </span>
                    </td>
                    <td>
                      <span className="orf-user-status" data-status={user.status}>{userStatusLabel[user.status]}</span>
                    </td>
                    <td>
                      <span className="orf-user-last-online">{formatLastOnlineAt(user.lastOnlineAt)}</span>
                    </td>
                    <td>
                      <div className="orf-user-actions">
                        <MemberAction icon={Edit3} label="编辑用户" text="编辑" onClick={() => openEditDialog(user)} />
                        {lifecycleActions.includes("approve") ? (
                          <>
                            <MemberAction icon={CheckCircle2} label="通过用户" text="通过" variant="primary" disabled={processingUserId === user.id} onClick={() => void handleApprove(user)} />
                            <MemberAction icon={XCircle} label="拒绝用户" text="拒绝" variant="danger" disabled={processingUserId === user.id} onClick={() => void handleReject(user)} />
                          </>
                        ) : lifecycleActions.includes("enable") ? (
                          <MemberAction icon={CheckCircle2} label="启用用户" text="启用" disabled={processingUserId === user.id} onClick={() => void handleEnable(user)} />
                        ) : (
                          <MemberAction
                            icon={Ban}
                            label={isCurrentUser(user) ? "不能禁用自己" : "禁用用户"}
                            text="禁用"
                            disabled={isCurrentUser(user) || processingUserId === user.id || user.status === "disabled"}
                            onClick={() => void handleDisable(user)}
                          />
                        )}
                        <MemberAction
                          icon={Trash2}
                          label={isCurrentUser(user) ? "不能删除自己" : "删除用户"}
                          text="删除"
                          variant="danger"
                          disabled={isCurrentUser(user) || processingUserId === user.id}
                          onClick={() => void handleDelete(user)}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {users.length === 0 && <div className="orf-user-empty">没有匹配的用户。</div>}
        </div>
      </section>

      {dialog && (
        <Dialog
          open
          title={dialog.mode === "edit" ? "编辑用户" : "新增用户"}
          size="sm"
          mobileBottomSheet
          onClose={() => { if (!dialogBusy) dismissDialog(); }}
          showCloseButton={!dialogBusy}
          footer={
            <>
              <Button type="button" variant="secondary" disabled={dialogBusy} onClick={dismissDialog}>取消</Button>
              <Button type="submit" form="orf-user-form" disabled={dialogBusy}>
                {submitting ? "保存中" : dialog.mode === "edit" ? "保存" : "新增用户"}
              </Button>
            </>
          }
        >
          <form id="orf-user-form" className="orf-user-dialog" onSubmit={handleDialogSubmit}>
            <label>
              <span>姓名</span>
              <input className="orf-input" value={dialog.name} disabled={dialogBusy} onChange={(event) => setDialog({ ...dialog, name: event.target.value })} data-autofocus="true" required />
            </label>
            <label>
              <span>邮箱</span>
              <input
                className="orf-input"
                type="email"
                value={dialog.email}
                disabled={dialogBusy}
                onChange={(event) => setDialog({ ...dialog, email: event.target.value })}
                required
              />
            </label>
            <div>
              <span>角色</span>
              <SelectMenu
                ariaLabel="角色"
                value={dialog.role}
                options={roleOptions}
                disabled={dialogBusy || isEditingCurrentAdmin}
                onChange={(role) => setDialog({ ...dialog, role })}
              />
            </div>
            {dialog.mode === "edit" && (
              <div className="orf-user-password-reset">
                <label>
                  <span>新密码</span>
                  <input
                    className="orf-input"
                    type="password"
                    value={passwordDraft}
                    disabled={dialogBusy || !editingUser?.authLinked}
                    minLength={8}
                    onChange={(event) => setPasswordDraft(event.target.value)}
                    placeholder={editingUser?.authLinked ? "至少 8 位" : "未绑定登录身份"}
                  />
                </label>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={dialogBusy || !editingUser?.authLinked || passwordDraft.length < 8}
                  loading={passwordSubmitting}
                  onClick={() => void handlePasswordReset()}
                >
                  <KeyRound className="h-4 w-4" />
                  重置密码
                </Button>
              </div>
            )}
          </form>
        </Dialog>
      )}
    </div>
  );
}
