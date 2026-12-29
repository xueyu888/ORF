import { clsx } from "clsx";
import { Bookmark, CirclePlus, CheckCheck, ChevronDown, ChevronUp, Copy, Edit3, EyeOff, FileText, FileVideo, ImageOff, Link as LinkIcon, type LucideIcon, MessagesSquare, MoreHorizontal, Pin, Quote, Reply, RotateCcw, Smile, Trash2, X } from "lucide-react";
import { type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject, useCallback, useEffect, useId, useRef, useState } from "react";
import { Popover } from "../../../components/primitives/Popover";
import { Sheet } from "../../../components/primitives/Sheet";
import { actionButtonClassName, Button, IconButton } from "../../../components/ui";
import type { ChatAttachment, ChatMessage, ChatUser } from "../../../types/orf";
import { feedbackWebContribution } from "../../../feedback/feedbackWebContribution";
import { feedbackNumberFromKey, formatPastedFeedbackLinks } from "@orf/feedback-module/contracts";
import type { ChatAttachmentPreviewHandler } from "../preview/chatAttachmentPreview";
import type { ChatDriveResourceLinkTarget } from "../references/chatDriveResourceLinks";
import { orfRichTextMarkdownToPortableMarkdown } from "../../rich-text/orfRichTextMarkdown";
import { formatDateTime, formatFileSize, formatTime } from "./chatFormat";
import { ChatMarkdown, commentImageAttachmentIdsFromChatSystemMetadata } from "../references/chatMarkdown";
import { navigateChatMenu } from "../channels/ChatActionMenu";
import { ChatPresenceAvatar } from "../channels/ChatPresenceAvatar";
import { ChatReactionEmoji } from "./ChatReactionEmoji";
import { ChatReactionPicker } from "./ChatReactionPicker";
import { chatMobileViewportQuery, useChatMobileViewport } from "../channels/useChatMobileViewport";
import { canonicalChatReactionName, isVisibleChatReactionEmoji, labelChatReactionEmoji, preferredReactionName, quickChatReactionOptions } from "./chatReactions";
import { ChatDraftEditor } from "../composer/ChatDraftEditor";
import { ChatWebLinkTitle } from "../references/ChatWebLinkTitle";
import { ChatPollCard } from "../polls/ChatPollCard";
import { refreshChatAttachmentMessage } from "./chatMessageRefresh";
import { chatMessageDisplayAuthor, chatMessageDisplayBody } from "./chatMessagePresentation";
import { chatMessageSendStatus, draftFromStoredBody, serializeDraft, type ChatDraft, type ChatFeedbackReference } from "./chatModels";
import type { ChatOpenThreadOptions } from "./useChatThreadState";

type ChatMessageItemProps = {
  canDeleteAnyMessage?: boolean;
  canPin?: boolean;
  compact?: boolean;
  currentUserId?: string;
  editing?: boolean;
  feedbackItems?: readonly ChatFeedbackReference[];
  firstUnread?: boolean;
  focused?: boolean;
  mentionableUsers: ChatUser[];
  message: ChatMessage;
  onAttachmentPreview: ChatAttachmentPreviewHandler;
  onCancelEdit: () => void;
  onCopyLink: (message: ChatMessage) => void;
  onCopyMessage: (message: ChatMessage) => void;
  onDelete: (message: ChatMessage) => void;
  onDriveResourceLink?: (target: ChatDriveResourceLinkTarget) => void;
  onEdit: (message: ChatMessage) => void;
  onMarkUnread?: (message: ChatMessage) => void;
  onPin?: (message: ChatMessage) => void;
  onPollClose?: (message: ChatMessage) => Promise<void>;
  onPollVote?: (message: ChatMessage, optionIds: string[]) => Promise<void>;
  onQuote?: (text: string) => void;
  onReaction: (message: ChatMessage, emojiName: string, options?: { mode?: "add" | "toggle" }) => void;
  onRemovePending?: (message: ChatMessage) => void;
  onRequestAcknowledgement?: (message: ChatMessage) => void;
  onRetryPending?: (message: ChatMessage) => void;
  onSave?: (message: ChatMessage) => void;
  onSaveEdit: (message: ChatMessage, body: string) => Promise<void>;
  onThread?: (rootMessageId: string, options?: ChatOpenThreadOptions) => void;
  reactionPickerSignal?: number;
  renderMessageBody?: (message: ChatMessage) => string | null | undefined;
  renderReferenceCard?: (message: ChatMessage) => ReactNode;
  usersById: Map<string, ChatUser>;
};

const chatMessageCollapsedTextMaxHeightPx = 560;

type ChatMessageMoreAction = {
  active?: boolean;
  danger?: boolean;
  icon: LucideIcon;
  id: string;
  label: string;
  onSelect: () => void;
};

function isInteractiveMessageTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest([
    "[aria-modal=true]",
    "[role=menu]",
    "button",
    "a",
    "input",
    "label",
    "select",
    "textarea",
    "video",
    "[role='button']",
    ".orf-chat-reference-card",
    ".orf-chat-video-attachment",
    ".orf-chat-message-actions",
    ".orf-chat-reaction-row",
  ].join(", ")));
}

function hasSelectedMessageText(container: HTMLElement) {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed) return false;
  const { anchorNode, focusNode } = selection;
  return Boolean(
    (anchorNode && container.contains(anchorNode)) ||
    (focusNode && container.contains(focusNode)),
  );
}

function imageDimension(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function attachmentImageStyle(attachment: ChatAttachment) {
  const width = imageDimension(attachment.width);
  const height = imageDimension(attachment.height);
  return width && height ? { aspectRatio: `${width} / ${height}` } : undefined;
}

function reactionSummaryLabel(
  reaction: ChatMessage["reactions"][number],
  reactionLabel: string,
  usersById: Map<string, ChatUser>,
) {
  const names = reaction.userIds
    .map((userId) => usersById.get(userId)?.name)
    .filter((name): name is string => Boolean(name));
  if (names.length === 0) return `${reactionLabel}，${reaction.count} 人`;
  const visibleNames = names.slice(0, 5).join("、");
  const hiddenCount = Math.max(0, reaction.count - names.length);
  const overflowCount = Math.max(0, names.length - 5) + hiddenCount;
  return overflowCount > 0
    ? `${reactionLabel}，${reaction.count} 人：${visibleNames} 等 ${overflowCount} 人`
    : `${reactionLabel}，${reaction.count} 人：${visibleNames}`;
}

function acknowledgementSummaryLabel(
  acknowledgement: NonNullable<ChatMessage["acknowledgement"]>,
  usersById: Map<string, ChatUser>,
) {
  const acknowledgedCount = acknowledgement.acknowledgedUserIds.length;
  const totalCount = acknowledgement.recipientUserIds.length;
  const pendingNames = acknowledgement.pendingUserIds
    .map((userId) => usersById.get(userId)?.name)
    .filter((name): name is string => Boolean(name));
  if (pendingNames.length === 0) return `回执 ${acknowledgedCount}/${totalCount}，全部已回应`;
  const visibleNames = pendingNames.slice(0, 5).join("、");
  const overflowCount = Math.max(0, pendingNames.length - 5);
  return overflowCount > 0
    ? `回执 ${acknowledgedCount}/${totalCount}，待回应：${visibleNames} 等 ${overflowCount} 人`
    : `回执 ${acknowledgedCount}/${totalCount}，待回应：${visibleNames}`;
}

function CollapsibleMessageText({
  body,
  commentImageAttachmentIds,
  feedbackItems,
  onDriveResourceLink,
  usersById,
}: {
  body: string;
  commentImageAttachmentIds?: readonly string[];
  feedbackItems?: readonly ChatFeedbackReference[];
  onDriveResourceLink?: (target: ChatDriveResourceLinkTarget) => void;
  usersById: Map<string, ChatUser>;
}) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    setExpanded(false);
  }, [body]);

  useEffect(() => {
    const element = contentRef.current;
    if (!element) return undefined;

    let frame: number | null = null;
    const checkOverflow = () => {
      frame = null;
      setOverflowing(element.scrollHeight > chatMessageCollapsedTextMaxHeightPx + 1);
    };
    const scheduleCheck = () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(checkOverflow);
    };

    scheduleCheck();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", scheduleCheck);
      return () => {
        if (frame !== null) window.cancelAnimationFrame(frame);
        window.removeEventListener("resize", scheduleCheck);
      };
    }

    const resizeObserver = new ResizeObserver(scheduleCheck);
    resizeObserver.observe(element);
    window.addEventListener("resize", scheduleCheck);
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      window.removeEventListener("resize", scheduleCheck);
    };
  }, [body]);

  return (
    <div className={clsx("orf-chat-message-bubble", overflowing && "orf-chat-message-text-overflow", expanded && "orf-chat-message-text-expanded")}>
      <div
        className="orf-chat-message-text"
        ref={contentRef}
        style={overflowing && !expanded ? { maxHeight: chatMessageCollapsedTextMaxHeightPx } : undefined}
      >
        <ChatMarkdown
          body={body}
          commentImageAttachmentIds={commentImageAttachmentIds}
          feedbackItems={feedbackItems}
          onDriveResourceLink={onDriveResourceLink}
          usersById={usersById}
        />
      </div>
      {overflowing && (
        <button
          type="button"
          aria-expanded={expanded}
          className="orf-chat-message-show-more"
          data-chat-layout-toggle={expanded ? "collapse" : "expand"}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setExpanded((value) => !value);
          }}
        >
          {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
          {expanded ? "收起" : "展开完整消息"}
        </button>
      )}
    </div>
  );
}

function AttachmentImage({
  attachment,
  message,
  onPreview,
}: {
  attachment: ChatAttachment;
  message: ChatMessage;
  onPreview: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const url = attachment.contentUrl;
  const src = attempt ? `${url}${url.includes("?") ? "&" : "?"}retry=${attempt}` : url;

  if (failed) {
    return (
      <div className="orf-chat-image-attachment orf-chat-image-attachment-error" role="group" aria-label={`图片暂不可用 ${attachment.fileName}`}>
        <div className="orf-chat-image-attachment-error-main">
          <ImageOff className="orf-chat-image-attachment-error-icon" size={16} aria-hidden />
          <div className="orf-chat-image-attachment-error-meta">
            <span className="orf-chat-image-attachment-error-title">图片暂不可用</span>
            <span className="orf-chat-image-attachment-error-name" title={attachment.fileName}>{attachment.fileName}</span>
          </div>
          <button
            type="button"
            className="orf-chat-image-attachment-retry"
            aria-label={`重试加载图片 ${attachment.fileName}`}
            onClick={() => {
              setAttempt((value) => value + 1);
              setFailed(false);
              void refreshChatAttachmentMessage(message, { force: true }).catch(() => undefined);
            }}
          >
            <RotateCcw size={13} aria-hidden />
            <span>重试</span>
          </button>
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="orf-chat-image-attachment"
      aria-label={attachment.fileName}
      onClick={onPreview}
    >
      <img
        src={src}
        alt={attachment.fileName}
        decoding="async"
        height={imageDimension(attachment.height)}
        loading="lazy"
        style={attachmentImageStyle(attachment)}
        width={imageDimension(attachment.width)}
        onError={() => {
          setFailed(true);
          // Reconcile the exact message once so soft-deleted or updated attachments self-heal automatically.
          void refreshChatAttachmentMessage(message).catch(() => undefined);
        }}
      />
      <span>{attachment.fileName}</span>
    </button>
  );
}

function AttachmentGrid({
  message,
  onAttachmentPreview,
}: Pick<ChatMessageItemProps, "message" | "onAttachmentPreview">) {
  const { attachments } = message;
  if (attachments.length === 0) return null;
  const singleImage = attachments.length === 1 && attachments[0]?.previewKind === "image";
  const singleVideo = attachments.length === 1 && attachments[0]?.previewKind === "video";
  return (
    <div className={clsx("orf-chat-attachments", singleImage && "orf-chat-attachments-single-image", singleVideo && "orf-chat-attachments-single-video")}>
      {attachments.map((attachment) => {
        const isImage = attachment.previewKind === "image";
        const isVideo = attachment.previewKind === "video";
        const extension = attachment.fileName.match(/\.([a-z0-9]{1,8})$/i)?.[1];
        return isImage ? (
          <AttachmentImage
            key={`${attachment.id}:${attachment.contentUrl}`}
            attachment={attachment}
            message={message}
            onPreview={() => onAttachmentPreview(attachment, attachments)}
          />
        ) : isVideo ? (
          <figure className="orf-chat-video-attachment" key={attachment.id}>
            <video
              aria-label={attachment.fileName}
              controls
              playsInline
              preload="metadata"
              src={attachment.contentUrl}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            />
            <button type="button" className="orf-chat-video-attachment-caption" onClick={() => onAttachmentPreview(attachment, attachments)}>
              <FileVideo className="h-5 w-5" />
              <span>{attachment.fileName}</span>
              <small>{formatFileSize(attachment.fileSize)}</small>
            </button>
          </figure>
        ) : (
          <button type="button" className="orf-chat-file-attachment" key={attachment.id} onClick={() => onAttachmentPreview(attachment, attachments)}>
            <FileText className="h-5 w-5" />
            <span title={attachment.fileName}>{attachment.fileName}</span>
            <small>
              {formatFileSize(attachment.fileSize)}
              {extension && ` · ${extension.toUpperCase()}`}
            </small>
          </button>
        );
      })}
    </div>
  );
}

function ChatMessageMoreMenu({
  actions,
  anchorRef,
  id,
  initialFocus,
  onClose,
  quickReactions,
}: {
  actions: ChatMessageMoreAction[];
  anchorRef: RefObject<HTMLButtonElement | null>;
  id: string;
  initialFocus: "first" | "last";
  onClose: () => void;
  quickReactions: ReactNode;
}) {
  const mobile = useChatMobileViewport();
  const menu = (
    <div className="orf-chat-message-more-list" role="menu" aria-label="消息操作" id={id} onKeyDown={navigateChatMenu}>
      {actions.map((action, index) => {
        const Icon = action.icon;
        return (
          <button
            type="button"
            className={clsx(action.active && "orf-chat-message-more-active", action.danger && "orf-chat-message-more-danger")}
            data-autofocus={!mobile && index === (initialFocus === "last" ? actions.length - 1 : 0)}
            key={action.id}
            role="menuitem"
            onClick={() => {
              onClose();
              action.onSelect();
            }}
          >
            <Icon className="h-4 w-4" />
            {action.label}
          </button>
        );
      })}
    </div>
  );
  return mobile ? (
    <Sheet open side="bottom" title="消息操作" initialFocus="panel" onClose={onClose}>
      <div className="orf-chat-sheet-reactions">{quickReactions}</div>
      {menu}
    </Sheet>
  ) : (
    <Popover open anchorRef={anchorRef} align="end" className="orf-chat-message-more-menu" role="presentation" onClose={onClose}>
      {menu}
    </Popover>
  );
}

export function ChatMessageItem({
  onAttachmentPreview,
  canDeleteAnyMessage = false,
  canPin,
  compact,
  currentUserId,
  editing,
  feedbackItems,
  firstUnread,
  focused,
  mentionableUsers,
  message,
  onCancelEdit,
  onCopyLink,
  onCopyMessage,
  onDelete,
  onDriveResourceLink,
  onEdit,
  onMarkUnread,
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
  reactionPickerSignal,
  renderMessageBody,
  renderReferenceCard,
  usersById,
}: ChatMessageItemProps) {
  const [overlay, setOverlay] = useState<"first" | "last" | "emoji" | null>(null);
  const moreOpen = overlay === "first" || overlay === "last";
  const emojiOpen = overlay === "emoji";
  const [editDraft, setEditDraft] = useState<ChatDraft>(() => draftFromStoredBody(message.body, usersById));
  const [editSaving, setEditSaving] = useState(false);
  const moreMenuId = useId();
  const emojiAnchorRef = useRef<HTMLButtonElement | null>(null);
  const moreMenuRef = useRef<HTMLButtonElement | null>(null);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const cancelHold = useCallback(() => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  }, []);
  useEffect(() => cancelHold, [cancelHold, message.id, editing, message.deletedAt]);
  const sendStatus = chatMessageSendStatus(message);
  const isSystemMessage = message.source === "system";
  const canMutate = !isSystemMessage && !sendStatus && message.authorUserId === currentUserId && !message.deletedAt;
  const canUseServerActions = !sendStatus && !message.deletedAt;
  const convertToIssue = () => feedbackWebContribution.openIssueComposer({ chatMessageId: message.id });
  const canDeleteMessage = !isSystemMessage && (canMutate || (canDeleteAnyMessage && canUseServerActions));
  const visibleReactions = message.reactions.filter((reaction) => isVisibleChatReactionEmoji(reaction.emojiName));
  const acknowledgement = message.acknowledgement ?? null;
  const transformPastedFeedbackText = useCallback(
    (text: string) => formatPastedFeedbackLinks(text, feedbackItems ?? []),
    [feedbackItems],
  );
  const reactedByCurrentUser = new Set(
    visibleReactions
      .filter((reaction) => reaction.reactedByCurrentUser)
      .map((reaction) => canonicalChatReactionName(reaction.emojiName)),
  );

  const usersByIdRef = useRef(usersById);
  usersByIdRef.current = usersById;

  useEffect(() => {
    if (!editing) return;
    setEditDraft(draftFromStoredBody(message.body, usersByIdRef.current));
    setEditSaving(false);
  }, [editing, message.body, message.id]);

  useEffect(() => {
    if (!reactionPickerSignal || !canUseServerActions || editing) return;
    setOverlay("emoji");
  }, [canUseServerActions, editing, reactionPickerSignal]);

  useEffect(() => {
    if (editing || !canUseServerActions) {
      setOverlay(null);
    }
  }, [canUseServerActions, editing]);

  const selectReaction = (emojiName: string) => {
    const reactionName = preferredReactionName(visibleReactions.map((reaction) => reaction.emojiName), emojiName);
    setOverlay(null);
    onReaction(message, reactionName);
  };
  const saveEdit = async (draft: ChatDraft) => {
    const body = serializeDraft(draft);
    if (!body.trim()) return false;
    setEditSaving(true);
    try {
      await onSaveEdit(message, body);
      return true;
    } catch {
      return false;
    } finally {
      setEditSaving(false);
    }
  };
  const handleOpenThreadClick = (event: MouseEvent<HTMLElement>) => {
    if (!onThread || moreOpen) return;
    if (editing || message.deletedAt || sendStatus) return;
    if (isInteractiveMessageTarget(event.target) || hasSelectedMessageText(event.currentTarget)) return;
    onThread(message.rootMessageId ?? message.id);
  };
  const handleReplyToThreadDoubleClick = (event: MouseEvent<HTMLElement>) => {
    if (!onThread) return;
    if (editing || message.deletedAt || sendStatus) return;
    if (isInteractiveMessageTarget(event.target)) return;
    event.preventDefault();
    onThread(message.rootMessageId ?? message.id, { focusComposer: true });
  };
  const handleOpenThreadKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    if (!onThread) return;
    if (editing || message.deletedAt || sendStatus || isInteractiveMessageTarget(event.target)) return;
    event.preventDefault();
    onThread(message.rootMessageId ?? message.id);
  };
  const referenceCard = !message.deletedAt && !editing ? renderReferenceCard?.(message) : null;
  const visibleMessageBody = !message.deletedAt && !editing
    ? chatMessageDisplayBody(message, renderMessageBody)
    : message.body;
  const displayAuthor = chatMessageDisplayAuthor(message, usersById);
  const isOwnMessage = Boolean(
    currentUserId &&
    !isSystemMessage &&
    !displayAuthor.isAttributedSystemEvent &&
    message.authorUserId === currentUserId,
  );

  const quickReactions = quickChatReactionOptions.map((option) => (
    <button
      type="button"
      className={clsx("orf-chat-quick-reaction", reactedByCurrentUser.has(option.emojiName) && "orf-chat-message-action-active")}
      key={option.emojiName}
      title={option.label}
      aria-label={option.label}
      onClick={() => selectReaction(option.emojiName)}
    >
      <ChatReactionEmoji decorative emojiName={option.emojiName} size="quick" />
    </button>
  ));

  const messageActions = (): ChatMessageMoreAction[] => {
    const actions: ChatMessageMoreAction[] = [];
    if (onThread && !message.rootMessageId) {
      actions.push(
        { id: "reply", icon: Reply, label: "回复", onSelect: () => onThread(message.id, { focusComposer: true }) },
        { id: "thread", icon: MessagesSquare, label: "查看话题", onSelect: () => onThread(message.id) },
      );
    }
    if (!isSystemMessage) {
      actions.push({ id: "issue", icon: CirclePlus, label: "转为问题", onSelect: convertToIssue });
    }
    if (onQuote && visibleMessageBody?.trim()) {
      actions.push({
        id: "quote", icon: Quote, label: "引用消息",
        onSelect: () => onQuote(`${displayAuthor.name}：${orfRichTextMarkdownToPortableMarkdown(visibleMessageBody)}`),
      });
    }
    actions.push(
      { id: "reaction", icon: Smile, label: "添加反应", onSelect: () => setOverlay("emoji") },
      { id: "copyMessage", icon: Copy, label: "复制消息", onSelect: () => onCopyMessage(message) },
      { id: "copyLink", icon: LinkIcon, label: "复制消息链接", onSelect: () => onCopyLink(message) },
    );
    if (onSave) {
      actions.push({
        id: "save", icon: Bookmark, label: message.savedByCurrentUser ? "取消保存" : "保存消息",
        active: message.savedByCurrentUser, onSelect: () => onSave(message),
      });
    }
    if (canPin && onPin) {
      actions.push({
        id: "pin", icon: Pin, label: message.pinnedAt ? "取消固定" : "固定消息",
        active: Boolean(message.pinnedAt), onSelect: () => onPin(message),
      });
    }
    if (canMutate && !message.rootMessageId && !message.poll && !acknowledgement && onRequestAcknowledgement) {
      actions.push({ id: "requestAcknowledgement", icon: CheckCheck, label: "要求回执", onSelect: () => onRequestAcknowledgement(message) });
    }
    if (onMarkUnread) {
      actions.push({ id: "markUnread", icon: EyeOff, label: "从这里标记未读", onSelect: () => onMarkUnread(message) });
    }
    if (canMutate) {
      actions.push({ id: "edit", icon: Edit3, label: "编辑消息", onSelect: () => onEdit(message) });
    }
    if (canDeleteMessage) {
      actions.push({ id: "delete", icon: Trash2, label: "删除消息", danger: true, onSelect: () => onDelete(message) });
    }
    return actions;
  };

  return (
    <article
      className={clsx(
        "orf-chat-message",
        isOwnMessage ? "orf-chat-message-own" : "orf-chat-message-other",
        compact && "orf-chat-message-compact",
        onThread && "orf-chat-message-threadable",
        message.pinnedAt && "orf-chat-message-pinned",
        focused && "orf-chat-message-focused",
        overlay && "orf-chat-message-actions-open",
        (sendStatus === "failed" || sendStatus === "unconfirmed") && "orf-chat-message-failed",
      )}
      data-chat-message-id={message.id}
      data-chat-message-side={isOwnMessage ? "own" : "other"}
      data-chat-unread-message={firstUnread ? "true" : undefined}
      id={`chat-message-${message.id}`}
      onPointerDown={(event) => {
        cancelHold();
        if (event.pointerType !== "touch" || !event.isPrimary || !canUseServerActions || editing || overlay
          || isInteractiveMessageTarget(event.target) || !window.matchMedia(chatMobileViewportQuery).matches) return;
        const timer = window.setTimeout(() => setOverlay("first"), 460);
        hold.current = { timer, x: event.clientX, y: event.clientY };
      }}
      onPointerMove={(event) => {
        const start = hold.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancelHold();
      }}
      onPointerCancel={cancelHold}
      onPointerUp={cancelHold}
      onContextMenu={(event) => {
        if (hold.current && !isInteractiveMessageTarget(event.target)) event.preventDefault();
      }}
      onClick={onThread ? handleOpenThreadClick : undefined}
      onDoubleClick={onThread ? handleReplyToThreadDoubleClick : undefined}
      onKeyDown={onThread ? handleOpenThreadKeyDown : undefined}
      tabIndex={onThread && !editing && !message.deletedAt && !sendStatus ? 0 : undefined}
    >
      {compact ? (
        <div className="orf-chat-message-compact-time" title={formatDateTime(message.createdAt)}>{formatTime(message.createdAt)}</div>
      ) : (
        <ChatPresenceAvatar
          avatarUrl={displayAuthor.avatarUrl}
          className="orf-chat-message-avatar"
          currentUserId={currentUserId}
          name={displayAuthor.name}
          user={displayAuthor.user}
        />
      )}
      <div className="orf-chat-message-body">
        {(!compact || message.pinnedAt || message.editedAt) && (
          <div className="orf-chat-message-meta">
            {!compact && (
              <>
                <strong>{displayAuthor.name}</strong>
                {displayAuthor.isAttributedSystemEvent && (
                  <span className="orf-chat-message-system-event">系统事件</span>
                )}
                <span className="orf-chat-message-time" title={formatDateTime(message.createdAt)}>{formatTime(message.createdAt)}</span>
              </>
            )}
            {message.pinnedAt && (
              <span className="orf-chat-message-pin-label">
                <Pin className="h-3 w-3" />
                已固定
              </span>
            )}
            {message.editedAt && !message.deletedAt && <em>已编辑</em>}
          </div>
        )}
        {message.deletedAt ? (
          <div className="orf-chat-message-bubble orf-chat-message-deleted">消息已删除</div>
        ) : editing && canMutate ? (
          <div className="orf-chat-inline-edit">
            <ChatDraftEditor
              autoFocus
              className="orf-chat-inline-edit-box"
              draft={editDraft}
              feedbackItems={feedbackItems}
              mentionableUsers={mentionableUsers}
              onCancel={onCancelEdit}
              onChange={setEditDraft}
              onSubmit={saveEdit}
              placeholder="编辑消息..."
              resetKey={message.id}
              submitDisabled={editSaving || !editDraft.text.trim()}
              transformPastedText={transformPastedFeedbackText}
            />
            <div className="orf-chat-inline-edit-actions">
              <Button size="sm" type="button" variant="secondary" onClick={onCancelEdit}>取消</Button>
              <Button size="sm" disabled={editSaving || !editDraft.text.trim()} type="button" onClick={() => void saveEdit(editDraft)}>
                {editSaving ? "保存中" : "保存"}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {!message.poll && visibleMessageBody?.trim() && !(referenceCard && !isSystemMessage && feedbackNumberFromKey(message.body)) && (
              <CollapsibleMessageText
                body={visibleMessageBody}
                commentImageAttachmentIds={commentImageAttachmentIdsFromChatSystemMetadata(message.system)}
                feedbackItems={feedbackItems}
                onDriveResourceLink={onDriveResourceLink}
                usersById={usersById}
              />
            )}
            {!message.poll && <ChatWebLinkTitle message={message} />}
            {!message.poll && referenceCard}
            {message.poll && onPollVote && onPollClose && (
              <ChatPollCard currentUserId={currentUserId} message={message} onClose={onPollClose} onVote={onPollVote} />
            )}
            <AttachmentGrid message={message} onAttachmentPreview={onAttachmentPreview} />
            {(sendStatus === "failed" || sendStatus === "unconfirmed") && (
              <div className="orf-chat-delivery-status" role="alert">
                <span>{sendStatus === "unconfirmed" ? "发送结果未确认" : "发送失败"}</span>
                {onRetryPending && (
                  <Button size="sm" type="button" variant="secondary" onClick={() => onRetryPending(message)}>
                    <RotateCcw className="h-3.5 w-3.5" />
                    重试
                  </Button>
                )}
                {onRemovePending && (
                  <IconButton icon={X} label="移除本地待发送消息" size="sm" type="button" variant="danger" onClick={() => onRemovePending(message)} />
                )}
              </div>
            )}
            <div className="orf-chat-reaction-row">
              {acknowledgement && (
                <span
                  className={clsx("orf-chat-ack-summary", acknowledgement.currentUserPending && "orf-chat-ack-summary-pending")}
                  title={acknowledgementSummaryLabel(acknowledgement, usersById)}
                  aria-label={acknowledgementSummaryLabel(acknowledgement, usersById)}
                >
                  <CheckCheck className="h-3.5 w-3.5" />
                  回执 {acknowledgement.acknowledgedUserIds.length}/{acknowledgement.recipientUserIds.length}
                </span>
              )}
              {acknowledgement?.currentUserPending && (
                <>
                  <button type="button" className="orf-chat-ack-action" onClick={() => onReaction(message, "thumbsup", { mode: "add" })}>
                    <ChatReactionEmoji decorative emojiName="thumbsup" size="reaction" />
                    已收到
                  </button>
                  <button type="button" className="orf-chat-ack-action" onClick={() => onReaction(message, "one", { mode: "add" })}>
                    <ChatReactionEmoji decorative emojiName="one" size="reaction" />
                    扣1
                  </button>
                </>
              )}
              {visibleReactions.map((reaction) => {
                const reactionLabel = labelChatReactionEmoji(reaction.emojiName);
                const summaryLabel = reactionSummaryLabel(reaction, reactionLabel, usersById);
                return (
                  <button
                    type="button"
                    className={clsx("orf-chat-reaction", reaction.reactedByCurrentUser && "orf-chat-reaction-active")}
                    key={reaction.emojiName}
                    title={summaryLabel}
                    aria-label={summaryLabel}
                    onClick={() => onReaction(message, reaction.emojiName)}
                  >
                    <span className="orf-chat-reaction-pill" aria-hidden="true">
                      <ChatReactionEmoji decorative emojiName={reaction.emojiName} size="reaction" />
                      {reaction.count}
                    </span>
                  </button>
                );
              })}
              {onThread && !message.rootMessageId && message.replyCount > 0 && (
                <button type="button" className="orf-chat-thread-summary" onClick={() => onThread(message.id)}>
                  <span className="orf-chat-thread-pill">
                    <Reply className="h-3.5 w-3.5" />
                    {message.replyCount} 条回复
                    {message.lastReplyAt && <span title={formatDateTime(message.lastReplyAt)}>最后回复 {formatTime(message.lastReplyAt)}</span>}
                  </span>
                </button>
              )}
            </div>
          </>
        )}
      </div>
      {canUseServerActions && !editing && (
        <div className="orf-chat-action-rail">
          <div className="orf-chat-message-actions">
            {quickReactions}
            <div className="orf-chat-message-action-anchor">
              <button
                type="button"
                className={actionButtonClassName({ iconOnly: true, variant: "ghost" })}
                aria-label="添加反应"
                title="添加反应"
                aria-haspopup="dialog"
                aria-expanded={emojiOpen}
                ref={emojiAnchorRef}
                onClick={() => setOverlay(emojiOpen ? null : "emoji")}
              >
                <Smile className="h-4 w-4" />
              </button>
              {emojiOpen && <ChatReactionPicker anchorRef={emojiAnchorRef} onClose={() => setOverlay(null)} onSelect={selectReaction} />}
            </div>
            {onThread && !message.rootMessageId && (
              <IconButton icon={Reply} label={message.replyCount > 0 ? "打开回复" : "回复"} onClick={() => onThread(message.id, { focusComposer: true })} />
            )}
            {!isSystemMessage && <IconButton icon={CirclePlus} label="转为问题" onClick={convertToIssue} />}
            <div className="orf-chat-message-more-anchor">
              <button
                type="button"
                ref={moreMenuRef}
                aria-controls={moreOpen ? moreMenuId : undefined}
                aria-expanded={moreOpen}
                aria-haspopup="menu"
                className={actionButtonClassName({ className: "orf-chat-message-more-trigger", iconOnly: true, variant: "ghost" })}
                aria-label="更多操作"
                title="更多操作"
                onClick={() => setOverlay(moreOpen ? null : "first")}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  if (event.pointerType === "touch") event.preventDefault();
                }}
                onKeyDown={(event) => {
                  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
                  event.preventDefault();
                  setOverlay(event.key === "ArrowDown" ? "first" : "last");
                }}
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
              {moreOpen && (
                <ChatMessageMoreMenu
                  actions={messageActions()}
                  anchorRef={moreMenuRef}
                  id={moreMenuId}
                  initialFocus={overlay}
                  onClose={() => setOverlay(null)}
                  quickReactions={quickReactions}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </article>
  );
}
