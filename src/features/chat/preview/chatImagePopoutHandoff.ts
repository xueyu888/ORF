import type { ChatAttachment } from "../../../types/orf";
import {
  listStorageEntries,
  readJsonStorage,
  removeStorage,
  writeJsonStorage,
} from "../../../utils/clientStorage";
import type { ChatAttachmentImagePreviewState } from "./chatAttachmentPreview";
import {
  chatImageWindowBodyPaddingX,
  chatImageWindowBodyPaddingY,
  chatImageWindowChromeHeight,
  chatImageWindowFallbackHeight,
  chatImageWindowFallbackWidth,
  chatImageWindowMinHeight,
  chatImageWindowMinWidth,
  chatImageWindowThumbnailHeight,
  clampPreviewIndex,
  isChatImageWindowMobileViewport,
} from "./chatImageViewportGeometry";

type ChatImagePopoutPayload = {
  createdAt: number;
  currentIndex: number;
  images: ChatAttachment[];
};

const chatImagePopoutPayloadMaxAgeMs = 12 * 60 * 60 * 1000;

export function openChatImagePopoutWindow(preview: ChatAttachmentImagePreviewState) {
  if (typeof window === "undefined" || isChatImageWindowMobileViewport()) return false;
  const payload = chatImagePopoutPayload(preview);
  if (!payload) return false;
  const popoutId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

  try {
    cleanupStaleChatImagePopoutPayloads();
    if (!writeJsonStorage("chatImagePopoutPayload", payload, { suffix: popoutId })) {
      return false;
    }
    const popout = window.open(
      `/chat/image-popout/${encodeURIComponent(popoutId)}`,
      chatImagePopoutWindowName(popoutId),
      chatImagePopoutWindowFeatures(payload),
    );
    if (!popout) {
      removeChatImagePopoutPayload(popoutId);
      return false;
    }
    popout.focus();
    return true;
  } catch {
    removeChatImagePopoutPayload(popoutId);
    return false;
  }
}

export function readChatImagePopoutPreview(popoutId?: string): ChatAttachmentImagePreviewState | null {
  if (!popoutId) return null;
  const raw = readJsonStorage<unknown>("chatImagePopoutPayload", { suffix: popoutId });
  if (raw === null) return null;
  const payload = normalizeChatImagePopoutPayload(raw);
  if (!payload || Date.now() - payload.createdAt > chatImagePopoutPayloadMaxAgeMs) {
    removeChatImagePopoutPayload(popoutId);
    return null;
  }
  return {
    kind: "image",
    currentIndex: payload.currentIndex,
    images: payload.images,
  };
}

export function removeChatImagePopoutPayload(popoutId: string) {
  removeStorage("chatImagePopoutPayload", { suffix: popoutId });
}

export function toggleBrowserPopoutMaximize() {
  try {
    const width = window.screen.availWidth || window.outerWidth;
    const height = window.screen.availHeight || window.outerHeight;
    window.moveTo(0, 0);
    window.resizeTo(width, height);
  } catch {
    // Browser popups may reject scripted maximize; native chrome remains available.
  }
}

function chatImagePopoutPayload(preview: ChatAttachmentImagePreviewState): ChatImagePopoutPayload | null {
  const images = preview.images.map(normalizeChatImagePopoutAttachment).filter((image): image is ChatAttachment => Boolean(image));
  if (images.length === 0) return null;
  return {
    createdAt: Date.now(),
    currentIndex: clampPreviewIndex(preview.currentIndex, images.length - 1),
    images,
  };
}

function normalizeChatImagePopoutPayload(value: unknown): ChatImagePopoutPayload | null {
  if (!value || typeof value !== "object") return null;
  const payload = value as Partial<ChatImagePopoutPayload>;
  const images = Array.isArray(payload.images)
    ? payload.images.map(normalizeChatImagePopoutAttachment).filter((image): image is ChatAttachment => Boolean(image))
    : [];
  if (images.length === 0) return null;
  const createdAt = typeof payload.createdAt === "number" && Number.isFinite(payload.createdAt)
    ? payload.createdAt
    : 0;
  return {
    createdAt,
    currentIndex: clampPreviewIndex(typeof payload.currentIndex === "number" ? payload.currentIndex : 0, images.length - 1),
    images,
  };
}

function normalizeChatImagePopoutAttachment(value: unknown): ChatAttachment | null {
  if (!value || typeof value !== "object") return null;
  const attachment = value as Partial<ChatAttachment>;
  const id = safeChatImagePopoutText(attachment.id);
  const fileName = safeChatImagePopoutText(attachment.fileName);
  const mimeType = safeChatImagePopoutText(attachment.mimeType);
  const contentUrl = safeChatImagePopoutText(attachment.contentUrl);
  if (!id || !fileName || !mimeType.startsWith("image/") || !contentUrl) return null;
  return {
    id,
    fileName,
    mimeType,
    contentUrl,
    createdAt: safeChatImagePopoutText(attachment.createdAt),
    fileSize: safeChatImagePopoutNumber(attachment.fileSize) ?? 0,
    height: safeChatImagePopoutNumber(attachment.height),
    previewKind: "image",
    width: safeChatImagePopoutNumber(attachment.width),
  };
}

function safeChatImagePopoutText(value: unknown) {
  return typeof value === "string" ? value : "";
}

function safeChatImagePopoutNumber(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function cleanupStaleChatImagePopoutPayloads() {
  const now = Date.now();
  for (const entry of listStorageEntries("chatImagePopoutPayload")) {
    if (!entry.value) {
      removeStorage("chatImagePopoutPayload", { suffix: entry.suffix });
      continue;
    }
    try {
      const payload = normalizeChatImagePopoutPayload(JSON.parse(entry.value));
      if (!payload || now - payload.createdAt > chatImagePopoutPayloadMaxAgeMs) {
        removeStorage("chatImagePopoutPayload", { suffix: entry.suffix });
      }
    } catch {
      removeStorage("chatImagePopoutPayload", { suffix: entry.suffix });
    }
  }
}

function chatImagePopoutWindowFeatures(payload: ChatImagePopoutPayload) {
  const image = payload.images[clampPreviewIndex(payload.currentIndex, payload.images.length - 1)];
  const hasThumbnails = payload.images.length > 1;
  const width = Math.max(
    chatImageWindowMinWidth,
    Math.round((image?.width ?? chatImageWindowFallbackWidth) + chatImageWindowBodyPaddingX),
  );
  const height = Math.max(
    chatImageWindowMinHeight,
    Math.round((image?.height ?? chatImageWindowFallbackHeight) + chatImageWindowChromeHeight + chatImageWindowBodyPaddingY + (hasThumbnails ? chatImageWindowThumbnailHeight : 0)),
  );
  return [
    "popup=yes",
    "resizable=yes",
    "scrollbars=no",
    `width=${width}`,
    `height=${height}`,
  ].join(",");
}

function chatImagePopoutWindowName(popoutId: string) {
  return `orf-chat-image-popout-${popoutId}`;
}
