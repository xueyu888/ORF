import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useParams } from "react-router-dom";
import { useAuthSession } from "../../../state/contexts";
import { toggleMaximizeDesktopWindow } from "../../desktop/desktopShellRuntime";
import {
  currentChatAttachmentPreviewImage,
  moveChatAttachmentPreviewImage,
  selectChatAttachmentPreviewImage,
  type ChatAttachmentImagePreviewState,
} from "./chatAttachmentPreview";
import {
  openChatImagePopoutWindow,
  readChatImagePopoutPreview,
  removeChatImagePopoutPayload,
  toggleBrowserPopoutMaximize,
} from "./chatImagePopoutHandoff";
import {
  ChatImagePreviewHeader,
  ChatImagePreviewResizeHandles,
  ChatImagePreviewSideNavigation,
  ChatImagePreviewThumbnails,
  ChatImagePreviewTitleBar,
} from "./ChatImagePreviewControls";
import { useChatImageWindowController } from "./useChatImageWindowController";

type ChatFloatingImagePreviewContextValue = {
  closeImagePreview: () => void;
  openImagePreview: (preview: ChatAttachmentImagePreviewState) => void;
};
type ChatFloatingImagePreviewSession = {
  preview: ChatAttachmentImagePreviewState;
  sessionId: number;
};

const ChatFloatingImagePreviewContext = createContext<ChatFloatingImagePreviewContextValue | null>(null);

export function ChatFloatingImagePreviewProvider({ children }: { children: ReactNode }) {
  const { authUserId } = useAuthSession();
  const sessionIdRef = useRef(0);
  const [session, setSession] = useState<ChatFloatingImagePreviewSession | null>(null);
  const openImagePreview = useCallback((nextPreview: ChatAttachmentImagePreviewState) => {
    if (openChatImagePopoutWindow(nextPreview, authUserId)) {
      setSession(null);
      return;
    }

    sessionIdRef.current += 1;
    setSession({ preview: nextPreview, sessionId: sessionIdRef.current });
  }, [authUserId]);
  const closeImagePreview = useCallback(() => {
    setSession(null);
  }, []);
  const navigateImage = useCallback((direction: -1 | 1) => {
    setSession((current) => current ? {
      ...current,
      preview: moveChatAttachmentPreviewImage(current.preview, direction),
    } : current);
  }, []);
  const selectImage = useCallback((index: number) => {
    setSession((current) => current ? {
      ...current,
      preview: selectChatAttachmentPreviewImage(current.preview, index),
    } : current);
  }, []);
  const value = useMemo(() => ({ closeImagePreview, openImagePreview }), [closeImagePreview, openImagePreview]);

  return (
    <ChatFloatingImagePreviewContext.Provider value={value}>
      {children}
      {session && (
        <ChatFloatingImagePreviewWindow
          preview={session.preview}
          sessionId={session.sessionId}
          onClose={closeImagePreview}
          onNavigateImage={navigateImage}
          onSelectImage={selectImage}
        />
      )}
    </ChatFloatingImagePreviewContext.Provider>
  );
}

export function useChatFloatingImagePreview() {
  const context = useContext(ChatFloatingImagePreviewContext);
  if (!context) {
    throw new Error("useChatFloatingImagePreview must be used inside ChatFloatingImagePreviewProvider");
  }
  return context;
}

function ChatFloatingImagePreviewWindow({
  onClose,
  onNavigateImage,
  onSelectImage,
  onToggleHostMaximize,
  preview,
  sessionId,
  standalone = false,
}: {
  onClose: () => void;
  onNavigateImage: (direction: -1 | 1) => void;
  onSelectImage: (index: number) => void;
  onToggleHostMaximize?: () => void;
  preview: ChatAttachmentImagePreviewState;
  sessionId: number;
  standalone?: boolean;
}) {
  const attachment = currentChatAttachmentPreviewImage(preview);
  const currentIndex = Math.min(Math.max(preview.currentIndex, 0), Math.max(preview.images.length - 1, 0));
  const hasMultipleImages = preview.images.length > 1;
  const canGoPrevious = currentIndex > 0;
  const canGoNext = currentIndex < preview.images.length - 1;
  const controller = useChatImageWindowController({
    attachment,
    canGoNext,
    canGoPrevious,
    hasMultipleImages,
    onClose,
    onNavigateImage,
    onToggleHostMaximize,
    sessionId,
    standalone,
  });

  if (!attachment) {
    return null;
  }

  const windowNode = (
    <div
      aria-label="聊天图片查看器"
      className="orf-chat-floating-image-preview"
      data-window-layout={standalone ? "popout" : "floating"}
      data-window-interaction={controller.windowInteraction ?? "idle"}
      data-window-mode={controller.windowMode}
      role="dialog"
      style={controller.windowStyle}
    >
      <ChatImagePreviewHeader
        attachment={attachment}
        canGoNext={canGoNext}
        canGoPrevious={canGoPrevious}
        displayedZoomPercent={controller.displayedZoomPercent}
        hasMultipleImages={hasMultipleImages}
        maximized={controller.maximized}
        onClose={onClose}
        onDoubleClick={controller.handleWindowHeaderDoubleClick}
        onNavigateImage={onNavigateImage}
        onPointerDown={controller.startWindowMove}
        onResetTransform={controller.resetImageTransform}
        onRotate={controller.rotateImage}
        onToggleImageMode={controller.toggleImageMode}
        onToggleMaximize={controller.handleToggleMaximizeAction}
        onToggleThumbnails={controller.toggleThumbnails}
        onZoomIn={controller.zoomIn}
        onZoomOut={controller.zoomOut}
        viewerState={controller.viewerState}
        viewerZoomMax={controller.viewerZoomMax}
      />
      <ChatImagePreviewTitleBar
        currentIndex={currentIndex}
        displayedZoomPercent={controller.displayedZoomPercent}
        fileName={attachment.fileName}
        onDoubleClick={controller.handleWindowHeaderDoubleClick}
        onPointerDown={controller.startWindowMove}
        totalCount={preview.images.length}
      />
      <div
        className={[
          "orf-chat-floating-image-preview-body",
          controller.draggingImage ? "orf-chat-floating-image-preview-body-dragging" : "",
        ].filter(Boolean).join(" ")}
        data-can-pan={controller.canPanImage ? "true" : "false"}
        ref={controller.viewportRef}
        onDoubleClick={controller.resetImageTransform}
        onPointerCancel={controller.stopImageDrag}
        onPointerDown={controller.startImageDrag}
        onPointerLeave={controller.stopImageDrag}
        onPointerMove={controller.moveImageDrag}
        onPointerUp={controller.stopImageDrag}
        onWheel={controller.handleImageWheel}
      >
        {hasMultipleImages && (
          <ChatImagePreviewSideNavigation
            canGoNext={canGoNext}
            canGoPrevious={canGoPrevious}
            onNavigateImage={onNavigateImage}
          />
        )}
        <div className="orf-chat-floating-image-preview-stage" style={controller.stageStyle}>
          <img
            alt={attachment.fileName}
            draggable={false}
            src={attachment.contentUrl}
            style={controller.imageStyle}
            onLoad={(event) => {
              const image = event.currentTarget;
              controller.handleImageNaturalLoad(image.naturalWidth, image.naturalHeight);
            }}
          />
        </div>
      </div>
      {hasMultipleImages && controller.viewerState.thumbnailsOpen && (
        <ChatImagePreviewThumbnails
          currentIndex={currentIndex}
          images={preview.images}
          onSelectImage={onSelectImage}
        />
      )}
      {!standalone && <ChatImagePreviewResizeHandles onStartResize={controller.startWindowResize} />}
    </div>
  );

  return standalone ? windowNode : createPortal(windowNode, document.body);
}

export function ChatImagePopoutPage() {
  const { popoutId } = useParams<{ popoutId: string }>();
  const [preview, setPreview] = useState<ChatAttachmentImagePreviewState | null>(() => readChatImagePopoutPreview(popoutId));

  useEffect(() => {
    void import("../../../styles/pages/chat.css");
  }, []);

  useEffect(() => {
    const attachment = preview ? currentChatAttachmentPreviewImage(preview) : null;
    document.title = attachment?.fileName ? `${attachment.fileName} - ORF` : "ORF 图片窗口";
  }, [preview]);

  const closeWindow = () => {
    if (popoutId) removeChatImagePopoutPayload(popoutId);
    window.close();
  };
  const navigateImage = (direction: -1 | 1) => {
    setPreview((current) => current ? moveChatAttachmentPreviewImage(current, direction) : current);
  };
  const selectImage = (index: number) => {
    setPreview((current) => current ? selectChatAttachmentPreviewImage(current, index) : current);
  };
  const toggleHostMaximize = () => {
    void toggleMaximizeDesktopWindow().then((result) => {
      if (result.status !== "success") {
        toggleBrowserPopoutMaximize();
      }
    });
  };

  if (!preview) {
    return (
      <main className="orf-chat-image-popout-page">
        <section className="orf-chat-image-popout-empty" role="alert">
          <h1>图片窗口已失效</h1>
          <p>请回到聊天消息里重新打开图片。</p>
          <button type="button" onClick={() => window.close()}>关闭窗口</button>
        </section>
      </main>
    );
  }

  return (
    <main className="orf-chat-image-popout-page">
      <ChatFloatingImagePreviewWindow
        preview={preview}
        sessionId={0}
        standalone
        onClose={closeWindow}
        onNavigateImage={navigateImage}
        onSelectImage={selectImage}
        onToggleHostMaximize={toggleHostMaximize}
      />
    </main>
  );
}
