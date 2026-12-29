import { useRef, type RefObject } from "react";
import type { ChatChannel, ChatMessage, ChatUser } from "../../../types/orf";
import { ChatComposer } from "../composer/ChatComposer";
import { ChatMessageFeed } from "../feed/ChatMessageFeed";
import { ChatTypingLine } from "../feed/ChatTypingLine";
import type { ChatSendHandler, ChatUnreadJumpTarget, UnreadAnchor } from "../feed/chatModels";
import type { ChatOpenThreadOptions } from "../feed/useChatThreadState";
import type { ChatPollCreateInput } from "../polls/chatPollModel";
import type { ChatAttachmentPreviewHandler } from "../preview/chatAttachmentPreview";
import type { ChatDriveResourceLinkTarget } from "../references/chatDriveResourceLinks";
import type { ChatTextReferenceSummary } from "../references/chatReferenceCardProvider";
import {
  renderChatSystemMessageBody,
  renderChatSystemReferenceCard,
} from "../references/chatSystemReferenceCards";
import { ChatHeader } from "./ChatHeader";
import { ChatPageEmptyChannelState } from "./ChatPageOverlays";
import type { ActivePanel } from "./chatPanelTypes";

type ChatMainColumnProps = {
  activeChannel: ChatChannel | null;
  activeChannelHasDraft: boolean;
  activeMentionableUsers: ChatUser[];
  activePanel: ActivePanel;
  attachmentMaxBytes: number;
  canManageActiveChannel: boolean;
  canWrite: boolean;
  currentUserId?: string;
  draftClearSignal: number;
  editingMessageId: string | null;
  focusMessageId: string | null;
  canLoadLatest: boolean;
  hasNewerMessages: boolean;
  hasOlderMessages: boolean;
  hasUnverifiedTailMessages?: boolean;
  loadingMessages: boolean;
  loadingOlderMessages: boolean;
  messageScrollRef: RefObject<HTMLDivElement | null>;
  messages: ChatMessage[];
  onArchive: () => Promise<void>;
  onAttachmentPreview: ChatAttachmentPreviewHandler;
  onCancelEdit: () => void;
  onClearDraft: () => void;
  onClearUnread: () => void;
  onComposerInteract?: () => void;
  onCopyLink: (message: ChatMessage) => void;
  onCopyMessage: (message: ChatMessage) => void;
  onCreatePoll: (input: ChatPollCreateInput) => Promise<void>;
  onDelete: (message: ChatMessage) => void;
  onDraftStateChange: (channelId: string, hasComposerDraft: boolean) => void;
  onDriveResourceLink: (target: ChatDriveResourceLinkTarget) => void;
  onEdit: (message: ChatMessage) => void;
  onEditLatest: () => void;
  onFiles: () => void;
  onInfo: () => void;
  onJumpUnread: (target: ChatUnreadJumpTarget) => Promise<void>;
  onLoadLatest: () => void;
  onLoadOlder: () => Promise<void>;
  onMarkChannelUnread: () => void;
  onMarkMessageUnread: (message: ChatMessage) => Promise<void>;
  onMemberSearch: () => void;
  onMobileBack: () => void;
  onOpenThreadInbox: () => void;
  onPin: (message: ChatMessage) => Promise<void>;
  onPins: () => void;
  onPollClose: (message: ChatMessage) => Promise<void>;
  onPollVote: (message: ChatMessage, optionIds: string[]) => Promise<void>;
  onReactToLatest: () => void;
  onReaction: (message: ChatMessage, emojiName: string, options?: { mode?: "add" | "toggle" }) => Promise<void>;
  onRemovePending: (message: ChatMessage) => void;
  onReplyToLatest: () => void;
  onRequestAcknowledgement: (message: ChatMessage) => Promise<void>;
  onRetryPending: (message: ChatMessage) => void;
  onSave: (message: ChatMessage) => Promise<void>;
  onSaveEdit: (message: ChatMessage, body: string) => Promise<void>;
  onSaved: () => void;
  onScroll: () => void;
  onSearch: () => void;
  onSend: ChatSendHandler;
  onThread: (rootMessageId: string, options?: ChatOpenThreadOptions) => Promise<void>;
  onThreads: () => void;
  onToggleFavorite: () => Promise<void>;
  onToggleMuted: () => Promise<void>;
  onTyping: (channelId: string) => void;
  reactionPickerMessageId: string | null;
  reactionPickerSignal: number;
  textReferences: readonly ChatTextReferenceSummary[];
  typingByUser: Map<string, { userName: string }>;
  unreadAnchor: UnreadAnchor | null;
  usersById: Map<string, ChatUser>;
};

export function ChatMainColumn(props: ChatMainColumnProps) {
  const { activeChannel } = props;
  const quoteRef = useRef<((text: string) => void) | null>(null);
  const canCompose = props.canWrite && !activeChannel?.systemKind;

  return (
    <section className="orf-chat-main">
      {activeChannel ? (
        <>
          <ChatHeader
            key={`header:${activeChannel.id}`}
            activePanel={props.activePanel}
            canManage={props.canManageActiveChannel}
            channel={activeChannel}
            currentUserId={props.currentUserId}
            hasDraft={props.activeChannelHasDraft}
            onArchive={props.onArchive}
            onClearDraft={props.onClearDraft}
            onFiles={props.onFiles}
            onInfo={props.onInfo}
            onMarkUnread={props.onMarkChannelUnread}
            onMemberSearch={props.onMemberSearch}
            onMobileBack={props.onMobileBack}
            onPins={props.onPins}
            onSaved={props.onSaved}
            onSearch={props.onSearch}
            onThreads={props.onThreads}
            onToggleFavorite={props.onToggleFavorite}
            onToggleMuted={props.onToggleMuted}
            usersById={props.usersById}
          />
          {/* Keep scroll events from the outgoing DOM viewport in their own channel. */}
          <ChatMessageFeed
            key={activeChannel.id}
            canDeleteAnyMessage={props.canManageActiveChannel}
            canPin={props.canManageActiveChannel}
            currentUserId={props.currentUserId}
            editingMessageId={props.editingMessageId}
            textReferences={props.textReferences}
            focusMessageId={props.focusMessageId}
            canLoadLatest={props.canLoadLatest}
            hasNewerMessages={props.hasNewerMessages}
            hasOlderMessages={props.hasOlderMessages}
            hasUnverifiedTailMessages={props.hasUnverifiedTailMessages}
            loadingMessages={props.loadingMessages}
            loadingOlderMessages={props.loadingOlderMessages}
            mentionableUsers={props.activeMentionableUsers}
            messages={props.messages}
            onAttachmentPreview={props.onAttachmentPreview}
            onCancelEdit={props.onCancelEdit}
            onClearUnread={props.onClearUnread}
            onCopyLink={props.onCopyLink}
            onCopyMessage={props.onCopyMessage}
            onDelete={props.onDelete}
            onDriveResourceLink={props.onDriveResourceLink}
            onEdit={props.onEdit}
            onJumpUnread={props.onJumpUnread}
            onLoadLatest={props.onLoadLatest}
            onLoadOlder={props.onLoadOlder}
            onMarkUnread={props.onMarkMessageUnread}
            onOpenThreadInbox={props.onOpenThreadInbox}
            onPin={props.onPin}
            onPollClose={props.onPollClose}
            onPollVote={props.onPollVote}
            onQuote={canCompose ? (text) => quoteRef.current?.(text) : undefined}
            onReaction={props.onReaction}
            onRemovePending={props.onRemovePending}
            onRequestAcknowledgement={props.onRequestAcknowledgement}
            onRetryPending={props.onRetryPending}
            onSave={props.onSave}
            onSaveEdit={props.onSaveEdit}
            onScroll={props.onScroll}
            onThread={props.onThread}
            reactionPickerMessageId={props.reactionPickerMessageId}
            reactionPickerSignal={props.reactionPickerSignal}
            renderMessageBody={renderChatSystemMessageBody}
            renderReferenceCard={renderChatSystemReferenceCard}
            scrollRef={props.messageScrollRef}
            unreadAnchor={props.unreadAnchor?.channelId === activeChannel.id ? props.unreadAnchor : null}
            usersById={props.usersById}
          />
          <ChatTypingLine typingByUser={props.typingByUser} />
          <ChatComposer
            attachmentMaxBytes={props.attachmentMaxBytes}
            channelId={activeChannel.id}
            currentUserId={props.currentUserId}
            draftClearSignal={props.draftClearSignal}
            disabled={!canCompose}
            quoteRef={quoteRef}
            textReferences={props.textReferences}
            mentionableUsers={props.activeMentionableUsers}
            onAttachmentPreview={props.onAttachmentPreview}
            onDraftStateChange={props.onDraftStateChange}
            onCreatePoll={props.onCreatePoll}
            onEditLatest={props.onEditLatest}
            onInteract={props.onComposerInteract}
            onReactToLatest={props.onReactToLatest}
            onReplyToLatest={props.onReplyToLatest}
            onSend={props.onSend}
            onTyping={props.onTyping}
          />
        </>
      ) : (
        <ChatPageEmptyChannelState />
      )}
    </section>
  );
}
