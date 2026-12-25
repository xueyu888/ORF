import {
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useEffect,
  useRef,
  useState,
} from "react";
import { isImeComposingEvent, registerOverlayEscape } from "../../../components/primitives/overlayUtils";
import type { ChatAttachment } from "../../../types/orf";
import {
  canPanChatImageStage,
  chatAttachmentNaturalSize,
  chatImageBaseNaturalScale,
  chatImageNaturalScalePercent,
  chatImageViewerZoomMax,
  chatImageViewportContentSize,
  chatImageWindowMaximizedRect,
  chatImageZoomStep,
  clampChatImageWindowRect,
  clampChatImageZoom,
  defaultChatImageViewerState,
  defaultChatImageWindowGeometry,
  isChatImageViewerShortcutEditableTarget,
  isChatImageWindowInteractiveTarget,
  isChatImageWindowMobileViewport,
  moveChatImageWindowRect,
  renderedChatImageSize,
  resizeChatImageWindowRect,
  sameChatImageSize,
  type ChatImageViewerState,
  type ChatImageWindowGeometry,
  type ChatImageWindowRect,
  type ChatImageWindowResizeEdge,
} from "./chatImageViewportGeometry";

type ChatImageViewerDrag = {
  pointerId: number;
  scrollLeft: number;
  scrollTop: number;
  x: number;
  y: number;
};

type ChatImageWindowInteraction =
  | {
      kind: "move";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startRect: ChatImageWindowRect;
    }
  | {
      edge: ChatImageWindowResizeEdge;
      kind: "resize";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      startRect: ChatImageWindowRect;
    };

type UseChatImageWindowControllerInput = {
  attachment: ChatAttachment | null;
  canGoNext: boolean;
  canGoPrevious: boolean;
  hasMultipleImages: boolean;
  onClose: () => void;
  onNavigateImage: (direction: -1 | 1) => void;
  onToggleHostMaximize?: () => void;
  sessionId: number;
  standalone: boolean;
};

export function useChatImageWindowController({
  attachment,
  canGoNext,
  canGoPrevious,
  hasMultipleImages,
  onClose,
  onNavigateImage,
  onToggleHostMaximize,
  sessionId,
  standalone,
}: UseChatImageWindowControllerInput) {
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const imageDragRef = useRef<ChatImageViewerDrag | null>(null);
  const windowInteractionRef = useRef<ChatImageWindowInteraction | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [draggingImage, setDraggingImage] = useState(false);
  const [naturalSize, setNaturalSize] = useState<{ height: number; width: number } | null>(null);
  const [fitSize, setFitSize] = useState<{ height: number; width: number } | null>(null);
  const [viewportSize, setViewportSize] = useState<{ height: number; width: number } | null>(null);
  const [viewerState, setViewerState] = useState<ChatImageViewerState>(() => defaultChatImageViewerState(hasMultipleImages));
  const [windowGeometry, setWindowGeometry] = useState<ChatImageWindowGeometry>(() => (
    defaultChatImageWindowGeometry(chatAttachmentNaturalSize(attachment), hasMultipleImages)
  ));
  const [windowInteraction, setWindowInteraction] = useState<"move" | "resize" | null>(null);

  const maximized = windowGeometry.mode === "maximized";
  const baseNaturalScale = chatImageBaseNaturalScale(fitSize, naturalSize);
  const viewerZoomMax = chatImageViewerZoomMax(baseNaturalScale);

  const setZoom = (nextZoom: number | ((current: number) => number)) => {
    setViewerState((current) => ({
      ...current,
      zoom: clampChatImageZoom(typeof nextZoom === "function" ? nextZoom(current.zoom) : nextZoom, viewerZoomMax),
    }));
  };
  const zoomOut = () => setZoom((value) => value - chatImageZoomStep);
  const zoomIn = () => setZoom((value) => value + chatImageZoomStep);
  const resetImageTransform = () => {
    setViewerState((current) => ({
      ...current,
      mode: "fit",
      rotation: 0,
      zoom: 1,
    }));
    window.requestAnimationFrame(() => {
      const viewport = viewportRef.current;
      if (!viewport) return;
      viewport.scrollLeft = 0;
      viewport.scrollTop = 0;
    });
  };
  const toggleImageMode = () => {
    setViewerState((current) => ({
      ...current,
      mode: current.mode === "fit" ? "actual" : "fit",
      zoom: 1,
    }));
  };
  const rotateImage = () => {
    setViewerState((current) => ({
      ...current,
      rotation: (current.rotation + 90) % 360,
      zoom: 1,
    }));
  };
  const toggleThumbnails = () => {
    setViewerState((current) => ({ ...current, thumbnailsOpen: !current.thumbnailsOpen }));
  };
  const toggleWindowMaximized = () => {
    setWindowGeometry((current) => {
      if (current.mode === "maximized") {
        return {
          autoSized: false,
          mode: "normal",
          rect: clampChatImageWindowRect(current.restoreRect ?? current.rect),
          restoreRect: null,
        };
      }
      return {
        autoSized: false,
        mode: "maximized",
        rect: chatImageWindowMaximizedRect(),
        restoreRect: current.rect,
      };
    });
  };
  const handleToggleMaximizeAction = () => {
    if (standalone && onToggleHostMaximize) {
      onToggleHostMaximize();
      return;
    }
    toggleWindowMaximized();
  };
  const startWindowMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (standalone) return;
    if (event.button !== 0 || maximized || isChatImageWindowInteractiveTarget(event.target)) return;
    windowInteractionRef.current = {
      kind: "move",
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startRect: windowGeometry.rect,
    };
    document.body.dataset.draggingFloating = "true";
    setWindowInteraction("move");
    event.preventDefault();
  };
  const startWindowResize = (edge: ChatImageWindowResizeEdge, event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || maximized || isChatImageWindowMobileViewport()) return;
    windowInteractionRef.current = {
      edge,
      kind: "resize",
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      startRect: windowGeometry.rect,
    };
    document.body.dataset.draggingFloating = "true";
    setWindowInteraction("resize");
    event.preventDefault();
    event.stopPropagation();
  };
  const handleWindowHeaderDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (isChatImageWindowInteractiveTarget(event.target)) return;
    handleToggleMaximizeAction();
  };
  const handleImageWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    setZoom((value) => value + (event.deltaY > 0 ? -0.15 : 0.15));
  };
  const startImageDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    if (viewport.scrollWidth <= viewport.clientWidth && viewport.scrollHeight <= viewport.clientHeight) return;
    imageDragRef.current = {
      pointerId: event.pointerId,
      scrollLeft: viewport.scrollLeft,
      scrollTop: viewport.scrollTop,
      x: event.clientX,
      y: event.clientY,
    };
    viewport.setPointerCapture(event.pointerId);
    setDraggingImage(true);
  };
  const moveImageDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const dragState = imageDragRef.current;
    const viewport = viewportRef.current;
    if (!dragState || !viewport || dragState.pointerId !== event.pointerId) return;
    event.preventDefault();
    viewport.scrollLeft = dragState.scrollLeft - (event.clientX - dragState.x);
    viewport.scrollTop = dragState.scrollTop - (event.clientY - dragState.y);
  };
  const stopImageDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const dragState = imageDragRef.current;
    const viewport = viewportRef.current;
    if (!dragState || dragState.pointerId !== event.pointerId) return;
    imageDragRef.current = null;
    if (viewport?.hasPointerCapture(event.pointerId)) {
      viewport.releasePointerCapture(event.pointerId);
    }
    setDraggingImage(false);
  };
  const handleImageNaturalLoad = (width: number, height: number) => {
    if (width <= 0 || height <= 0) return;
    const nextNaturalSize = { height, width };
    setNaturalSize((current) => sameChatImageSize(current, nextNaturalSize) ? current : nextNaturalSize);
  };

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const interaction = windowInteractionRef.current;
      if (!interaction || interaction.pointerId !== event.pointerId) return;
      event.preventDefault();

      const deltaX = event.clientX - interaction.startClientX;
      const deltaY = event.clientY - interaction.startClientY;
      setWindowGeometry((current) => ({
        ...current,
        autoSized: false,
        mode: "normal",
        rect: interaction.kind === "move"
          ? moveChatImageWindowRect(interaction.startRect, deltaX, deltaY)
          : resizeChatImageWindowRect(interaction.startRect, interaction.edge, deltaX, deltaY),
        restoreRect: null,
      }));
    };

    const stopInteraction = () => {
      if (!windowInteractionRef.current) return;
      windowInteractionRef.current = null;
      delete document.body.dataset.draggingFloating;
      setWindowInteraction(null);
    };

    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", stopInteraction);
    window.addEventListener("pointercancel", stopInteraction);
    return () => {
      stopInteraction();
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", stopInteraction);
      window.removeEventListener("pointercancel", stopInteraction);
    };
  }, []);

  useEffect(() => registerOverlayEscape(() => onCloseRef.current()), [sessionId]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposingEvent(event)) {
        return;
      }
      if (
        isChatImageViewerShortcutEditableTarget(event.target) ||
        (typeof HTMLElement !== "undefined" && event.target instanceof HTMLElement && event.target.isContentEditable)
      ) {
        return;
      }
      if (event.key === "ArrowLeft" && canGoPrevious) {
        event.preventDefault();
        onNavigateImage(-1);
        return;
      }
      if (event.key === "ArrowRight" && canGoNext) {
        event.preventDefault();
        onNavigateImage(1);
        return;
      }
      if ((event.key === "+" || event.key === "=") && !event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        zoomIn();
        return;
      }
      if (event.key === "-" && !event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        zoomOut();
        return;
      }
      if (event.key === "0" && !event.altKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        resetImageTransform();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [canGoNext, canGoPrevious, onNavigateImage, viewerState.zoom, viewerZoomMax]);

  useEffect(() => {
    setWindowGeometry(defaultChatImageWindowGeometry(chatAttachmentNaturalSize(attachment), hasMultipleImages));
  }, [attachment, hasMultipleImages, sessionId]);

  useEffect(() => {
    const handleViewportResize = () => {
      setWindowGeometry((current) => current.mode === "maximized"
        ? { ...current, rect: chatImageWindowMaximizedRect() }
        : { ...current, rect: clampChatImageWindowRect(current.rect) });
    };

    window.addEventListener("resize", handleViewportResize);
    return () => window.removeEventListener("resize", handleViewportResize);
  }, []);

  useEffect(() => {
    setViewerState((current) => ({
      ...current,
      mode: "fit",
      rotation: 0,
      thumbnailsOpen: current.thumbnailsOpen && hasMultipleImages,
      zoom: 1,
    }));
    setNaturalSize(chatAttachmentNaturalSize(attachment));
    setFitSize(null);
    imageDragRef.current = null;
    setDraggingImage(false);
  }, [attachment, hasMultipleImages]);

  useEffect(() => {
    if (!naturalSize) return;
    setWindowGeometry((current) => current.autoSized
      ? defaultChatImageWindowGeometry(naturalSize, hasMultipleImages)
      : current);
  }, [hasMultipleImages, naturalSize]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !naturalSize) return undefined;

    const updateFitSize = () => {
      const bounds = chatImageViewportContentSize(viewport);
      if (bounds.width <= 0 || bounds.height <= 0) return;
      const nextViewportSize = {
        height: Math.max(1, Math.round(bounds.height)),
        width: Math.max(1, Math.round(bounds.width)),
      };
      setViewportSize((current) => (
        current?.height === nextViewportSize.height && current.width === nextViewportSize.width ? current : nextViewportSize
      ));
      const next = renderedChatImageSize(naturalSize, viewerState.mode, viewerState.rotation, bounds);
      setFitSize((current) => (
        current?.height === next.height && current.width === next.width ? current : next
      ));
    };

    updateFitSize();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", updateFitSize);
      return () => window.removeEventListener("resize", updateFitSize);
    }

    const observer = new ResizeObserver(updateFitSize);
    observer.observe(viewport);
    window.addEventListener("resize", updateFitSize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", updateFitSize);
    };
  }, [naturalSize, viewerState.mode, viewerState.rotation, viewerState.thumbnailsOpen, windowGeometry.rect.height, windowGeometry.rect.width]);

  useEffect(() => {
    setViewerState((current) => {
      const nextZoom = clampChatImageZoom(current.zoom, viewerZoomMax);
      return nextZoom === current.zoom ? current : { ...current, zoom: nextZoom };
    });
  }, [viewerZoomMax]);

  const imageSize = fitSize
    ? {
        height: Math.max(1, Math.round(fitSize.height * viewerState.zoom)),
        width: Math.max(1, Math.round(fitSize.width * viewerState.zoom)),
      }
    : null;
  const rotated = viewerState.rotation % 180 !== 0;
  const stageStyle: CSSProperties | undefined = imageSize
    ? {
        height: `${rotated ? imageSize.width : imageSize.height}px`,
        width: `${rotated ? imageSize.height : imageSize.width}px`,
      }
    : undefined;
  const stageDimensions = imageSize
    ? {
        height: rotated ? imageSize.width : imageSize.height,
        width: rotated ? imageSize.height : imageSize.width,
      }
    : null;
  const canPanImage = canPanChatImageStage(stageDimensions, viewportSize, viewerState);
  const imageStyle: CSSProperties | undefined = imageSize
    ? {
        height: `${imageSize.height}px`,
        transform: `rotate(${viewerState.rotation}deg)`,
        width: `${imageSize.width}px`,
      }
    : undefined;
  const displayedZoomPercent = imageSize && naturalSize
    ? chatImageNaturalScalePercent(imageSize.width / naturalSize.width)
    : Math.round(viewerState.zoom * 100);
  const windowStyle = standalone
    ? undefined
    : {
        "--orf-chat-image-window-height": `${Math.round(windowGeometry.rect.height)}px`,
        "--orf-chat-image-window-left": `${Math.round(windowGeometry.rect.x)}px`,
        "--orf-chat-image-window-top": `${Math.round(windowGeometry.rect.y)}px`,
        "--orf-chat-image-window-width": `${Math.round(windowGeometry.rect.width)}px`,
      } as CSSProperties;

  return {
    canPanImage,
    displayedZoomPercent,
    draggingImage,
    handleImageNaturalLoad,
    handleImageWheel,
    handleToggleMaximizeAction,
    handleWindowHeaderDoubleClick,
    imageStyle,
    maximized,
    moveImageDrag,
    resetImageTransform,
    rotateImage,
    stageStyle,
    startImageDrag,
    startWindowMove,
    startWindowResize,
    stopImageDrag,
    toggleImageMode,
    toggleThumbnails,
    viewerState,
    viewerZoomMax,
    viewportRef,
    windowInteraction,
    windowMode: windowGeometry.mode,
    windowStyle,
    zoomIn,
    zoomOut,
  };
}
