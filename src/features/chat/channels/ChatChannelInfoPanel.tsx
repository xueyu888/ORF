import { useEffect, useMemo, useState } from "react";
import { Check, GitBranch, Loader2, Plus, Power, Trash2 } from "lucide-react";
import { Input, Textarea } from "../../../components/primitives";
import { useDirectory } from "../../../state/contexts/DirectoryContext";
import { SelectMenu } from "../../../components/SelectMenu";
import { Button, IconButton } from "../../../components/ui";
import { chatChannelAllowsIntegrationProvider } from "../../../domain/chatIntegrationProvider";
import { isChatConversation } from "../../../domain/chatConversation";
import {
  createGitLabOrfChatChannelSubscription,
  deleteGitLabOrfChatChannelSubscription,
  getGitLabOrfChatChannelSubscriptions,
  updateGitLabOrfChatChannelSubscription,
  type GitLabOrfChatEventType,
  type GitLabOrfChatSettingsData,
  type GitLabOrfChatSubscription,
} from "../../../state/apiClient";
import type { ChatChannel, ChatUser } from "../../../types/orf";
import { formatPresence } from "./chatPresence";
import { ChatPresenceAvatar } from "./ChatPresenceAvatar";
import { ChatUserPicker } from "./ChatUserPicker";

type ChatChannelInfoPanelProps = {
  canManage: boolean;
  channel: ChatChannel;
  currentUserId?: string;
  memberSearchFocusSignal?: number;
  onAddMembers: (userIds: string[]) => Promise<void>;
  onRemoveMember: (userId: string) => Promise<void>;
  onUpdateChannel: (input: Partial<Pick<ChatChannel, "displayName" | "header" | "projectId" | "purpose">>) => Promise<void>;
  users: ChatUser[];
  usersById: Map<string, ChatUser>;
};

export function ChatChannelInfoPanel({
  canManage,
  channel,
  currentUserId,
  memberSearchFocusSignal,
  onAddMembers,
  onRemoveMember,
  onUpdateChannel,
  users,
  usersById,
}: ChatChannelInfoPanelProps) {
  const { projects } = useDirectory();
  const [selectedUserIds, setSelectedUserIds] = useState<string[]>([]);
  const [displayName, setDisplayName] = useState(channel.displayName);
  const [purpose, setPurpose] = useState(channel.purpose);
  const [header, setHeader] = useState(channel.header);
  const [projectId, setProjectId] = useState(channel.projectId ?? "");
  const [savingDetails, setSavingDetails] = useState(false);
  const [savingMembers, setSavingMembers] = useState(false);
  const [memberMutationError, setMemberMutationError] = useState<string | null>(null);
  const [removingUserId, setRemovingUserId] = useState<string | null>(null);
  const memberIds = new Set(channel.members.map((member) => member.userId));
  const candidates = users.filter((user) => !memberIds.has(user.id));
  const isConversation = isChatConversation(channel);
  const canEditChannelMetadata = canManage && !isConversation;
  const canEditConversationHeader = isConversation;
  const canManageMembership = canManage && channel.type === "private";
  const canUseGitLabSubscriptions = !isConversation
    && (channel.type === "public" || channel.type === "private")
    && chatChannelAllowsIntegrationProvider(channel, "gitlab");
  const boundProject = useMemo(
    () =>
      projects.find((project) => project.id === channel.projectId)
      ?? (channel.projectId && channel.projectName ? { id: channel.projectId, name: channel.projectName } : null),
    [channel.projectId, channel.projectName, projects],
  );
  const projectOptions = useMemo(() => {
    if (!boundProject || projects.some((project) => project.id === boundProject.id)) return projects;
    return [boundProject, ...projects];
  }, [boundProject, projects]);
  const detailsChanged =
    displayName !== channel.displayName
    || purpose !== channel.purpose
    || header !== channel.header
    || projectId !== (channel.projectId ?? "");
  const conversationHeaderChanged = header !== channel.header;
  const conversationLabel = "私聊";

  useEffect(() => {
    setDisplayName(channel.displayName);
    setPurpose(channel.purpose);
    setHeader(channel.header);
    setProjectId(channel.projectId ?? "");
    setSavingDetails(false);
    setSavingMembers(false);
    setMemberMutationError(null);
    setRemovingUserId(null);
    setSelectedUserIds([]);
  }, [channel.displayName, channel.header, channel.id, channel.projectId, channel.purpose]);

  const saveDetails = async () => {
    if (!canEditChannelMetadata || !displayName.trim()) return;
    setSavingDetails(true);
    try {
      await onUpdateChannel({
        displayName: displayName.trim(),
        purpose: purpose.trim(),
        header: header.trim(),
        projectId: projectId || null,
      });
    } finally {
      setSavingDetails(false);
    }
  };
  const saveConversationHeader = async () => {
    if (!canEditConversationHeader) return;
    setSavingDetails(true);
    try {
      await onUpdateChannel({ header: header.trim() });
    } finally {
      setSavingDetails(false);
    }
  };
  const toggleSelectedUser = (userId: string) => {
    setSelectedUserIds((items) => items.includes(userId) ? items.filter((id) => id !== userId) : [...items, userId]);
  };
  const addSelectedMembers = async () => {
    if (selectedUserIds.length === 0 || savingMembers) return;
    setSavingMembers(true);
    setMemberMutationError(null);
    try {
      await onAddMembers(selectedUserIds);
      setSelectedUserIds([]);
    } catch (error) {
      setMemberMutationError(error instanceof Error ? error.message : "添加成员失败");
    } finally {
      setSavingMembers(false);
    }
  };
  const removeMember = async (userId: string) => {
    if (removingUserId) return;
    setRemovingUserId(userId);
    setMemberMutationError(null);
    try {
      await onRemoveMember(userId);
    } catch (error) {
      setMemberMutationError(error instanceof Error ? error.message : "移除成员失败");
    } finally {
      setRemovingUserId(null);
    }
  };

  return (
    <div className="orf-chat-info-panel">
      {canEditChannelMetadata ? (
        <div className="orf-chat-info-section">
          <label>频道设置</label>
          <div className="orf-chat-info-fields">
            <Input aria-label="频道名" value={displayName} onChange={(event) => setDisplayName(event.target.value)} placeholder="频道名" />
            <SelectMenu
              ariaLabel="绑定项目"
              value={projectId}
              searchable
              searchPlaceholder="搜索项目"
              options={[
                { value: "", label: "不绑定项目", alwaysVisible: true },
                ...projectOptions.map((project) => ({ value: project.id, label: project.name })),
              ]}
              onChange={setProjectId}
            />
            <Textarea aria-label="频道说明" value={purpose} onChange={(event) => setPurpose(event.target.value)} placeholder="频道说明" rows={3} />
            <Textarea aria-label="频道标题" value={header} onChange={(event) => setHeader(event.target.value)} placeholder="频道标题" rows={3} />
          </div>
          <Button disabled={!detailsChanged || !displayName.trim() || savingDetails} onClick={() => void saveDetails()} variant="secondary">
            {savingDetails ? "保存中" : "保存频道设置"}
          </Button>
        </div>
      ) : canEditConversationHeader ? (
        <div className="orf-chat-info-section">
          <label>{conversationLabel}标题</label>
          <div className="orf-chat-info-fields">
            <Textarea aria-label={`${conversationLabel}标题`} value={header} onChange={(event) => setHeader(event.target.value)} placeholder={`${conversationLabel}标题`} rows={3} />
          </div>
          <Button disabled={!conversationHeaderChanged || savingDetails} onClick={() => void saveConversationHeader()} variant="secondary">
            {savingDetails ? "保存中" : `保存${conversationLabel}标题`}
          </Button>
        </div>
      ) : (
        <>
          {isConversation ? null : (
            <div className="orf-chat-info-section">
              <label>频道说明</label>
              <p>{channel.purpose || "暂无说明"}</p>
            </div>
          )}
          {!isConversation && (
            <div className="orf-chat-info-section">
              <label>绑定项目</label>
              <p>{boundProject?.name ?? "未绑定项目"}</p>
            </div>
          )}
          <div className="orf-chat-info-section">
            <label>{isConversation ? `${conversationLabel}标题` : "频道标题"}</label>
            <p>{channel.header || "暂无标题"}</p>
          </div>
        </>
      )}
      {canManageMembership && (
        <div className="orf-chat-info-section">
          <label>添加成员</label>
          {candidates.length > 0 ? (
            <>
              <ChatUserPicker
                className="orf-chat-info-user-picker"
                currentUserId={currentUserId}
                emptyLabel="没有可添加成员"
                focusSignal={memberSearchFocusSignal}
                onToggleUser={toggleSelectedUser}
                placeholder="查找成员"
                selectedUserIds={selectedUserIds}
                users={candidates}
              />
              <Button disabled={selectedUserIds.length === 0 || savingMembers} onClick={() => void addSelectedMembers()} variant="secondary">
                {savingMembers ? "添加中" : "添加成员"}
              </Button>
            </>
          ) : (
            <div className="orf-chat-member-empty">没有可添加成员</div>
          )}
          {memberMutationError && <div className="orf-chat-member-error">{memberMutationError}</div>}
        </div>
      )}
      {canUseGitLabSubscriptions && (
        <GitLabChannelSubscriptionPanel canManage={canManage} channelId={channel.id} />
      )}
      <div className="orf-chat-info-section">
        <label>成员</label>
        <div className="orf-chat-member-list">
          {channel.members.map((member) => {
            const user = usersById.get(member.userId);
            return (
              <div key={member.userId}>
                <ChatPresenceAvatar className="orf-chat-member-avatar" currentUserId={currentUserId} name={user?.name ?? "成员"} size="sm" user={user} />
                <span>{user?.name ?? "未知成员"}</span>
                <small>{member.role} · {formatPresence(user, currentUserId)}</small>
                {canManageMembership && member.userId !== currentUserId && (
                  <button disabled={removingUserId === member.userId} type="button" onClick={() => void removeMember(member.userId)}>
                    {removingUserId === member.userId ? "移除中" : "移除"}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function GitLabChannelSubscriptionPanel({ canManage, channelId }: { canManage: boolean; channelId: string }) {
  const [settings, setSettings] = useState<GitLabOrfChatSettingsData | null>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "success" | "error">("idle");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [draftScope, setDraftScope] = useState<"group" | "project">("group");
  const [draftProjectId, setDraftProjectId] = useState("");
  const [draftEventTypes, setDraftEventTypes] = useState<GitLabOrfChatEventType[]>([]);
  const [saving, setSaving] = useState(false);
  const [mutatingId, setMutatingId] = useState<string | null>(null);
  const selectedProject = settings?.projects.find((project) => project.id === draftProjectId) ?? null;
  const canCreate = Boolean(canManage && settings && draftEventTypes.length > 0 && (draftScope === "group" || selectedProject));

  useEffect(() => {
    let cancelled = false;
    setSettings(null);
    setStatus("loading");
    setErrorMessage(null);
    setDraftScope("group");
    setDraftProjectId("");
    setDraftEventTypes([]);
    setSaving(false);
    setMutatingId(null);
    void getGitLabOrfChatChannelSubscriptions(channelId)
      .then((data) => {
        if (cancelled) return;
        applySettings(data, "reset");
        setStatus("success");
      })
      .catch((error) => {
        if (cancelled) return;
        setStatus("error");
        setErrorMessage(error instanceof Error ? error.message : "GitLab 订阅加载失败");
      });
    return () => {
      cancelled = true;
    };
  }, [channelId]);

  const applySettings = (data: GitLabOrfChatSettingsData, mode: "preserve" | "reset" = "preserve") => {
    setSettings(data);
    setDraftProjectId((current) => mode === "reset" ? data.projects[0]?.id || "" : current || data.projects[0]?.id || "");
    setDraftEventTypes((current) => mode === "reset" ? data.eventTypes : current.length > 0 ? current : data.eventTypes);
  };

  const toggleDraftEventType = (eventType: GitLabOrfChatEventType) => {
    setDraftEventTypes((current) =>
      current.includes(eventType) ? current.filter((item) => item !== eventType) : [...current, eventType],
    );
  };

  const createSubscription = async () => {
    if (!settings || !canManage || !canCreate || saving) return;
    setSaving(true);
    setErrorMessage(null);
    try {
      const data = await createGitLabOrfChatChannelSubscription({
        channelId,
        eventTypes: draftEventTypes,
        projectId: draftScope === "project" ? selectedProject?.id : undefined,
        projectPath: draftScope === "project" ? selectedProject?.path : undefined,
        projectUrl: draftScope === "project" ? selectedProject?.url : undefined,
        scope: draftScope,
      });
      applySettings(data);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "GitLab 订阅创建失败");
    } finally {
      setSaving(false);
    }
  };

  const toggleSubscription = async (subscription: GitLabOrfChatSubscription) => {
    if (!canManage || mutatingId) return;
    setMutatingId(subscription.id);
    setErrorMessage(null);
    try {
      const data = await updateGitLabOrfChatChannelSubscription({
        channelId,
        enabled: !subscription.enabled,
        subscriptionId: subscription.id,
      });
      applySettings(data);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "GitLab 订阅更新失败");
    } finally {
      setMutatingId(null);
    }
  };

  const deleteSubscription = async (subscription: GitLabOrfChatSubscription) => {
    if (!canManage || mutatingId) return;
    setMutatingId(subscription.id);
    setErrorMessage(null);
    try {
      const data = await deleteGitLabOrfChatChannelSubscription({
        channelId,
        subscriptionId: subscription.id,
      });
      applySettings(data);
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : "GitLab 订阅删除失败");
    } finally {
      setMutatingId(null);
    }
  };

  return (
    <div className="orf-chat-info-section orf-chat-gitlab-section">
      <label>GitLab 订阅</label>
      {status === "loading" && <div className="orf-chat-gitlab-state">加载中...</div>}
      {status === "error" && <div className="orf-chat-member-error">{errorMessage ?? "GitLab 订阅加载失败"}</div>}
      {settings && (
        <>
          <div className="orf-chat-gitlab-summary">
            <span data-active={settings.config.enabled}>集成</span>
            <span data-active={settings.config.webhookConfigured}>Webhook</span>
            <span>Group: {settings.config.groupPath}</span>
          </div>
          {canManage && <div className="orf-chat-gitlab-create">
            <SelectMenu<"group" | "project">
              ariaLabel="GitLab 订阅范围"
              value={draftScope}
              disabled={saving}
              options={[
                { value: "group", label: "整个 group" },
                { value: "project", label: "单个 project" },
              ]}
              onChange={setDraftScope}
            />
            {draftScope === "project" && (
              <SelectMenu
                ariaLabel="GitLab 项目"
                value={draftProjectId}
                disabled={saving || settings.projects.length === 0}
                placeholder="暂无 project"
                searchable
                searchPlaceholder="搜索项目"
                options={settings.projects.map((project) => ({ value: project.id, label: project.path }))}
                onChange={setDraftProjectId}
              />
            )}
            <div className="orf-chat-gitlab-events" role="group" aria-label="订阅事件">
              {settings.eventTypes.map((eventType) => {
                const selected = draftEventTypes.includes(eventType);
                return (
                  <button
                    key={eventType}
                    type="button"
                    aria-pressed={selected}
                    disabled={saving}
                    onClick={() => toggleDraftEventType(eventType)}
                  >
                    <Check aria-hidden="true" size={14} visibility={selected ? "visible" : "hidden"} />
                    {gitLabEventTypeLabel(eventType)}
                  </button>
                );
              })}
            </div>
            <Button disabled={!canCreate || saving} onClick={() => void createSubscription()} variant="secondary">
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
              订阅
            </Button>
          </div>}
          {settings.gitlabProjectListError && <div className="orf-chat-member-error">{settings.gitlabProjectListError}</div>}
          <div className="orf-chat-gitlab-list">
            {settings.subscriptions.length === 0 ? (
              <div className="orf-chat-gitlab-state">暂无订阅</div>
            ) : (
              settings.subscriptions.map((subscription) => (
                <div key={subscription.id} className="orf-chat-gitlab-item">
                  <GitBranch className="h-4 w-4" />
                  <div>
                    <strong>{subscription.scope === "group" ? subscription.gitlabGroupPath : subscription.gitlabProjectPath}</strong>
                    <small>{subscription.eventTypes.map(gitLabEventTypeLabel).join(" / ")} · {subscription.enabled ? "启用" : "停用"}</small>
                  </div>
                  {canManage && (
                    <>
                      <IconButton
                        icon={Power}
                        label={subscription.enabled ? "停用订阅" : "启用订阅"}
                        loading={mutatingId === subscription.id}
                        onClick={() => void toggleSubscription(subscription)}
                      />
                      <IconButton
                        icon={Trash2}
                        label="删除订阅"
                        disabled={mutatingId === subscription.id}
                        onClick={() => void deleteSubscription(subscription)}
                      />
                    </>
                  )}
                </div>
              ))
            )}
          </div>
          {errorMessage && <div className="orf-chat-member-error">{errorMessage}</div>}
        </>
      )}
    </div>
  );
}

function gitLabEventTypeLabel(eventType: GitLabOrfChatEventType) {
  switch (eventType) {
    case "push":
      return "Push";
    case "tag_push":
      return "Tag";
    case "merge_request":
      return "MR";
    case "issue":
      return "Issue";
    case "pipeline":
      return "Pipeline";
  }
}
