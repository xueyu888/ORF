import { Archive, ArrowLeft, Bell, BellOff, Bookmark, EyeOff, Folder, Inbox, Info, MoreHorizontal, Pin, Reply, Search, Star, Trash2, UserPlus, Users } from "lucide-react";
import { Link } from "react-router-dom";
import { ChatActionMenu } from "./ChatActionMenu";
import { IconButton, actionButtonClassName } from "../../../components/ui";
import { isChatConversation } from "../../../domain/chatConversation";
import type { ChatChannel, ChatUser } from "../../../types/orf";
import { ChatIntegrationBrandMark, chatChannelIntegrationBrand } from "./chatIntegrationBrand";
import { channelIcon, chatChannelDisplayLabel, chatChannelInfoLabel, chatChannelMemberNamePreview } from "./chatChannelPresentation";
import { currentMembership } from "../feed/chatModels";
import type { ActivePanel } from "./chatPanelTypes";

type ChatHeaderProps = {
  activePanel: ActivePanel;
  canManage: boolean;
  channel: ChatChannel;
  currentUserId?: string;
  hasDraft: boolean;
  onArchive: () => void;
  onClearDraft: () => void;
  onInfo: () => void;
  onFiles: () => void;
  onMarkUnread: () => void;
  onMemberSearch: () => void;
  onMobileBack?: () => void;
  onPins: () => void;
  projectFeedbackHref?: string;
  onSaved: () => void;
  onSearch: () => void;
  onThreads: () => void;
  onToggleFavorite: () => void;
  onToggleMuted: () => void;
  usersById: Map<string, ChatUser>;
};

export function ChatHeader({
  activePanel,
  canManage,
  channel,
  currentUserId,
  hasDraft,
  onArchive,
  onClearDraft,
  onInfo,
  onFiles,
  onMarkUnread,
  onMemberSearch,
  onMobileBack,
  onPins,
  projectFeedbackHref,
  onSaved,
  onSearch,
  onThreads,
  onToggleFavorite,
  onToggleMuted,
  usersById,
}: ChatHeaderProps) {
  const Icon = channelIcon(channel);
  const integrationBrand = chatChannelIntegrationBrand(channel);
  const membership = currentMembership(channel, currentUserId);
  const canManageMembership = canManage && channel.type === "private";
  const canUseChatDrive = !channel.systemKind && (channel.type === "public" || channel.type === "private");
  const infoLabel = chatChannelInfoLabel(channel);
  const title = chatChannelDisplayLabel(channel, currentUserId, usersById);
  const headerText = channel.header.trim();
  const threadLabel = channel.threadUnreadCount > 0 ? `话题收件箱，${channel.threadUnreadCount} 条未读` : "话题收件箱";
  const memberNames = chatChannelMemberNamePreview(channel, usersById, 4);

  return (
    <header className="orf-chat-header">
      {onMobileBack && (
        <IconButton className="orf-chat-header-back" icon={ArrowLeft} label="返回聊天列表" onClick={onMobileBack} />
      )}
      <button type="button" className="orf-chat-header-title" title={title} onClick={onInfo}>
        {integrationBrand ? (
          <ChatIntegrationBrandMark brand={integrationBrand} className="orf-chat-header-brand-mark" />
        ) : (
          <Icon className="h-5 w-5" />
        )}
        <span className="truncate">{title}</span>
      </button>
      <div className="orf-chat-header-meta">
        <span className="orf-chat-header-member-count">
          <Users className="h-3.5 w-3.5" />
          <span>{channel.memberCount}</span>
        </span>
        {headerText && <span className="orf-chat-header-description truncate" title={headerText}>{headerText}</span>}
        {memberNames && <span className="orf-chat-header-member-names truncate" title={memberNames}>{memberNames}</span>}
      </div>
      <div className="orf-chat-header-actions">
        <IconButton
          aria-pressed={activePanel === "search"}
          icon={Search}
          label="搜索消息"
          onClick={onSearch}
        />
        <button
          type="button"
          className={actionButtonClassName({ className: "orf-chat-header-thread-action", iconOnly: true, variant: "ghost" })}
          title={threadLabel}
          aria-label={threadLabel}
          aria-pressed={activePanel === "threads"}
          onClick={onThreads}
        >
          <Reply className="h-4 w-4" />
          {channel.threadUnreadCount > 0 && <span>{channel.threadUnreadCount}</span>}
        </button>
        {canUseChatDrive && (
          <IconButton
            aria-pressed={activePanel === "files"}
            className="orf-chat-header-resource-action"
            icon={Folder}
            label="群聊资源"
            onClick={onFiles}
          />
        )}
        <IconButton
          aria-pressed={activePanel === "info"}
          className="orf-chat-header-info-action"
          icon={Info}
          label={infoLabel}
          onClick={onInfo}
        />
        <ChatActionMenu
          className="orf-chat-header-more-menu"
          label="更多频道操作"
          icon={<MoreHorizontal className="h-4 w-4" />}
        >
          <button type="button" role="menuitem" onClick={onToggleFavorite}>
            <Star className="h-4 w-4" />
            {membership?.favorite ? "取消收藏" : "收藏频道"}
          </button>
          <button type="button" role="menuitem" onClick={onMarkUnread}>
            <EyeOff className="h-4 w-4" />
            标记未读
          </button>
          <button type="button" role="menuitem" onClick={onToggleMuted}>
            {membership?.muted ? <BellOff className="h-4 w-4" /> : <Bell className="h-4 w-4" />}
            {membership?.muted ? "取消静音" : "静音频道"}
          </button>
          {hasDraft && (
            <button type="button" role="menuitem" onClick={onClearDraft}>
              <Trash2 className="h-4 w-4" />
              清空草稿
            </button>
          )}
          {canManageMembership && (
            <button type="button" role="menuitem" onClick={onMemberSearch}>
              <UserPlus className="h-4 w-4" />
              添加成员
            </button>
          )}
          {channel.projectId && projectFeedbackHref && (
            <Link role="menuitem" to={projectFeedbackHref}>
              <Inbox className="h-4 w-4" />
              项目反馈
            </Link>
          )}
          <button type="button" role="menuitem" onClick={onPins}>
            <Pin className="h-4 w-4" />
            固定消息
          </button>
          <button type="button" role="menuitem" onClick={onSaved}>
            <Bookmark className="h-4 w-4" />
            已保存消息
          </button>
          {canManage && !isChatConversation(channel) && channel.name !== "orf-town-square" && (
            <button type="button" className="is-danger" role="menuitem" onClick={onArchive}>
              <Archive className="h-4 w-4" />
              归档频道
            </button>
          )}
        </ChatActionMenu>
      </div>
    </header>
  );
}
