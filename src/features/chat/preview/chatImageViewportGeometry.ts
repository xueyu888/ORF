import type { ChatAttachment } from "../../../types/orf";
import { chatMobileViewportQuery } from "../channels/useChatMobileViewport";

export type ChatImageViewerMode = "fit" | "actual";
export type ChatImageWindowMode = "normal" | "maximized";
export type ChatImageWindowRect = {
  height: number;
  width: number;
  x: number;
  y: number;
};
export type ChatImageWindowGeometry = {
  autoSized: boolean;
  mode: ChatImageWindowMode;
  rect: ChatImageWindowRect;
  restoreRect: ChatImageWindowRect | null;
};
export type ChatImageWindowResizeEdge = "n" | "e" | "s" | "w" | "ne" | "nw" | "se" | "sw";
export type ChatImageViewerState = {
  mode: ChatImageViewerMode;
  rotation: number;
  thumbnailsOpen: boolean;
  zoom: number;
};

export const chatImageZoomMin = 0.25;
export const chatImageNaturalScaleMax = 5;
export const chatImageZoomStep = 0.25;
export const chatImageWindowResizeEdges: ChatImageWindowResizeEdge[] = ["n", "e", "s", "w", "ne", "nw", "se", "sw"];
export const chatImageWindowMargin = 12;
export const chatImageWindowNormalTopOffset = 18;
export const chatImageWindowMinWidth = 520;
export const chatImageWindowMinHeight = 360;
export const chatImageWindowChromeHeight = 48 + 37;
export const chatImageWindowThumbnailHeight = 77;
export const chatImageWindowBodyPaddingX = 36;
export const chatImageWindowBodyPaddingY = 36;
export const chatImageWindowFallbackWidth = 900;
export const chatImageWindowFallbackHeight = 760;
export const chatImageZoomNeutralTolerance = 0.001;

const chatImageFitOverflowGuardPx = 2;
const chatImagePanOverflowTolerance = 1;

export function defaultChatImageViewerState(hasMultipleImages: boolean): ChatImageViewerState {
  return {
    mode: "fit",
    rotation: 0,
    thumbnailsOpen: hasMultipleImages,
    zoom: 1,
  };
}

export function chatAttachmentNaturalSize(attachment: ChatAttachment | null) {
  const width = imageDimension(attachment?.width);
  const height = imageDimension(attachment?.height);
  return width && height ? { height, width } : null;
}

export function renderedChatImageSize(
  naturalSize: { height: number; width: number },
  mode: ChatImageViewerMode,
  rotation: number,
  bounds: { height: number; width: number },
) {
  const effectiveNaturalSize = rotatedNaturalSize(naturalSize, rotation);
  const fitBounds = mode === "fit" ? guardedChatImageFitBounds(bounds) : bounds;
  const scale = mode === "fit"
    ? Math.min(fitBounds.width / effectiveNaturalSize.width, fitBounds.height / effectiveNaturalSize.height)
    : 1;
  const roundDimension = mode === "fit" ? Math.floor : Math.round;

  return {
    height: Math.max(1, roundDimension(naturalSize.height * scale)),
    width: Math.max(1, roundDimension(naturalSize.width * scale)),
  };
}

export function canPanChatImageStage(
  stageDimensions: { height: number; width: number } | null,
  viewportSize: { height: number; width: number } | null,
  viewerState: Pick<ChatImageViewerState, "mode" | "zoom">,
) {
  if (!stageDimensions || !viewportSize) return false;
  if (viewerState.mode === "fit" && viewerState.zoom <= 1 + chatImageZoomNeutralTolerance) return false;
  return (
    stageDimensions.width - viewportSize.width > chatImagePanOverflowTolerance ||
    stageDimensions.height - viewportSize.height > chatImagePanOverflowTolerance
  );
}

export function sameChatImageSize(
  current: { height: number; width: number } | null,
  next: { height: number; width: number },
) {
  return Boolean(current && current.height === next.height && current.width === next.width);
}

export function defaultChatImageWindowGeometry(
  naturalSize: { height: number; width: number } | null,
  hasThumbnails: boolean,
): ChatImageWindowGeometry {
  return {
    autoSized: true,
    mode: "normal",
    rect: defaultChatImageWindowRect(naturalSize, hasThumbnails),
    restoreRect: null,
  };
}

export function chatImageWindowMaximizedRect(): ChatImageWindowRect {
  if (typeof window === "undefined") {
    return { height: chatImageWindowFallbackHeight, width: chatImageWindowFallbackWidth, x: chatImageWindowMargin, y: chatImageWindowMargin };
  }
  return {
    height: Math.max(chatImageWindowMinHeight, window.innerHeight - chatImageWindowMargin * 2),
    width: Math.max(chatImageWindowMinWidth, window.innerWidth - chatImageWindowMargin * 2),
    x: chatImageWindowMargin,
    y: chatImageWindowMargin,
  };
}

export function moveChatImageWindowRect(startRect: ChatImageWindowRect, deltaX: number, deltaY: number): ChatImageWindowRect {
  return clampChatImageWindowRect({
    ...startRect,
    x: startRect.x + deltaX,
    y: startRect.y + deltaY,
  });
}

export function resizeChatImageWindowRect(
  startRect: ChatImageWindowRect,
  edge: ChatImageWindowResizeEdge,
  deltaX: number,
  deltaY: number,
): ChatImageWindowRect {
  const bounds = chatImageWindowMaximizedRect();
  const startRight = startRect.x + startRect.width;
  const startBottom = startRect.y + startRect.height;
  let nextX = startRect.x;
  let nextY = startRect.y;
  let nextWidth = startRect.width;
  let nextHeight = startRect.height;

  if (edge.includes("e")) {
    nextWidth = clamp(startRect.width + deltaX, chatImageWindowMinWidth, bounds.x + bounds.width - startRect.x);
  }
  if (edge.includes("s")) {
    nextHeight = clamp(startRect.height + deltaY, chatImageWindowMinHeight, bounds.y + bounds.height - startRect.y);
  }
  if (edge.includes("w")) {
    nextX = clamp(startRect.x + deltaX, bounds.x, startRight - chatImageWindowMinWidth);
    nextWidth = startRight - nextX;
  }
  if (edge.includes("n")) {
    nextY = clamp(startRect.y + deltaY, bounds.y, startBottom - chatImageWindowMinHeight);
    nextHeight = startBottom - nextY;
  }

  return clampChatImageWindowRect({
    height: nextHeight,
    width: nextWidth,
    x: nextX,
    y: nextY,
  });
}

export function clampChatImageWindowRect(rect: ChatImageWindowRect): ChatImageWindowRect {
  const bounds = chatImageWindowMaximizedRect();
  const width = clamp(rect.width, Math.min(chatImageWindowMinWidth, bounds.width), bounds.width);
  const height = clamp(rect.height, Math.min(chatImageWindowMinHeight, bounds.height), bounds.height);
  return {
    height,
    width,
    x: clamp(rect.x, bounds.x, bounds.x + bounds.width - width),
    y: clamp(rect.y, bounds.y, bounds.y + bounds.height - height),
  };
}

export function chatImageViewportContentSize(element: HTMLElement) {
  const style = window.getComputedStyle(element);
  const paddingX = cssPx(style.paddingLeft) + cssPx(style.paddingRight);
  const paddingY = cssPx(style.paddingTop) + cssPx(style.paddingBottom);
  return {
    height: Math.max(1, element.clientHeight - paddingY),
    width: Math.max(1, element.clientWidth - paddingX),
  };
}

export function isChatImageWindowInteractiveTarget(target: EventTarget | null) {
  return target instanceof HTMLElement && Boolean(target.closest("button, input, textarea, select, a, [data-drag-ignore='true']"));
}

export function isChatImageWindowMobileViewport() {
  return typeof window !== "undefined" && window.matchMedia(chatMobileViewportQuery).matches;
}

export function chatImageBaseNaturalScale(
  fitSize: { height: number; width: number } | null,
  naturalSize: { height: number; width: number } | null,
) {
  if (!fitSize || !naturalSize || naturalSize.width <= 0) return null;
  return fitSize.width / naturalSize.width;
}

export function chatImageViewerZoomMax(baseNaturalScale: number | null) {
  if (!baseNaturalScale || !Number.isFinite(baseNaturalScale) || baseNaturalScale <= 0) {
    return chatImageNaturalScaleMax;
  }
  return Math.max(1, chatImageNaturalScaleMax / baseNaturalScale);
}

export function chatImageNaturalScalePercent(value: number) {
  return Math.max(1, Math.round(value * 100));
}

export function clampChatImageZoom(value: number, maxZoom: number) {
  const safeMaxZoom = Number.isFinite(maxZoom) && maxZoom > 0 ? maxZoom : chatImageNaturalScaleMax;
  return Math.min(safeMaxZoom, Math.max(chatImageZoomMin, Math.round(value * 100) / 100));
}

export function isChatImageViewerShortcutEditableTarget(target: EventTarget | null) {
  return target instanceof HTMLElement && Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
}

export function clampPreviewIndex(index: number, lastIndex: number) {
  if (lastIndex <= 0) return 0;
  return Math.min(Math.max(Math.floor(index), 0), lastIndex);
}

function rotatedNaturalSize(size: { height: number; width: number }, rotation: number) {
  return rotation % 180 === 0 ? size : { height: size.width, width: size.height };
}

function guardedChatImageFitBounds(bounds: { height: number; width: number }) {
  return {
    height: Math.max(1, bounds.height - chatImageFitOverflowGuardPx),
    width: Math.max(1, bounds.width - chatImageFitOverflowGuardPx),
  };
}

function defaultChatImageWindowRect(
  naturalSize: { height: number; width: number } | null,
  hasThumbnails: boolean,
): ChatImageWindowRect {
  const bounds = chatImageWindowNormalBounds();
  if (!naturalSize) {
    return centeredChatImageWindowRect(bounds, {
      height: Math.min(bounds.height, Math.max(chatImageWindowMinHeight, chatImageWindowFallbackHeight)),
      width: Math.min(bounds.width, Math.max(chatImageWindowMinWidth, chatImageWindowFallbackWidth)),
    });
  }

  const chromeHeight = chatImageWindowChromeHeight + chatImageWindowBodyPaddingY + (hasThumbnails ? chatImageWindowThumbnailHeight : 0);
  const originalSizeWindow = {
    height: Math.round(naturalSize.height + chromeHeight),
    width: Math.round(naturalSize.width + chatImageWindowBodyPaddingX),
  };
  const fitsOriginalSize = originalSizeWindow.width <= bounds.width && originalSizeWindow.height <= bounds.height;
  const targetSize = fitsOriginalSize
    ? {
        height: clamp(originalSizeWindow.height, Math.min(chatImageWindowMinHeight, bounds.height), bounds.height),
        width: clamp(originalSizeWindow.width, Math.min(chatImageWindowMinWidth, bounds.width), bounds.width),
      }
    : {
        height: bounds.height,
        width: bounds.width,
      };
  return centeredChatImageWindowRect(bounds, targetSize);
}

function centeredChatImageWindowRect(bounds: ChatImageWindowRect, size: { height: number; width: number }): ChatImageWindowRect {
  return clampChatImageWindowRect({
    height: size.height,
    width: size.width,
    x: bounds.x + Math.max(0, Math.round((bounds.width - size.width) / 2)),
    y: bounds.y + Math.max(0, Math.round((bounds.height - size.height) / 2)),
  });
}

function chatImageWindowNormalBounds(): ChatImageWindowRect {
  if (typeof window === "undefined") {
    return { height: chatImageWindowFallbackHeight, width: chatImageWindowFallbackWidth, x: chatImageWindowMargin, y: chatImageWindowMargin };
  }
  const topbarHeight = readChatImageWindowCssPx("--orf-topbar-height");
  const y = Math.max(chatImageWindowMargin, topbarHeight + chatImageWindowNormalTopOffset);
  return {
    height: Math.max(chatImageWindowMinHeight, window.innerHeight - y - chatImageWindowMargin),
    width: Math.max(chatImageWindowMinWidth, window.innerWidth - chatImageWindowMargin * 2),
    x: chatImageWindowMargin,
    y,
  };
}

function readChatImageWindowCssPx(name: string) {
  if (typeof window === "undefined") return 0;
  const value = window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function cssPx(value: string) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function imageDimension(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function clamp(value: number, min: number, max: number) {
  return Math.min(Math.max(value, min), max);
}
