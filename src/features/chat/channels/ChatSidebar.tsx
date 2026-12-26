import { clsx } from "clsx";
import { BellOff, ChevronDown, ChevronRight, Hash, MessageSquare, Reply, Search } from "lucide-react";
import { type ReactNode, useId, useMemo, useState } from "react";
import { EmptyState } from "../../../components/primitives/EmptyState";
import { IconButton } from "../../../components/ui";
import type { ChatChannel, ChatUser } from "../../../types/orf";
import { channelIcon, chatChannelDisplayLabel, chatDirectPeer } from "./chatChannelPresentation";
import { formatPresence } from "./chatPresence";
import { currentMembership } from "../feed/chatModels";
import { buildChatSidebarNavigation, type ChatSidebarChannelGroupId } from "./chatSidebarModel";
import { ChatGroupAvatar } from "./ChatGroupAvatar";
import { ChatPresenceAvatar } from "./ChatPresenceAvatar";

export type ChatSidebarCreateCommand = {
  kind: "channel" | "conversation";
  onSelect: () => void;
};

type ChatSidebarProps = {
  activeChannelId: string | null;
  channels: ChatChannel[];
  createCommands: ChatSidebarCreateCommand[];
  currentUserId?: string;
  draftChannelIds: Set<string>;
  onOpenConversationWithUser: (userId: string) => void;
  onOpenChannel: (channelId: string) => void;
  onPreviewChannel: (channelId: string) => void;
  query: string;
  setQuery: (value: string) => void;
  users: ChatUser[];
};

type ChatSidebarGroupId = "system" | "addressBook" | ChatSidebarChannelGroupId;

const lastMessageTime = new Intl.DateTimeFormat("zh-CN", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
});

export function ChatSidebar({
  activeChannelId,
  channels,
  createCommands,
  currentUserId,
  draftChannelIds,
  onOpenConversationWithUser,
  onOpenChannel,
  onPreviewChannel,
  query,
  setQuery,
  users,
}: ChatSidebarProps) {
  const [collapsedGroupIds, setCollapsedGroupIds] = useState<Set<ChatSidebarGroupId>>(() => new Set());
  const usersById = useMemo(() => new Map(users.map((user) => [user.id, user])), [users]);
  const navigation = useMemo(() => buildChatSidebarNavigation({
    channels,
    currentUserId,
    query,
    users,
  }), [channels, currentUserId, query, users]);
  const toggleGroupCollapsed = (groupId: ChatSidebarGroupId) => {
    setCollapsedGroupIds((items) => {
      const next = new Set(items);
      if (next.has(groupId)) {
        next.delete(groupId);
      } else {
        next.add(groupId);
      }
      return next;
    });
  };

  const { systemChannels, recent, addressBook } = navigation;
  const channelCount = addressBook.channelSections.reduce((total, section) => total + section.channels.length, 0);
  const renderChannel = (channel: ChatChannel) => {
    const label = chatChannelDisplayLabel(channel, currentUserId, usersById);
    const directPeer = chatDirectPeer(channel, currentUserId, usersById);
    const Icon = channelIcon(channel);
    const muted = currentMembership(channel, currentUserId)?.muted;

    return (
      <button
        type="button"
        className={clsx(
          "orf-chat-channel-item",
          channel.systemKind ? "orf-chat-system-conversation-item" : "orf-chat-channel-item-with-avatar",
          channel.id === activeChannelId && "orf-chat-channel-item-active",
          muted && "orf-chat-channel-item-muted",
        )}
        key={channel.id}
        aria-current={channel.id === activeChannelId || undefined}
        onFocus={() => onPreviewChannel(channel.id)}
        onMouseEnter={() => onPreviewChannel(channel.id)}
        onClick={() => onOpenChannel(channel.id)}
      >
        {channel.systemKind ? (
          <Icon className="h-4 w-4" />
        ) : directPeer ? (
          <ChatPresenceAvatar className="orf-chat-channel-avatar" currentUserId={currentUserId} frame={false} name={directPeer.name} size="sm" user={directPeer} />
        ) : (
          <ChatGroupAvatar channel={channel} className="orf-chat-channel-avatar" currentUserId={currentUserId} usersById={usersById} />
        )}
        <span className="orf-chat-channel-name">
          <span className="truncate" title={label}>{label}</span>
          {channel.lastMessageAt && (
            <time dateTime={channel.lastMessageAt}>{lastMessageTime.format(new Date(channel.lastMessageAt))}</time>
          )}
        </span>
        <span className="orf-chat-channel-badges">
          {muted && <BellOff aria-label="已静音" className="orf-chat-badge-muted h-3.5 w-3.5" />}
          <ChannelBadges channel={channel} hasDraft={draftChannelIds.has(channel.id)} />
        </span>
      </button>
    );
  };

  return (
    <aside className="orf-chat-sidebar" aria-label="聊天列表">
      <div className="orf-chat-sidebar-header">
        <div>
          <strong>消息</strong>
          <span>{users.length} 位成员</span>
        </div>
        {createCommands.length > 0 && (
          <div className="orf-chat-sidebar-create">
            {createCommands.map(({ kind, onSelect }) => (
              <IconButton
                key={kind}
                icon={kind === "channel" ? Hash : MessageSquare}
                label={kind === "channel" ? "新建频道" : "打开私信"}
                onClick={onSelect}
              />
            ))}
          </div>
        )}
      </div>
      <label className="orf-chat-search-box">
        <Search className="h-4 w-4" />
        <input aria-label="搜索频道、私信或成员" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索频道、私信或成员" />
      </label>
      <div className="orf-chat-channel-groups">
        {systemChannels.length > 0 && (
          <ChatSidebarGroupSection
            collapsed={collapsedGroupIds.has("system")}
            groupId="system"
            title="系统"
            onToggleCollapsed={toggleGroupCollapsed}
          >
            {systemChannels.map(renderChannel)}
          </ChatSidebarGroupSection>
        )}
        {recent.channels.length > 0 && (
          <ChatSidebarGroupSection
            collapsed={collapsedGroupIds.has(recent.id)}
            groupId={recent.id}
            title={recent.title}
            onToggleCollapsed={toggleGroupCollapsed}
          >
            {recent.channels.map(renderChannel)}
          </ChatSidebarGroupSection>
        )}
        {(addressBook.users.length > 0 || channelCount > 0) && (
          <ChatSidebarGroupSection
            collapsed={collapsedGroupIds.has("addressBook")}
            groupId="addressBook"
            summary={`${addressBook.users.length} 人 · ${channelCount} 个频道`}
            title={addressBook.title}
            onToggleCollapsed={toggleGroupCollapsed}
          >
            <div className="orf-chat-address-book">
              {addressBook.users.length > 0 && (
                <AddressBookSection title="成员">
                  <UserRows
                    currentUserId={currentUserId}
                    onOpenConversationWithUser={onOpenConversationWithUser}
                    users={addressBook.users}
                  />
                </AddressBookSection>
              )}
              {addressBook.channelSections.map((section) => section.channels.length > 0 && (
                <AddressBookSection key={section.id} title={section.title}>
                  {section.channels.map(renderChannel)}
                </AddressBookSection>
              ))}
            </div>
          </ChatSidebarGroupSection>
        )}
        {query.trim() && !navigation.hasResults && <EmptyState compact title="没有匹配的频道、私信或成员" />}
      </div>
    </aside>
  );
}

function ChannelBadges({ channel, hasDraft }: { channel: ChatChannel; hasDraft: boolean }) {
  const { mentionCount, unreadCount, threadUnreadCount } = channel;
  if (channel.systemKind) {
    const total = unreadCount + threadUnreadCount;
    return total > 0 ? <span className="orf-chat-badge-unread">{total > 99 ? "99+" : total}</span> : null;
  }
  if (!mentionCount && !unreadCount && !threadUnreadCount) {
    return hasDraft ? <span className="orf-chat-badge-draft">草稿</span> : null;
  }
  return (
    <>
      {mentionCount > 0 && <span className="orf-chat-badge-mention">@{mentionCount}</span>}
      {unreadCount > 0 && <span className="orf-chat-badge-unread">{unreadCount}</span>}
      {threadUnreadCount > 0 && (
        <span className="orf-chat-channel-thread-unread" title={`${threadUnreadCount} 条话题未读`}>
          <Reply className="h-3 w-3" />
          {threadUnreadCount}
        </span>
      )}
    </>
  );
}

function AddressBookSection({ children, title }: { children: ReactNode; title: string }) {
  return (
    <div className="orf-chat-address-book-section">
      <div className="orf-chat-address-book-section-title">{title}</div>
      <div className="orf-chat-address-book-section-items">{children}</div>
    </div>
  );
}

function UserRows({
  currentUserId,
  onOpenConversationWithUser,
  users,
}: {
  currentUserId?: string;
  onOpenConversationWithUser: (userId: string) => void;
  users: ChatUser[];
}) {
  return (
    <div className="orf-chat-user-results">
      {users.map((user) => (
        <button
          aria-label={`和 ${user.name} 私聊`}
          className="orf-chat-user-result"
          key={user.id}
          type="button"
          onClick={() => onOpenConversationWithUser(user.id)}
        >
          <ChatPresenceAvatar className="orf-chat-channel-avatar" currentUserId={currentUserId} frame={false} name={user.name} size="sm" user={user} />
          <span className="truncate">{user.name}</span>
          <span className="orf-chat-user-presence">{formatPresence(user, currentUserId)}</span>
          <MessageSquare className="h-4 w-4" />
        </button>
      ))}
    </div>
  );
}

function ChatSidebarGroupSection({
  children,
  collapsed,
  groupId,
  onToggleCollapsed,
  summary,
  title,
}: {
  children: ReactNode;
  collapsed: boolean;
  groupId: ChatSidebarGroupId;
  onToggleCollapsed: (groupId: ChatSidebarGroupId) => void;
  summary?: string;
  title: string;
}) {
  const contentId = useId();
  const expanded = !collapsed;
  const Icon = expanded ? ChevronDown : ChevronRight;
  return (
    <section className="orf-chat-channel-group" data-collapsed={collapsed ? "true" : "false"}>
      <div className="orf-chat-channel-group-title">
        <button
          type="button"
          className="orf-chat-channel-group-toggle"
          aria-controls={contentId}
          aria-expanded={expanded}
          title={expanded ? `收起${title}` : `展开${title}`}
          onClick={() => onToggleCollapsed(groupId)}
        >
          <Icon className="h-3.5 w-3.5" />
          <span className="truncate">{title}</span>
        </button>
        {summary && <span className="orf-chat-channel-group-summary">{summary}</span>}
      </div>
      <div className="orf-chat-channel-group-items" id={contentId} hidden={collapsed}>
        {children}
      </div>
    </section>
  );
}
