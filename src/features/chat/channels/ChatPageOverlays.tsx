import { MessageSquareText, RefreshCw } from "lucide-react";
import { Button } from "../../../components/ui";
import type { ChatBootstrap, ChatMessage, OrfProject } from "../../../types/orf";
import type { ChatAttachmentFilePreviewState } from "../preview/chatAttachmentPreview";
import { AttachmentPreview, ChannelModal, ConversationModal, DeleteMessageDialog } from "./ChatDialogs";
import { chatPresenceProtocolUpgradeMessage } from "./chatPresence";

export function ChatPageLoadingState() {
  return (
    <div className="orf-chat-loading" role="status" aria-label="正在准备聊天数据">
      <div className="orf-chat-loading-skeleton" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <span>正在准备聊天数据</span>
    </div>
  );
}

export function ChatPageErrorState({
  bootstrapError,
  onOpenUpdateCenter,
  onRetry,
}: {
  bootstrapError: string | null;
  onOpenUpdateCenter: () => void;
  onRetry: () => void;
}) {
  return (
    <div className="orf-chat-empty-page">
      <span>{bootstrapError ?? "聊天中心加载失败。"}</span>
      {bootstrapError === chatPresenceProtocolUpgradeMessage && (
        <Button type="button" variant="secondary" onClick={onOpenUpdateCenter}>
          <RefreshCw className="h-4 w-4" />
          打开版本与更新
        </Button>
      )}
      <Button type="button" variant="secondary" onClick={onRetry}>
        <RefreshCw className="h-4 w-4" />
        重新加载
      </Button>
    </div>
  );
}

export function ChatPageEmptyChannelState() {
  return (
    <div className="orf-chat-empty-channel">
      <span className="orf-chat-empty-channel-icon"><MessageSquareText aria-hidden="true" /></span>
      <strong>从左侧开始一段对话</strong>
      <span>选择频道、私信或系统会话，消息与文件会在这里连续展开。</span>
    </div>
  );
}

export function ChatPageOverlays({
  attachmentPreview,
  bootstrap,
  channelModalProjectId,
  currentUserId,
  deleteSubmitting,
  deletingMessage,
  modal,
  onCancelDelete,
  onCloseAttachmentPreview,
  onCloseChannelModal,
  onCloseConversationModal,
  onConfirmDelete,
  onCreateChannel,
  onOpenConversation,
  projects,
}: {
  attachmentPreview: ChatAttachmentFilePreviewState | null;
  bootstrap: ChatBootstrap;
  channelModalProjectId: string | null;
  currentUserId?: string;
  deleteSubmitting: boolean;
  deletingMessage: ChatMessage | null;
  modal: "channel" | "conversation" | null;
  onCancelDelete: () => void;
  onCloseAttachmentPreview: () => void;
  onCloseChannelModal: () => void;
  onCloseConversationModal: () => void;
  onConfirmDelete: () => void;
  onCreateChannel: (input: Parameters<typeof ChannelModal>[0]["onCreate"] extends (arg: infer T) => Promise<void> ? T : never) => Promise<void>;
  onOpenConversation: (userIds: string[]) => Promise<void>;
  projects: OrfProject[];
}) {
  return (
    <>
      {modal === "channel" && (
        <ChannelModal
          canCreatePrivate={bootstrap.permissions.canCreatePrivateChannel}
          canCreatePublic={bootstrap.permissions.canCreatePublicChannel}
          currentUserId={currentUserId}
          defaultProjectId={channelModalProjectId}
          onClose={onCloseChannelModal}
          onCreate={onCreateChannel}
          projects={projects}
          users={bootstrap.users}
        />
      )}
      {modal === "conversation" && (
        <ConversationModal
          currentUserId={currentUserId}
          onClose={onCloseConversationModal}
          onOpen={onOpenConversation}
          users={bootstrap.users}
        />
      )}
      {deletingMessage && (
        <DeleteMessageDialog
          message={deletingMessage}
          onCancel={onCancelDelete}
          onConfirm={onConfirmDelete}
          submitting={deleteSubmitting}
        />
      )}
      {attachmentPreview && (
        <AttachmentPreview
          onClose={onCloseAttachmentPreview}
          preview={attachmentPreview}
        />
      )}
    </>
  );
}
