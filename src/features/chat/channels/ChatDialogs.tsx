import { Download, FileText, FileVideo, Loader2, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, IconButton } from "../../../components/ui";
import { attachmentNativeVideoContentType } from "../../../domain/attachmentPreviewKind";
import type { ChatMessage, ChatUser, OrfProject } from "../../../types/orf";
import { OrfRichTextMarkdownViewer } from "../../rich-text/OrfRichTextMarkdownViewer";
import type { ChatAttachmentFilePreviewState } from "../preview/chatAttachmentPreview";
import { formatFileSize } from "../feed/chatFormat";
import { ChatUserPicker } from "./ChatUserPicker";

export function ChannelModal({
  canCreatePrivate,
  canCreatePublic,
  currentUserId,
  defaultProjectId,
  onClose,
  onCreate,
  projects,
  users,
}: {
  canCreatePrivate: boolean;
  canCreatePublic: boolean;
  currentUserId?: string;
  defaultProjectId?: string | null;
  onClose: () => void;
  onCreate: (input: { displayName: string; header?: string; memberUserIds?: string[]; name?: string; projectId?: string | null; purpose?: string; type: "public" | "private" }) => Promise<void>;
  projects: OrfProject[];
  users: ChatUser[];
}) {
  const [type, setType] = useState<"public" | "private">(() => canCreatePrivate ? "private" : "public");
  const [displayName, setDisplayName] = useState("");
  const [projectId, setProjectId] = useState(() => (defaultProjectId && projects.some((project) => project.id === defaultProjectId) ? defaultProjectId : ""));
  const [purpose, setPurpose] = useState("");
  const [header, setHeader] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const selectableUsers = users.filter((user) => user.id !== currentUserId);
  const canCreateSelectedType = type === "private" ? canCreatePrivate : canCreatePublic;
  useEffect(() => {
    if (type === "private" && !canCreatePrivate && canCreatePublic) setType("public");
    if (type === "public" && !canCreatePublic && canCreatePrivate) setType("private");
  }, [canCreatePrivate, canCreatePublic, type]);
  useEffect(() => {
    setProjectId(defaultProjectId && projects.some((project) => project.id === defaultProjectId) ? defaultProjectId : "");
  }, [defaultProjectId, projects]);
  const toggleSelected = (userId: string) => {
    setSelected((items) => items.includes(userId) ? items.filter((id) => id !== userId) : [...items, userId]);
  };
  const submit = async () => {
    if (!canCreateSelectedType) return;
    setSaving(true);
    try {
      await onCreate({ type, displayName, projectId: projectId || null, purpose, header, memberUserIds: selected });
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="orf-chat-modal-backdrop" onMouseDown={onClose}>
      <div className="orf-chat-modal orf-chat-channel-modal" onMouseDown={(event) => event.stopPropagation()}>
        <header><h2>新建频道</h2><IconButton icon={X} label="关闭" onClick={onClose} /></header>
        <div className="orf-chat-modal-body">
          <div className="orf-chat-segmented">
            <button className={type === "private" ? "active" : ""} disabled={!canCreatePrivate} type="button" onClick={() => setType("private")}>私有</button>
            <button className={type === "public" ? "active" : ""} disabled={!canCreatePublic} type="button" onClick={() => setType("public")}>公开</button>
          </div>
          <label>频道名<input value={displayName} onChange={(event) => setDisplayName(event.target.value)} /></label>
          <label>
            绑定项目
            <select value={projectId} onChange={(event) => setProjectId(event.target.value)}>
              <option value="">不绑定项目</option>
              {projects.map((project) => <option key={project.id} value={project.id}>{project.name}</option>)}
            </select>
          </label>
          <label>说明<input value={purpose} onChange={(event) => setPurpose(event.target.value)} /></label>
          <label>标题<input value={header} onChange={(event) => setHeader(event.target.value)} /></label>
          {type === "private" && (
            <ChatUserPicker
              currentUserId={currentUserId}
              emptyLabel="没有可添加成员"
              onToggleUser={toggleSelected}
              placeholder="查找成员"
              selectedUserIds={selected}
              users={selectableUsers}
            />
          )}
        </div>
        <footer>
          <Button onClick={onClose} variant="secondary">取消</Button>
          <Button disabled={!canCreateSelectedType || !displayName.trim() || saving} onClick={() => void submit()}>{saving ? "创建中" : "创建"}</Button>
        </footer>
      </div>
    </div>
  );
}

export function ConversationModal({
  currentUserId,
  onClose,
  onOpen,
  users,
}: {
  currentUserId?: string;
  onClose: () => void;
  onOpen: (userIds: string[]) => Promise<void>;
  users: ChatUser[];
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const candidates = users.filter((user) => user.id !== currentUserId);
  const toggleSelected = (userId: string) => {
    setSelected((items) => items.includes(userId) ? [] : [userId]);
  };
  const submit = async () => {
    if (selected.length !== 1) return;
    setSaving(true);
    try {
      await onOpen(selected);
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="orf-chat-modal-backdrop" onMouseDown={onClose}>
      <div className="orf-chat-modal orf-chat-conversation-modal" onMouseDown={(event) => event.stopPropagation()}>
        <header><h2>新建私聊</h2><IconButton icon={X} label="关闭" onClick={onClose} /></header>
        <div className="orf-chat-modal-body">
          <ChatUserPicker
            currentUserId={currentUserId}
            emptyLabel="没有可私聊成员"
            onToggleUser={toggleSelected}
            placeholder="查找成员"
            selectedUserIds={selected}
            users={candidates}
          />
        </div>
        <footer>
          <Button onClick={onClose} variant="secondary">取消</Button>
          <Button disabled={selected.length !== 1 || saving} onClick={() => void submit()}>{saving ? "打开中" : "打开"}</Button>
        </footer>
      </div>
    </div>
  );
}

export function DeleteMessageDialog({
  message,
  onCancel,
  onConfirm,
  submitting,
}: {
  message: ChatMessage;
  onCancel: () => void;
  onConfirm: () => void;
  submitting: boolean;
}) {
  const isReply = Boolean(message.rootMessageId);
  return (
    <div className="orf-chat-modal-backdrop" role="presentation" onMouseDown={onCancel}>
      <div
        aria-labelledby="orf-chat-delete-title"
        aria-modal="true"
        className="orf-chat-modal orf-chat-delete-modal"
        role="dialog"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <h2 id="orf-chat-delete-title">{isReply ? "删除回复" : "删除消息"}</h2>
          <IconButton icon={X} label="关闭" onClick={onCancel} />
        </header>
        <div className="orf-chat-delete-body">
          <div className="orf-chat-delete-icon"><Trash2 className="h-5 w-5" /></div>
          <div>
            <p>{isReply ? "确认删除这条回复？" : "确认删除这条消息？"}</p>
            {!isReply && message.replyCount > 0 && <small>这条消息下已有 {message.replyCount} 条回复，删除后主消息正文将不再展示。</small>}
          </div>
        </div>
        <footer>
          <Button disabled={submitting} onClick={onCancel} variant="secondary">取消</Button>
          <Button disabled={submitting} onClick={onConfirm} variant="danger">{submitting ? "删除中" : "确认删除"}</Button>
        </footer>
      </div>
    </div>
  );
}

export function AttachmentPreview({
  onClose,
  preview,
}: {
  onClose: () => void;
  preview: ChatAttachmentFilePreviewState;
}) {
  const { attachment } = preview;
  const textPreview = useChatAttachmentTextPreview(attachment);
  const videoContentType = attachmentNativeVideoContentType(attachment);

  return (
    <div className="orf-chat-attachment-preview" onMouseDown={onClose}>
      <div className="orf-chat-attachment-preview-panel" onMouseDown={(event) => event.stopPropagation()}>
        <header>
          <span>{attachment.fileName}</span>
          <a href={attachment.contentUrl} download={attachment.fileName} title="下载附件">
            <Download className="h-4 w-4" />
          </a>
          <button type="button" onClick={onClose} title="关闭预览"><X className="h-5 w-5" /></button>
        </header>
        {attachment.previewKind === "video" ? (
          <div className="orf-chat-attachment-preview-body orf-chat-attachment-video-preview">
            <video aria-label={attachment.fileName} controls playsInline preload="metadata">
              <source src={attachment.contentUrl} type={videoContentType ?? undefined} />
              <a href={attachment.contentUrl} download={attachment.fileName}>下载附件</a>
            </video>
          </div>
        ) : attachment.previewKind === "pdf" ? (
          <iframe src={attachment.contentUrl} title={attachment.fileName} />
        ) : attachment.previewKind === "markdown" ? (
          <div className="orf-chat-attachment-preview-body orf-chat-attachment-markdown-preview">
            {textPreview.status === "loading" ? (
              <div className="orf-chat-attachment-preview-empty"><Loader2 className="h-5 w-5 animate-spin" /> 加载预览</div>
            ) : textPreview.status === "ready" ? (
              <OrfRichTextMarkdownViewer body={textPreview.text} />
            ) : (
              <AttachmentDownloadFallback attachment={attachment} message={textPreview.message} />
            )}
          </div>
        ) : attachment.previewKind === "text" ? (
          <div className="orf-chat-attachment-preview-body orf-chat-attachment-text-preview">
            {textPreview.status === "loading" ? (
              <div className="orf-chat-attachment-preview-empty"><Loader2 className="h-5 w-5 animate-spin" /> 加载预览</div>
            ) : textPreview.status === "ready" ? (
              <pre>{textPreview.text}</pre>
            ) : (
              <AttachmentDownloadFallback attachment={attachment} message={textPreview.message} />
            )}
          </div>
        ) : (
          <AttachmentDownloadFallback attachment={attachment} />
        )}
      </div>
    </div>
  );
}

function useChatAttachmentTextPreview(attachment: ChatAttachmentFilePreviewState["attachment"]) {
  type TextPreviewState =
    | { status: "idle"; message?: undefined; text?: undefined }
    | { status: "loading"; message?: undefined; text?: undefined }
    | { status: "ready"; message?: undefined; text: string }
    | { status: "error"; message: string; text?: undefined };
  const [state, setState] = useState<TextPreviewState>({ status: "idle" });

  useEffect(() => {
    if (attachment.previewKind !== "markdown" && attachment.previewKind !== "text") {
      setState({ status: "idle" });
      return undefined;
    }
    const controller = new AbortController();
    setState({ status: "loading" });
    fetch(attachment.contentUrl, { cache: "no-store", credentials: "include", signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(`Chat attachment preview failed with ${response.status}`);
        setState({ status: "ready", text: await response.text() });
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setState({ status: "error", message: "预览加载失败，请下载附件查看" });
      });
    return () => controller.abort();
  }, [attachment.contentUrl, attachment.previewKind]);

  return state;
}

function AttachmentDownloadFallback({
  attachment,
  message,
}: {
  attachment: ChatAttachmentFilePreviewState["attachment"];
  message?: string;
}) {
  return (
    <div className="orf-chat-attachment-preview-empty">
      {attachment.previewKind === "video" ? <FileVideo className="h-8 w-8" /> : <FileText className="h-8 w-8" />}
      <strong>{attachment.fileName}</strong>
      <small>{message ?? `${attachment.mimeType || "未知文件类型"} · ${formatFileSize(attachment.fileSize)}`}</small>
      <a href={attachment.contentUrl} download={attachment.fileName}>下载附件</a>
    </div>
  );
}
