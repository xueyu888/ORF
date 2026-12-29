import { CheckCheck, ChevronDown, Loader2, Reply } from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { EmptyState } from "../../../components/primitives/EmptyState";
import type { ChatMessage, ChatUser } from "../../../types/orf";
import type { ChatAttachmentPreviewHandler } from "../preview/chatAttachmentPreview";
import type { ChatDriveResourceLinkTarget } from "../references/chatDriveResourceLinks";
import { formatDay } from "./chatFormat";
import { shouldCompactChatMessage } from "./chatMessagePresentation";
import {
  chatUnreadControlKind,
  type ChatFeedbackReference,
  resolveUnreadJumpTarget,
  type ChatUnreadJumpTarget,
  type UnreadAnchor,
} from "./chatModels";
import { ChatMessageItem } from "./ChatMessageItem";
import type { ChatOpenThreadOptions } from "./useChatThreadState";

type ChatMessageFeedProps = {
  canDeleteAnyMessage: boolean;
  canPin: boolean;
  currentUserId?: string;
  editingMessageId?: string | null;
  feedbackItems?: readonly ChatFeedbackReference[];
  textReferences?: readonly ChatFeedbackReference[];
  focusMessageId: string | null;
  canLoadLatest: boolean;
  hasNewerMessages?: boolean;
  hasOlderMessages: boolean;
  hasUnverifiedTailMessages?: boolean;
  loadingMessages: boolean;
  loadingOlderMessages: boolean;
  mentionableUsers: ChatUser[];
  messages: ChatMessage[];
  onAttachmentPreview: ChatAttachmentPreviewHandler;
  onCancelEdit: () => void;
  onClearUnread: () => void;
  onCopyLink: (message: ChatMessage) => void;
  onCopyMessage: (message: ChatMessage) => void;
  onDelete: (message: ChatMessage) => void;
  onDriveResourceLink?: (target: ChatDriveResourceLinkTarget) => void;
  onEdit: (message: ChatMessage) => void;
  onJumpUnread: (target: ChatUnreadJumpTarget) => void;
  onLoadLatest: () => void;
  onLoadOlder: () => void;
  onMarkUnread: (message: ChatMessage) => void;
  onOpenThreadInbox: () => void;
  onPin: (message: ChatMessage) => void;
  onPollClose: (message: ChatMessage) => Promise<void>;
  onPollVote: (message: ChatMessage, optionIds: string[]) => Promise<void>;
  onQuote?: (text: string) => void;
  onReaction: (message: ChatMessage, emojiName: string, options?: { mode?: "add" | "toggle" }) => void;
  onRemovePending: (message: ChatMessage) => void;
  onRequestAcknowledgement: (message: ChatMessage) => void;
  onRetryPending: (message: ChatMessage) => void;
  onSave: (message: ChatMessage) => void;
  onSaveEdit: (message: ChatMessage, body: string) => Promise<void>;
  onScroll: () => void;
  onThread: (rootMessageId: string, options?: ChatOpenThreadOptions) => void;
  reactionPickerMessageId: string | null;
  reactionPickerSignal: number;
  renderMessageBody?: (message: ChatMessage) => string | null | undefined;
  renderReferenceCard?: (message: ChatMessage) => ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
  unreadAnchor: UnreadAnchor | null;
  usersById: Map<string, ChatUser>;
};

type MessageListProps = Omit<
  ChatMessageFeedProps,
  "canLoadLatest" | "loadingMessages" | "onLoadLatest" | "onScroll" | "scrollRef"
>;

export function ChatMessageFeed({
  canDeleteAnyMessage,
  canPin,
  currentUserId,
  editingMessageId,
  feedbackItems,
  textReferences,
  focusMessageId,
  canLoadLatest,
  hasNewerMessages,
  hasOlderMessages,
  hasUnverifiedTailMessages,
  loadingMessages,
  loadingOlderMessages,
  mentionableUsers,
  messages,
  onAttachmentPreview,
  onCancelEdit,
  onClearUnread,
  onCopyLink,
  onCopyMessage,
  onDelete,
  onDriveResourceLink,
  onEdit,
  onJumpUnread,
  onLoadLatest,
  onLoadOlder,
  onMarkUnread,
  onOpenThreadInbox,
  onPin,
  onPollClose,
  onPollVote,
  onQuote,
  onReaction,
  onRemovePending,
  onRequestAcknowledgement,
  onRetryPending,
  onSave,
  onSaveEdit,
  onScroll,
  onThread,
  reactionPickerMessageId,
  reactionPickerSignal,
  renderMessageBody,
  renderReferenceCard,
  scrollRef,
  unreadAnchor,
  usersById,
}: ChatMessageFeedProps) {
  return (
    <div className="orf-chat-feed-stage">
      <div className="orf-chat-message-scroll" ref={scrollRef} onScroll={onScroll}>
        {loadingMessages && messages.length > 0 && (
          <div className="orf-chat-message-loading-chip" role="status">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            <span>同步消息</span>
          </div>
        )}
        {loadingMessages && messages.length === 0 ? (
          <div className="orf-chat-message-loading"><Loader2 className="h-5 w-5 animate-spin" /> 加载消息</div>
        ) : (
          <MessageList
            canPin={canPin}
            canDeleteAnyMessage={canDeleteAnyMessage}
            currentUserId={currentUserId}
            editingMessageId={editingMessageId}
            feedbackItems={textReferences ?? feedbackItems}
            focusMessageId={focusMessageId}
            hasNewerMessages={hasNewerMessages}
            hasOlderMessages={hasOlderMessages}
            hasUnverifiedTailMessages={hasUnverifiedTailMessages}
            loadingOlderMessages={loadingOlderMessages}
            mentionableUsers={mentionableUsers}
            messages={messages}
            onAttachmentPreview={onAttachmentPreview}
            onCancelEdit={onCancelEdit}
            onClearUnread={onClearUnread}
            onCopyLink={onCopyLink}
            onCopyMessage={onCopyMessage}
            onDelete={onDelete}
            onDriveResourceLink={onDriveResourceLink}
            onEdit={onEdit}
            onJumpUnread={onJumpUnread}
            onLoadOlder={onLoadOlder}
            onMarkUnread={onMarkUnread}
            onOpenThreadInbox={onOpenThreadInbox}
            onPin={onPin}
            onPollClose={onPollClose}
            onPollVote={onPollVote}
            onQuote={onQuote}
            onReaction={onReaction}
            onRemovePending={onRemovePending}
            onRequestAcknowledgement={onRequestAcknowledgement}
            onRetryPending={onRetryPending}
            onSave={onSave}
            onSaveEdit={onSaveEdit}
            onThread={onThread}
            reactionPickerMessageId={reactionPickerMessageId}
            reactionPickerSignal={reactionPickerSignal}
            renderMessageBody={renderMessageBody}
            renderReferenceCard={renderReferenceCard}
            unreadAnchor={unreadAnchor}
            usersById={usersById}
          />
        )}
      </div>
      {canLoadLatest && (
        <button className="orf-chat-scroll-latest" type="button" onClick={onLoadLatest}>
          <ChevronDown className="h-4 w-4" />
          回到最新
        </button>
      )}
    </div>
  );
}

function MessageList({
  onAttachmentPreview,
  canDeleteAnyMessage,
  canPin,
  currentUserId,
  editingMessageId,
  feedbackItems,
  textReferences,
  focusMessageId,
  hasNewerMessages,
  hasOlderMessages,
  hasUnverifiedTailMessages,
  loadingOlderMessages,
  mentionableUsers,
  messages,
  onCopyLink,
  onCopyMessage,
  onCancelEdit,
  onClearUnread,
  onDelete,
  onDriveResourceLink,
  onEdit,
  onJumpUnread,
  onLoadOlder,
  onMarkUnread,
  onOpenThreadInbox,
  onPin,
  onPollClose,
  onPollVote,
  onQuote,
  onReaction,
  onRemovePending,
  onRequestAcknowledgement,
  onRetryPending,
  onSave,
  onSaveEdit,
  onThread,
  reactionPickerMessageId,
  reactionPickerSignal,
  renderMessageBody,
  renderReferenceCard,
  usersById,
  unreadAnchor,
}: MessageListProps) {
  if (messages.length === 0) {
    return <EmptyState compact title="这里还没有消息。" />;
  }
  let lastDay = "";
  const unreadTarget = resolveUnreadJumpTarget({
    currentUserId,
    hasNewerMessages,
    hasOlderMessages,
    hasUnverifiedTailMessages,
    messages,
    unreadAnchor,
  });
  const unreadDividerIndex = unreadTarget?.dividerIndex ?? -1;
  const unreadMessageId = unreadTarget?.messageId ?? null;
  const threadMentionCount = unreadAnchor?.threadMentionCount ?? 0;
  const threadUnreadCount = unreadAnchor?.threadUnreadCount ?? 0;
  const unreadControl = chatUnreadControlKind({
    hasMainTarget: Boolean(unreadTarget),
    threadMentionCount,
    threadUnreadCount,
  });
  return (
    <div className="orf-chat-message-list">
      {unreadTarget && unreadControl === "main" && (
        <div className="orf-chat-unread-controls">
          <button className="orf-chat-unread-jump" type="button" title="跳到未读" onClick={() => onJumpUnread(unreadTarget.jumpTarget)}>
            <ChevronDown className="h-4 w-4" />
            {unreadAnchor?.unreadCount ? `${unreadAnchor.unreadCount} 条未读` : "跳到未读"}
          </button>
          <button className="orf-chat-unread-clear" type="button" onClick={onClearUnread}>
            <CheckCheck className="h-4 w-4" />
            标记已读
          </button>
        </div>
      )}
      {unreadControl === "threadMention" && (
        <div className="orf-chat-unread-controls">
          <button
            className="orf-chat-unread-jump"
            type="button"
            onClick={() => onJumpUnread({ contextRequired: true, surface: "threadMention" })}
          >
            <Reply className="h-4 w-4" />
            跳到最早 @（{threadMentionCount}）
          </button>
          <button className="orf-chat-unread-clear" type="button" onClick={onClearUnread}>
            <CheckCheck className="h-4 w-4" />
            标记已读
          </button>
        </div>
      )}
      {unreadControl === "threadInbox" && (
        <div className="orf-chat-unread-controls">
          <button className="orf-chat-unread-jump" type="button" onClick={onOpenThreadInbox}>
            <Reply className="h-4 w-4" />
            {threadUnreadCount} 条话题未读
          </button>
          <button className="orf-chat-unread-clear" type="button" onClick={onClearUnread}>
            <CheckCheck className="h-4 w-4" />
            标记已读
          </button>
        </div>
      )}
      {hasOlderMessages && (
        <button className="orf-chat-load-older" disabled={loadingOlderMessages} type="button" onClick={onLoadOlder}>
          {loadingOlderMessages ? <Loader2 className="h-4 w-4 animate-spin" /> : <ChevronDown className="h-4 w-4" />}
          加载更早消息
        </button>
      )}
      {messages.map((message, index) => {
        const day = formatDay(message.createdAt);
        const showDay = day !== lastDay;
        lastDay = day;
        const compact = !showDay && unreadDividerIndex !== index && shouldCompactChatMessage(messages[index - 1], message);
        return (
          <div key={message.id}>
            {showDay && <div className="orf-chat-day-divider"><span>{day}</span></div>}
            {unreadDividerIndex === index && (
              <div className="orf-chat-unread-divider" id="orf-chat-unread-divider">
                <span>新消息</span>
              </div>
            )}
            <ChatMessageItem
              canPin={canPin}
              canDeleteAnyMessage={canDeleteAnyMessage}
              compact={compact}
              currentUserId={currentUserId}
              editing={editingMessageId === message.id}
              feedbackItems={feedbackItems}
              firstUnread={unreadMessageId === message.id}
              focused={focusMessageId === message.id}
              mentionableUsers={mentionableUsers}
              message={message}
              onAttachmentPreview={onAttachmentPreview}
              onCancelEdit={onCancelEdit}
              onCopyLink={onCopyLink}
              onCopyMessage={onCopyMessage}
              onDelete={onDelete}
              onDriveResourceLink={onDriveResourceLink}
              onEdit={onEdit}
              onMarkUnread={onMarkUnread}
              onPin={onPin}
              onPollClose={onPollClose}
              onPollVote={onPollVote}
              onQuote={onQuote}
              onReaction={onReaction}
              onRemovePending={onRemovePending}
              onRequestAcknowledgement={onRequestAcknowledgement}
              onRetryPending={onRetryPending}
              onSave={onSave}
              onSaveEdit={onSaveEdit}
              onThread={onThread}
              reactionPickerSignal={reactionPickerMessageId === message.id ? reactionPickerSignal : undefined}
              renderMessageBody={renderMessageBody}
              renderReferenceCard={renderReferenceCard}
              usersById={usersById}
            />
          </div>
        );
      })}
    </div>
  );
}
