import { clsx } from "clsx";
import { FileText, FileVideo, RotateCcw, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ImagePreviewDialog, type ImagePreview, type ImagePreviewNavigation } from "../../../components/ImagePreviewDialog";
import { attachmentPreviewKind } from "../../../domain/attachmentPreviewKind";
import { formatFileSize } from "../feed/chatFormat";
import { useChatFloatingImagePreview } from "../preview/ChatFloatingImagePreview";
import type { ChatAttachmentPreviewHandler } from "../preview/chatAttachmentPreview";
import type { ChatAttachmentDraftItem } from "./chatComposerModel";

type ChatPendingAttachmentsProps = {
  items: readonly ChatAttachmentDraftItem[];
  onAttachmentPreview: ChatAttachmentPreviewHandler;
  onRemove: (clientId: string) => void;
  onRetry: (item: ChatAttachmentDraftItem) => void;
};

type DraftImagePreviewSession = {
  clientId: string;
  source:
    | { kind: "remote"; preview: ImagePreview }
    | { kind: "local"; file: File; preview: Omit<ImagePreview, "src"> };
};

function previewKind(item: ChatAttachmentDraftItem) {
  return item.status === "uploaded" ? item.attachment.previewKind : attachmentPreviewKind(item);
}

// Freeze all display fields for this visit. Upload completion must not reset zoom.
function openDraftImage(item: ChatAttachmentDraftItem): DraftImagePreviewSession {
  const label = item.fileName;
  const preview = { alt: label, label, mimeType: item.mimeType };
  if (item.status === "uploaded") {
    const { contentUrl, width, height } = item.attachment;
    return {
      clientId: item.clientId,
      source: { kind: "remote", preview: { ...preview, src: contentUrl, downloadUrl: contentUrl, width, height } },
    };
  }
  return { clientId: item.clientId, source: { kind: "local", file: item.file, preview } };
}

function DraftImagePreview({ source, navigation, onClose }: {
  source: DraftImagePreviewSession["source"];
  navigation?: ImagePreviewNavigation;
  onClose: () => void;
}) {
  const [preview, setPreview] = useState<ImagePreview | null>(null);
  useLayoutEffect(() => {
    if (source.kind === "remote") {
      setPreview(source.preview);
      return;
    }
    const src = URL.createObjectURL(source.file);
    setPreview({ ...source.preview, src });
    return () => URL.revokeObjectURL(src);
  }, [source]);

  return preview && <ImagePreviewDialog preview={preview} navigation={navigation} onClose={onClose} />;
}

export function ChatPendingAttachments({ items, ...actions }: ChatPendingAttachmentsProps) {
  const { closeImagePreview } = useChatFloatingImagePreview();
  const [session, setSession] = useState<DraftImagePreviewSession | null>(null);
  const images = items.filter((item) => previewKind(item) === "image");
  const index = images.findIndex((item) => item.clientId === session?.clientId);

  useLayoutEffect(() => {
    if (session && index < 0) setSession(null);
  }, [session, index]);

  function showImage(item: ChatAttachmentDraftItem) {
    closeImagePreview();
    setSession(openDraftImage(item));
  }

  return (
    <>
      <div className="orf-chat-pending-attachments">
        {items.map((item) => (
          <PendingAttachment key={item.clientId} item={item} {...actions} onImage={showImage} />
        ))}
      </div>
      {session && index >= 0 && (
        <DraftImagePreview
          source={session.source}
          navigation={images.length > 1 ? {
            canGoNext: index < images.length - 1,
            canGoPrevious: index > 0,
            counterLabel: `${index + 1} / ${images.length}`,
            onGoNext: () => showImage(images[index + 1]),
            onGoPrevious: () => showImage(images[index - 1]),
          } : undefined}
          onClose={() => setSession(null)}
        />
      )}
    </>
  );
}

function PendingThumbnail({ source }: { source: File | string }) {
  const [initialSource] = useState(source);
  const imageRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const image = imageRef.current;
    if (!image || typeof initialSource === "string") return;
    const url = URL.createObjectURL(initialSource);
    image.src = url;
    return () => URL.revokeObjectURL(url);
  }, [initialSource]);
  return (
    <img
      ref={imageRef}
      className="orf-chat-pending-thumbnail"
      src={typeof initialSource === "string" ? initialSource : undefined}
      alt=""
      width={56}
      height={56}
    />
  );
}

function uploadSpeedLabel(speed: number | null) {
  if (speed === null) return "速度计算中";
  return speed < 1024 ? `${Math.max(1, Math.round(speed))} B/s` : `${formatFileSize(speed)}/s`;
}

function attachmentLabels(item: ChatAttachmentDraftItem) {
  const size = formatFileSize(item.fileSize);
  if (item.status === "failed") return { status: "失败", meta: `${size} · ${item.error}` };
  if (item.status === "uploaded") return { status: "已上传", meta: size };
  const { loadedBytes, bytesPerSecond, percent } = item.progress;
  const loaded = item.fileSize > 0 ? Math.min(item.fileSize, loadedBytes) : loadedBytes;
  return {
    status: percent === null ? "上传中" : `${Math.max(0, Math.min(99, Math.round(percent)))}%`,
    meta: `${formatFileSize(loaded)} / ${size} · ${uploadSpeedLabel(bytesPerSecond)}`,
  };
}

type PendingAttachmentProps = Omit<ChatPendingAttachmentsProps, "items"> & {
  item: ChatAttachmentDraftItem;
  onImage: (item: ChatAttachmentDraftItem) => void;
};

function PendingAttachment({ item, onAttachmentPreview, onImage, onRemove, onRetry }: PendingAttachmentProps) {
  const closeFile = useRef<ReturnType<ChatAttachmentPreviewHandler>>(undefined);
  useLayoutEffect(() => () => closeFile.current?.(), []);

  const kind = previewKind(item);
  const canPreview = kind === "image" || (item.status === "uploaded" && kind !== "download");
  const FileIcon = kind === "video" ? FileVideo : FileText;
  const { status, meta } = attachmentLabels(item);
  const title = item.status === "uploading" ? `${item.fileName} 上传进度：${meta}` : item.fileName;
  const details = (
    <>
      {kind === "image" && (
        <PendingThumbnail source={item.status === "uploaded" ? item.attachment.contentUrl : item.file} />
      )}
      <span className="orf-chat-pending-attachment-main">
        {kind !== "image" && <FileIcon className="h-4 w-4" />}
        <span className="orf-chat-pending-attachment-name">{item.fileName}</span>
        <small>{status}</small>
      </span>
      <span className="orf-chat-pending-attachment-meta">
        {meta}{item.status === "uploaded" && kind === "download" && " · 暂不支持在线预览"}
      </span>
    </>
  );

  return (
    <div className={clsx("orf-chat-pending-attachment", item.status === "failed" && "orf-chat-pending-attachment-failed")}>
      {canPreview ? (
        <button
          type="button"
          className="orf-chat-pending-attachment-body orf-chat-pending-attachment-preview"
          aria-label={`预览附件 ${item.fileName}`}
          aria-haspopup="dialog"
          title={`预览附件 ${title}`}
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            if (kind === "image") onImage(item);
            else if (item.status === "uploaded") {
              closeFile.current = onAttachmentPreview(item.attachment, [item.attachment]);
            }
          }}
        >
          {details}
        </button>
      ) : (
        <span className="orf-chat-pending-attachment-body" title={title}>{details}</span>
      )}
      {item.status === "failed" && (
        <button type="button" className="orf-chat-pending-action" onClick={() => onRetry(item)} title="重试上传" aria-label="重试上传">
          <RotateCcw className="h-3.5 w-3.5" />
        </button>
      )}
      <button type="button" className="orf-chat-pending-action" onClick={() => onRemove(item.clientId)} title="移除附件" aria-label="移除附件">
        <X className="h-3.5 w-3.5" />
      </button>
      {item.status === "uploading" && (
        <span
          className="orf-chat-pending-attachment-progress"
          data-indeterminate={item.progress.percent === null ? "true" : "false"}
          role="progressbar"
          aria-label={`${item.fileName} 上传进度`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={item.progress.percent === null ? undefined : Math.round(item.progress.percent)}
        >
          <span style={{ width: item.progress.percent === null ? undefined : `${Math.max(2, Math.min(100, item.progress.percent))}%` }} />
        </span>
      )}
    </div>
  );
}
