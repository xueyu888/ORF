import {
  ChevronLeft,
  ChevronRight,
  Download,
  Grid3X3,
  Maximize2,
  Minimize2,
  RotateCw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { ImageCopyButton } from "../../../components/ImageCopyButton";
import type { ChatAttachment } from "../../../types/orf";
import {
  chatImageWindowResizeEdges,
  chatImageZoomMin,
  chatImageZoomNeutralTolerance,
  type ChatImageViewerState,
  type ChatImageWindowResizeEdge,
} from "./chatImageViewportGeometry";

type ChatImagePreviewHeaderProps = {
  attachment: ChatAttachment;
  canGoNext: boolean;
  canGoPrevious: boolean;
  displayedZoomPercent: number;
  hasMultipleImages: boolean;
  maximized: boolean;
  onClose: () => void;
  onDoubleClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onNavigateImage: (direction: -1 | 1) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onResetTransform: () => void;
  onRotate: () => void;
  onToggleImageMode: () => void;
  onToggleMaximize: () => void;
  onToggleThumbnails: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  viewerState: ChatImageViewerState;
  viewerZoomMax: number;
};

export function ChatImagePreviewHeader({
  attachment,
  canGoNext,
  canGoPrevious,
  displayedZoomPercent,
  hasMultipleImages,
  maximized,
  onClose,
  onDoubleClick,
  onNavigateImage,
  onPointerDown,
  onResetTransform,
  onRotate,
  onToggleImageMode,
  onToggleMaximize,
  onToggleThumbnails,
  onZoomIn,
  onZoomOut,
  viewerState,
  viewerZoomMax,
}: ChatImagePreviewHeaderProps) {
  return (
    <header
      className="orf-chat-floating-image-preview-header"
      onDoubleClick={onDoubleClick}
      onPointerDown={onPointerDown}
    >
      <div className="orf-chat-floating-image-preview-tools">
        <div className="orf-chat-floating-image-preview-tool-group">
          {hasMultipleImages && (
            <>
              <button
                aria-label="上一张聊天图片"
                disabled={!canGoPrevious}
                title="上一张图片（←）"
                aria-keyshortcuts="ArrowLeft"
                type="button"
                onClick={() => onNavigateImage(-1)}
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                aria-label="下一张聊天图片"
                disabled={!canGoNext}
                title="下一张图片（→）"
                aria-keyshortcuts="ArrowRight"
                type="button"
                onClick={() => onNavigateImage(1)}
              >
                <ChevronRight className="h-4 w-4" />
              </button>
              <button
                aria-label={viewerState.thumbnailsOpen ? "隐藏聊天图片缩略图" : "显示聊天图片缩略图"}
                className={viewerState.thumbnailsOpen ? "is-active" : ""}
                title={viewerState.thumbnailsOpen ? "隐藏缩略图" : "显示缩略图"}
                type="button"
                onClick={onToggleThumbnails}
              >
                <Grid3X3 className="h-4 w-4" />
              </button>
            </>
          )}
        </div>
        <div className="orf-chat-floating-image-preview-tool-group">
          <button
            type="button"
            onClick={onZoomIn}
            disabled={viewerState.zoom >= viewerZoomMax - chatImageZoomNeutralTolerance}
            title="放大图片"
            aria-label="放大图片"
          >
            <ZoomIn className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={onZoomOut}
            disabled={viewerState.zoom <= chatImageZoomMin}
            title="缩小图片"
            aria-label="缩小图片"
          >
            <ZoomOut className="h-4 w-4" />
          </button>
          <button
            type="button"
            className="orf-chat-image-viewer-text-button"
            onClick={onToggleImageMode}
            title={viewerState.mode === "fit" ? "按原图大小显示" : "适应窗口显示"}
            aria-label={viewerState.mode === "fit" ? "按原图大小显示" : "适应窗口显示"}
          >
            {viewerState.mode === "fit" ? "1:1" : "适应"}
          </button>
          <button
            type="button"
            onClick={onResetTransform}
            disabled={viewerState.zoom === 1 && viewerState.rotation === 0 && viewerState.mode === "fit"}
            title="重置图片"
            aria-label="重置图片"
          >
            <span className="orf-chat-image-viewer-zoom">{displayedZoomPercent}%</span>
          </button>
          <button type="button" onClick={onRotate} title="顺时针旋转" aria-label="顺时针旋转">
            <RotateCw className="h-4 w-4" />
          </button>
        </div>
        <div className="orf-chat-floating-image-preview-tool-group">
          <ImageCopyButton fallbackMimeType={attachment.mimeType} sourceUrl={attachment.contentUrl} />
          <a
            aria-label="下载图片"
            download={attachment.fileName}
            href={attachment.contentUrl}
            title="下载图片"
          >
            <Download className="h-4 w-4" />
          </a>
          <button
            aria-label={maximized ? "还原图片窗口" : "放大图片窗口"}
            title={maximized ? "还原窗口" : "放大窗口"}
            type="button"
            onClick={onToggleMaximize}
          >
            {maximized ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
          </button>
          <button aria-label="关闭图片窗口" title="关闭（Esc）" aria-keyshortcuts="Escape" type="button" onClick={onClose}>
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>
    </header>
  );
}

export function ChatImagePreviewTitleBar({
  currentIndex,
  displayedZoomPercent,
  fileName,
  onDoubleClick,
  onPointerDown,
  totalCount,
}: {
  currentIndex: number;
  displayedZoomPercent: number;
  fileName: string;
  onDoubleClick: (event: ReactMouseEvent<HTMLElement>) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  totalCount: number;
}) {
  return (
    <div
      className="orf-chat-floating-image-preview-title"
      title={fileName}
      onDoubleClick={onDoubleClick}
      onPointerDown={onPointerDown}
    >
      <span>{fileName}</span>
      <small>{displayedZoomPercent}% · {currentIndex + 1} / {totalCount}</small>
    </div>
  );
}

export function ChatImagePreviewSideNavigation({
  canGoNext,
  canGoPrevious,
  onNavigateImage,
}: {
  canGoNext: boolean;
  canGoPrevious: boolean;
  onNavigateImage: (direction: -1 | 1) => void;
}) {
  return (
    <div
      className="orf-chat-floating-image-preview-side-navigation"
      data-drag-ignore="true"
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="orf-chat-floating-image-preview-side-button"
        onClick={() => onNavigateImage(-1)}
        disabled={!canGoPrevious}
        title="上一张图片（←）"
        aria-keyshortcuts="ArrowLeft"
        aria-label="上一张图片"
      >
        <ChevronLeft className="h-5 w-5" />
      </button>
      <button
        type="button"
        className="orf-chat-floating-image-preview-side-button"
        onClick={() => onNavigateImage(1)}
        disabled={!canGoNext}
        title="下一张图片（→）"
        aria-keyshortcuts="ArrowRight"
        aria-label="下一张图片"
      >
        <ChevronRight className="h-5 w-5" />
      </button>
    </div>
  );
}

export function ChatImagePreviewThumbnails({
  currentIndex,
  images,
  onSelectImage,
}: {
  currentIndex: number;
  images: readonly ChatAttachment[];
  onSelectImage: (index: number) => void;
}) {
  return (
    <div className="orf-chat-floating-image-preview-thumbnails" data-drag-ignore="true">
      {images.map((image, index) => (
        <button
          aria-label={`查看第 ${index + 1} 张聊天图片`}
          className={index === currentIndex ? "is-active" : ""}
          key={image.id}
          type="button"
          onClick={() => onSelectImage(index)}
        >
          <img src={image.contentUrl} alt="" draggable={false} />
        </button>
      ))}
    </div>
  );
}

export function ChatImagePreviewResizeHandles({
  onStartResize,
}: {
  onStartResize: (edge: ChatImageWindowResizeEdge, event: ReactPointerEvent<HTMLDivElement>) => void;
}) {
  return (
    <>
      {chatImageWindowResizeEdges.map((edge) => (
        <div
          aria-hidden="true"
          className={`orf-chat-floating-image-preview-resize-handle orf-chat-floating-image-preview-resize-${edge}`}
          data-drag-ignore="true"
          key={edge}
          onPointerDown={(event) => onStartResize(edge, event)}
        />
      ))}
    </>
  );
}
