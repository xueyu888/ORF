const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { app, nativeImage, Notification } = require("electron");
const { windowsNotificationToastXml } = require("../notification-renderer.cjs");

const PACKAGED_DESKTOP_ICON_PATH = path.resolve(__dirname, "..", "assets", "icon.png");
const REPO_ANDROID_LAUNCHER_ICON_PATH = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "android",
  "app",
  "src",
  "main",
  "res",
  "mipmap-xxxhdpi",
  "ic_launcher.png",
);
const MAX_SEEN_DESKTOP_TOAST_INTENTS = 128;
const MAX_NOTIFICATION_AVATAR_CACHE_FILES = 64;
const MAX_NOTIFICATION_AVATAR_DATA_URL_LENGTH = 1_000_000;
const DESKTOP_TOAST_ACTIVATION_PREFIX = "orf-desktop-toast";
const CHAT_NOTIFICATION_ACTIVATION_PREFIX = "orf-chat-notification";
const ATTENTION_NOTIFICATION_ACTIVATION_PREFIX = "orf-attention-notification";

function createToastService(deps) {
  let notificationAvatarFilePaths = [];
  const seenDesktopToastIntentIds = [];
  const seenDesktopToastIntentFingerprints = new Map();

  function resetNotificationAvatarCache() {
    const cacheDirectory = notificationAvatarCacheDirectory();
    try {
      fs.rmSync(cacheDirectory, { force: true, recursive: true });
      fs.mkdirSync(cacheDirectory, { mode: 0o700, recursive: true });
      notificationAvatarFilePaths = [];
    } catch {
      // Avatar cache is a best-effort presentation detail and must never block startup.
    }
  }

  function materializeNotificationAvatar(avatarDataUrl) {
    if (process.platform !== "win32") return null;
    const avatarBuffer = notificationAvatarPngBuffer(avatarDataUrl);
    if (!avatarBuffer) return null;
    const cacheDirectory = notificationAvatarCacheDirectory();
    const filePath = path.join(cacheDirectory, `${createHash("sha256").update(avatarBuffer).digest("hex")}.png`);
    try {
      fs.mkdirSync(cacheDirectory, { mode: 0o700, recursive: true });
      if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, avatarBuffer, { mode: 0o600 });
      notificationAvatarFilePaths = [
        ...notificationAvatarFilePaths.filter((candidate) => candidate !== filePath),
        filePath,
      ];
      while (notificationAvatarFilePaths.length > MAX_NOTIFICATION_AVATAR_CACHE_FILES) {
        const expiredPath = notificationAvatarFilePaths.shift();
        if (expiredPath) fs.rmSync(expiredPath, { force: true });
      }
      return pathToFileURL(filePath).toString();
    } catch {
      return null;
    }
  }

  function reserveDesktopToastIntent(payload) {
    const fingerprint = desktopToastIntentFingerprint(payload);
    const existingFingerprint = seenDesktopToastIntentFingerprints.get(payload.eventId);
    if (existingFingerprint === fingerprint) {
      return { status: "not_sent", reason: "duplicate_event" };
    }
    if (existingFingerprint) {
      console.warn("[ORF desktop] desktop toast event id conflict", {
        eventId: payload.eventId,
        source: payload.source,
      });
      return { status: "error", reason: "event_id_conflict" };
    }
    seenDesktopToastIntentFingerprints.set(payload.eventId, fingerprint);
    seenDesktopToastIntentIds.push(payload.eventId);
    while (seenDesktopToastIntentIds.length > MAX_SEEN_DESKTOP_TOAST_INTENTS) {
      const expiredId = seenDesktopToastIntentIds.shift();
      if (expiredId) seenDesktopToastIntentFingerprints.delete(expiredId);
    }
    return { status: "success" };
  }

  function showDesktopToastIntent(input, clientUrl) {
    const payload = desktopToastPayload(input, clientUrl);
    if (!payload) return { status: "not_sent", reason: "invalid_payload" };
    if (!Notification.isSupported()) return { status: "unsupported", reason: "notification_not_supported" };
    const reservation = reserveDesktopToastIntent(payload);
    if (reservation.status !== "success") return reservation;

    const notificationPayload = {
      ...payload,
      avatarImageUri: materializeNotificationAvatar(payload.avatarDataUrl),
    };
    try {
      const notification = new Notification(desktopToastNotificationOptions(notificationPayload));
      if (process.platform !== "win32" || typeof Notification.handleActivation !== "function") {
        notification.on("click", () => {
          deps.onActivateTarget(payload.targetPath);
        });
      }
      notification.show();
    } catch (error) {
      console.warn("[ORF desktop] failed to show desktop toast", { eventId: payload.eventId, error: String(error) });
      return { status: "error", reason: "notification_show_failed" };
    }

    if (deps.attentionLevelRank(payload.level) >= deps.attentionLevelRank("flash")) {
      deps.onRequestAttentionFlash();
    }
    return { status: "success" };
  }

  function registerNotificationActivationHandler() {
    if (process.platform === "win32" && typeof Notification.handleActivation === "function") {
      Notification.handleActivation((details) => {
        const targetPath = targetPathFromActivationArguments(details?.arguments);
        if (targetPath) deps.onActivateTarget(targetPath);
      });
    }
  }

  return {
    registerNotificationActivationHandler,
    resetNotificationAvatarCache,
    showDesktopToastIntent,
  };
}

function desktopToastPayload(input, clientUrl) {
  if (!input || typeof input !== "object") return null;
  const source = normalizeDesktopToastSource(input.source);
  const eventId = notificationText(input.eventId, 160);
  const title = notificationText(input.title, 120);
  const body = notificationText(input.body, 500);
  const targetPath = notificationText(input.targetPath, 500);
  if (!source || !eventId || !title || !body) return null;
  if (source === "chat" ? !isSafeChatTargetPath(targetPath) : !isSafeDesktopTargetPath(targetPath)) return null;

  const targetUrl = new URL(targetPath, clientUrl);
  if (targetUrl.origin !== clientUrl.origin) return null;

  return {
    avatarDataUrl: normalizeNotificationAvatarDataUrl(input.avatarDataUrl),
    body,
    duration: input.duration === "long" || input.duration === "short"
      ? input.duration
      : source === "chat" ? "short" : undefined,
    eventId,
    level: normalizeDesktopToastLevel(input.level),
    sender: normalizeNotificationSender(input.sender),
    source,
    targetPath: `${targetUrl.pathname}${targetUrl.search}${targetUrl.hash}`,
    title,
  };
}

function windowsDesktopToastXml(payload) {
  return windowsNotificationToastXml({
    activationArguments: desktopToastActivationArguments(payload.targetPath),
    avatarAlt: payload.sender?.name,
    avatarImageUri: payload.avatarImageUri,
    body: payload.body,
    duration: payload.duration,
    title: payload.title,
  });
}

function desktopToastNotificationOptions(payload) {
  if (process.platform === "win32") {
    return {
      toastXml: windowsDesktopToastXml(payload),
    };
  }
  return {
    title: payload.title,
    body: payload.body,
    icon: notificationIcon(payload.avatarDataUrl),
    silent: false,
  };
}

function desktopToastIntentFingerprint(payload) {
  return JSON.stringify({
    body: payload.body,
    duration: payload.duration ?? null,
    level: payload.level,
    senderName: payload.sender?.name ?? null,
    senderUserId: payload.sender?.userId ?? null,
    source: payload.source,
    targetPath: payload.targetPath,
    title: payload.title,
  });
}

function desktopToastActivationArguments(targetPath) {
  const params = new URLSearchParams();
  params.set("targetPath", targetPath);
  return `${DESKTOP_TOAST_ACTIVATION_PREFIX}?${params.toString()}`;
}

function desktopToastTargetPathFromActivationArguments(value) {
  if (typeof value !== "string") return null;
  const queryStart = value.indexOf("?");
  if (queryStart < 0 || value.slice(0, queryStart) !== DESKTOP_TOAST_ACTIVATION_PREFIX) return null;
  const params = new URLSearchParams(value.slice(queryStart + 1));
  const targetPath = params.get("targetPath");
  return isSafeDesktopTargetPath(targetPath) ? targetPath : null;
}

function attentionNotificationTargetPathFromActivationArguments(value) {
  if (typeof value !== "string") return null;
  const queryStart = value.indexOf("?");
  if (queryStart < 0 || value.slice(0, queryStart) !== ATTENTION_NOTIFICATION_ACTIVATION_PREFIX) return null;
  const queryParams = new URLSearchParams(value.slice(queryStart + 1));
  const targetPath = queryParams.get("targetPath");
  return isSafeDesktopTargetPath(targetPath) ? targetPath : null;
}

function chatNotificationTargetPathFromActivationArguments(value) {
  if (typeof value !== "string") return null;
  const queryStart = value.indexOf("?");
  if (queryStart < 0 || value.slice(0, queryStart) !== CHAT_NOTIFICATION_ACTIVATION_PREFIX) return null;
  const params = new URLSearchParams(value.slice(queryStart + 1));
  const targetPath = params.get("targetPath");
  return isSafeChatTargetPath(targetPath) ? targetPath : null;
}

function targetPathFromActivationArguments(value) {
  return desktopToastTargetPathFromActivationArguments(value)
    ?? attentionNotificationTargetPathFromActivationArguments(value)
    ?? chatNotificationTargetPathFromActivationArguments(value);
}

function normalizeDesktopToastSource(source) {
  return source === "chat" || source === "notification" || source === "worklog" ? source : null;
}

function normalizeDesktopToastLevel(level) {
  return level === "urgent" || level === "flash" ? level : "toast";
}

function isSafeDesktopTargetPath(targetPath) {
  return typeof targetPath === "string"
    && /^\/(?!\/)[\w\-./~%]*(?:\?[^#\s]*)?(?:#[^\s]*)?$/.test(targetPath)
    && !targetPath.startsWith("/api/")
    && !targetPath.startsWith("/auth");
}

function isSafeChatTargetPath(targetPath) {
  return typeof targetPath === "string" && /^\/chat(?:\/[^?#]+)?(?:\?[^#]*)?$/.test(targetPath);
}

function notificationText(value, limit) {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

function normalizeNotificationSender(input) {
  if (!input || typeof input !== "object") return undefined;
  const name = notificationText(input.name, 120);
  if (!name) return undefined;
  return {
    name,
    userId: notificationText(input.userId, 160) || null,
  };
}

function normalizeNotificationAvatarDataUrl(value) {
  return notificationAvatarPngBuffer(value) ? value : null;
}

function notificationAvatarPngBuffer(value) {
  if (typeof value !== "string" || value.length > MAX_NOTIFICATION_AVATAR_DATA_URL_LENGTH) return null;
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return null;
  const buffer = Buffer.from(match[1], "base64");
  if (buffer.length === 0 || buffer.length > 750_000) return null;
  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return buffer.subarray(0, pngSignature.length).equals(pngSignature) ? buffer : null;
}

function resolveDesktopIconPath() {
  if (fs.existsSync(PACKAGED_DESKTOP_ICON_PATH)) return PACKAGED_DESKTOP_ICON_PATH;
  if (fs.existsSync(REPO_ANDROID_LAUNCHER_ICON_PATH)) return REPO_ANDROID_LAUNCHER_ICON_PATH;
  return undefined;
}

function notificationIcon(avatarDataUrl) {
  const avatarBuffer = notificationAvatarPngBuffer(avatarDataUrl);
  if (!avatarBuffer) return resolveDesktopIconPath();
  const image = nativeImage.createFromBuffer(avatarBuffer);
  return image.isEmpty() ? resolveDesktopIconPath() : image;
}

function notificationAvatarCacheDirectory() {
  return path.join(app.getPath("temp"), "orf-notification-avatars");
}

module.exports = {
  attentionNotificationTargetPathFromActivationArguments,
  chatNotificationTargetPathFromActivationArguments,
  createToastService,
  desktopToastPayload,
  desktopToastTargetPathFromActivationArguments,
  isSafeChatTargetPath,
  isSafeDesktopTargetPath,
  notificationText,
  targetPathFromActivationArguments,
  windowsDesktopToastXml,
};
