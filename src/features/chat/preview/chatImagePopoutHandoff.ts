import { getActiveAuthSessionSnapshot } from "../../../state/authSessionGuard";
import type { ChatAttachment } from "../../../types/orf";
import {
  createUserScopedPopoutId,
  listStorageEntries,
  parseUserScopedPopoutOwnerId,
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
  userId: string;
};

const chatImagePopoutPayloadMaxAgeMs = 12 * 60 * 60 * 1000;

export function openChatImagePopoutWindow(
  preview: ChatAttachmentImagePreviewState,
  userId?: string | null,
) {
  if (typeof window === "undefined" || isChatImageWindowMobileViewport()) return false;
  const ownerUserId = (userId ?? getActiveAuthSessionSnapshot().userId)?.trim() || null;
  if (!ownerUserId) return false;
  const payload = chatImagePopoutPayload(preview, ownerUserId);
  if (!payload) return false;
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const popoutId = createUserScopedPopoutId(ownerUserId, token);

  try {
    cleanupStaleChatImagePopoutPayloads(ownerUserId);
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
  const ownerUserId = parseUserScopedPopoutOwnerId(popoutId);
  if (!ownerUserId) {
    removeChatImagePopoutPayload(popoutId);
    return null;
  }
  const raw = readJsonStorage<unknown>("chatImagePopoutPayload", { suffix: popoutId });
  if (raw === null) return null;
  const payload = normalizeChatImagePopoutPayload(raw);
  if (
    !payload
    || payload.userId !== ownerUserId
    || Date.now() - payload.createdAt > chatImagePopoutPayloadMaxAgeMs
  ) {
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

function chatImagePopoutPayload(
  preview: ChatAttachmentImagePreviewState,
  userId: string,
): ChatImagePopoutPayload | null {
  const images = preview.images.map(normalizeChatImagePopoutAttachment).filter((image): image is ChatAttachment => Boolean(image));
  if (images.length === 0) return null;
  return {
    createdAt: Date.now(),
    currentIndex: clampPreviewIndex(preview.currentIndex, images.length - 1),
    images,
    userId,
  };
}

function normalizeChatImagePopoutPayload(value: unknown): ChatImagePopoutPayload | null {
  if (!value || typeof value !== "object") return null;
  const payload = value as Partial<ChatImagePopoutPayload>;
  const userId = safeChatImagePopoutText(payload.userId).trim();
  if (!userId) return null;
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
    userId,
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

function cleanupStaleChatImagePopoutPayloads(ownerUserId: string) {
  const now = Date.now();
  for (const entry of listStorageEntries("chatImagePopoutPayload")) {
    const entryOwner = parseUserScopedPopoutOwnerId(entry.suffix);
    if (entryOwner !== null && entryOwner !== ownerUserId) {
      continue;
    }
    if (!entry.value || entryOwner === null) {
      removeStorage("chatImagePopoutPayload", { suffix: entry.suffix });
      continue;
    }
    try {
      const payload = normalizeChatImagePopoutPayload(JSON.parse(entry.value));
      if (!payload || payload.userId !== ownerUserId || now - payload.createdAt > chatImagePopoutPayloadMaxAgeMs) {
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
