const { app, dialog, Menu, nativeImage, Tray } = require("electron");
const { createDesktopShellIconRgba, createUnreadBadgeRgba } = require("../icon-renderer.cjs");
const { isSafeDesktopTargetPath, notificationText } = require("./toastService.cjs");

const DESKTOP_UNREAD_BADGE_LIMIT = 99;
const ORF_APP_NAME = "ORF";
const DESKTOP_ICON_BITMAP_SCALE = 4;
const DESKTOP_TASKBAR_ICON_BITMAP_SIZE = 32;
const DESKTOP_TRAY_ICON_BITMAP_SIZE = 16;
const DESKTOP_ATTENTION_FLASH_COOLDOWN_MS = 12000;
const DESKTOP_ATTENTION_ICON_FLASH_INTERVAL_MS = 700;

function createEmptyDesktopAttentionState() {
  return {
    badgeCount: 0,
    body: "",
    count: 0,
    latestEventId: null,
    latestTargetPath: null,
    level: "none",
    reason: null,
    title: "ORF",
  };
}

function attentionLevelRank(level) {
  switch (level) {
    case "urgent":
      return 4;
    case "flash":
      return 3;
    case "toast":
      return 2;
    case "badge":
      return 1;
    default:
      return 0;
  }
}

function normalizeDesktopUnreadInput(input) {
  const rawValue = typeof input === "number"
    ? input
    : input && typeof input === "object" && "count" in input
      ? input.count
      : 0;
  const count = Number(rawValue);
  if (!Number.isFinite(count)) return 0;
  return Math.max(0, Math.floor(count));
}

function desktopUnreadBadgeLabel(unreadCount) {
  return unreadCount > DESKTOP_UNREAD_BADGE_LIMIT ? `${DESKTOP_UNREAD_BADGE_LIMIT}+` : String(Math.max(0, unreadCount));
}

function unreadDescription(unreadCount) {
  return `${desktopUnreadBadgeLabel(unreadCount)} 条未读聊天消息`;
}

function desktopAttentionDescription(attentionState) {
  const badgeCount = normalizeDesktopUnreadInput(attentionState?.badgeCount ?? attentionState?.count);
  const workItemCount = normalizeDesktopUnreadInput(attentionState?.count);
  if (badgeCount <= 0) return "";
  if (workItemCount <= 0) return unreadDescription(badgeCount);
  const label = desktopUnreadBadgeLabel(workItemCount);
  if (attentionState?.level === "urgent") return `${label} 条强提醒待处理`;
  return `${label} 条待处理提醒`;
}

function normalizeDesktopAttentionLevel(level, count) {
  const validLevel = level === "urgent" || level === "flash" || level === "toast" || level === "badge" || level === "none"
    ? level
    : null;
  if (count <= 0) return "none";
  return validLevel && validLevel !== "none" ? validLevel : "badge";
}

function normalizeDesktopAttentionInput(input) {
  if (!input || typeof input !== "object") return createEmptyDesktopAttentionState();
  const legacyCount = normalizeDesktopUnreadInput(input);
  const badgeCount = normalizeDesktopUnreadInput(input.badgeCount ?? legacyCount);
  const count = normalizeDesktopUnreadInput(input.workItemCount ?? legacyCount);
  const level = normalizeDesktopAttentionLevel(input.level, badgeCount);
  return {
    badgeCount,
    body: notificationText(input.body, 500) || (badgeCount > 0 ? desktopAttentionDescription({ badgeCount, count, level }) : ""),
    count,
    latestEventId: notificationText(input.latestEventId, 160) || null,
    latestTargetPath: isSafeDesktopTargetPath(input.latestTargetPath) ? input.latestTargetPath : null,
    level,
    reason: notificationText(input.reason, 160) || null,
    title: notificationText(input.title, 120) || "ORF",
  };
}

function createNativeImageFromRgba(logicalSize, rgbaBuffer) {
  const physicalSize = logicalSize * DESKTOP_ICON_BITMAP_SCALE;
  const bitmap = Buffer.alloc(rgbaBuffer.length);
  for (let offset = 0; offset < rgbaBuffer.length; offset += 4) {
    bitmap[offset] = rgbaBuffer[offset + 2];
    bitmap[offset + 1] = rgbaBuffer[offset + 1];
    bitmap[offset + 2] = rgbaBuffer[offset];
    bitmap[offset + 3] = rgbaBuffer[offset + 3];
  }
  return nativeImage.createFromBitmap(bitmap, {
    height: physicalSize,
    scaleFactor: DESKTOP_ICON_BITMAP_SCALE,
    width: physicalSize,
  });
}

function createDesktopTaskbarOverlayIconImage(unreadCount) {
  return createNativeImageFromRgba(
    DESKTOP_TRAY_ICON_BITMAP_SIZE,
    createUnreadBadgeRgba(
      DESKTOP_TRAY_ICON_BITMAP_SIZE * DESKTOP_ICON_BITMAP_SCALE,
      DESKTOP_TRAY_ICON_BITMAP_SIZE * DESKTOP_ICON_BITMAP_SCALE,
      unreadCount,
    ),
  );
}

function createTrayAttention(deps) {
  let attentionIconFlashHighlighted = false;
  let attentionIconFlashTimer = null;
  let attentionState = createEmptyDesktopAttentionState();
  let lastAttentionFlashAt = 0;
  let tray = null;
  let unreadCount = 0;

  function desktopAttentionBadgeCount() {
    return normalizeDesktopUnreadInput(attentionState?.badgeCount ?? unreadCount);
  }

  function desktopAttentionWorkItemCount() {
    return normalizeDesktopUnreadInput(attentionState?.count);
  }

  function createDesktopShellIconImage(logicalSize, state, pulse) {
    return createNativeImageFromRgba(logicalSize, createDesktopShellIconRgba(
      logicalSize * DESKTOP_ICON_BITMAP_SCALE,
      logicalSize * DESKTOP_ICON_BITMAP_SCALE,
      {
        context: logicalSize === DESKTOP_TRAY_ICON_BITMAP_SIZE ? "tray" : "taskbar",
        pulse,
        state,
        unreadCount: desktopAttentionBadgeCount(),
      },
    ));
  }

  function createDesktopTrayIconImage(state, pulse) {
    const image = createDesktopShellIconImage(DESKTOP_TRAY_ICON_BITMAP_SIZE, state, pulse);
    image.setTemplateImage(false);
    return image;
  }

  function createDesktopTaskbarIconImage(state, pulse) {
    const baseState = state === "attention" && pulse ? "attention" : "normal";
    const image = createDesktopShellIconImage(DESKTOP_TASKBAR_ICON_BITMAP_SIZE, baseState, pulse);
    image.setTemplateImage(false);
    return image;
  }

  function shouldFlashDesktopAttentionIcons() {
    return process.platform === "win32"
      && desktopAttentionBadgeCount() > 0
      && attentionLevelRank(attentionState.level) >= attentionLevelRank("flash");
  }

  function desktopAttentionIconVisualState() {
    if (shouldFlashDesktopAttentionIcons()) return "attention";
    return desktopAttentionBadgeCount() > 0 ? "unread" : "normal";
  }

  function applyDesktopAttentionIconFrame() {
    const state = desktopAttentionIconVisualState();
    const pulse = state === "attention" && attentionIconFlashHighlighted;
    if (tray && !tray.isDestroyed()) {
      tray.setImage(createDesktopTrayIconImage(state, pulse));
    }
    const targetWindow = deps.getMainWindow();
    if (targetWindow && !targetWindow.isDestroyed()) {
      targetWindow.setIcon(createDesktopTaskbarIconImage(state, pulse));
    }
  }

  function stopDesktopAttentionIconFlash() {
    if (attentionIconFlashTimer) {
      clearInterval(attentionIconFlashTimer);
      attentionIconFlashTimer = null;
    }
    attentionIconFlashHighlighted = false;
  }

  function updateDesktopAttentionIconState() {
    if (!shouldFlashDesktopAttentionIcons()) {
      stopDesktopAttentionIconFlash();
      applyDesktopAttentionIconFrame();
      return;
    }
    if (attentionIconFlashTimer) return;
    attentionIconFlashHighlighted = false;
    applyDesktopAttentionIconFrame();
    attentionIconFlashTimer = setInterval(() => {
      attentionIconFlashHighlighted = !attentionIconFlashHighlighted;
      applyDesktopAttentionIconFrame();
    }, DESKTOP_ATTENTION_ICON_FLASH_INTERVAL_MS);
    if (typeof attentionIconFlashTimer.unref === "function") {
      attentionIconFlashTimer.unref();
    }
  }

  function requestDesktopAttention(targetWindow) {
    if (process.platform !== "win32") return;
    const windowToFlash = targetWindow && !targetWindow.isDestroyed() ? targetWindow : deps.getMainWindow();
    if (!windowToFlash || windowToFlash.isDestroyed() || windowToFlash.isFocused()) return;
    windowToFlash.flashFrame(true);
  }

  /**
   * @param {{ forceFlash?: boolean, attentionIncreased?: boolean, levelIncreased?: boolean }} [options]
   */
  function requestDesktopAttentionForState(options = {}) {
    if (attentionLevelRank(attentionState.level) < attentionLevelRank("flash")) return;
    const shouldFlash = options.forceFlash === true || options.attentionIncreased === true || options.levelIncreased === true;
    if (!shouldFlash) return;
    const now = Date.now();
    if (now - lastAttentionFlashAt < DESKTOP_ATTENTION_FLASH_COOLDOWN_MS) return;
    lastAttentionFlashAt = now;
    requestDesktopAttention();
  }

  function updateTrayUnreadState() {
    if (!tray || tray.isDestroyed()) return;
    const badgeCount = desktopAttentionBadgeCount();
    const workItemCount = desktopAttentionWorkItemCount();
    const launchAtLoginState = deps.getLaunchAtLoginState();
    const menuTemplate = [
      ...(workItemCount > 0 ? [{
        label: `打开待处理提醒（${desktopUnreadBadgeLabel(workItemCount)}）`,
        click: () => deps.showMainWindow(attentionState.latestTargetPath ?? "/chat/system/personalNotifications"),
      }] : []),
      {
        label: workItemCount <= 0 && badgeCount > 0 ? `打开聊天（${desktopUnreadBadgeLabel(badgeCount)}）` : "打开聊天",
        click: () => deps.showMainWindow("/chat"),
      },
      {
        label: "打开我的系统通知",
        click: () => deps.showMainWindow("/chat/system/personalNotifications"),
      },
      {
        label: "打开 ORF",
        click: () => deps.showMainWindow(),
      },
      {
        label: "刷新 ORF",
        click: () => {
          deps.reloadDesktopWindow(deps.showMainWindow(), { resetRecovery: true });
        },
      },
    ];
    if (launchAtLoginState.status === "success") {
      menuTemplate.push({
        checked: launchAtLoginState.data.enabled,
        click: (menuItem) => {
          const result = deps.setLaunchAtLoginEnabled(Boolean(menuItem.checked));
          if (result.status !== "success") {
            dialog.showErrorBox("开机自启设置失败", "请稍后在个人设置中重试。");
          }
        },
        label: "开机自启",
        type: "checkbox",
      });
    }
    menuTemplate.push(
      { type: "separator" },
      {
        label: "退出",
        click: () => {
          deps.onQuitRequested();
          app.quit();
        },
      },
    );
    tray.setToolTip(badgeCount > 0 ? `${ORF_APP_NAME} - ${desktopAttentionDescription(attentionState)}` : ORF_APP_NAME);
    tray.setContextMenu(Menu.buildFromTemplate(menuTemplate));
  }

  /**
   * @param {{ forceFlash?: boolean, attentionIncreased?: boolean, levelIncreased?: boolean }} [options]
   */
  function updateDesktopUnreadState(options = {}) {
    updateTrayUnreadState();
    updateDesktopAttentionIconState();
    const targetWindow = deps.getMainWindow();
    if (process.platform !== "win32" || !targetWindow || targetWindow.isDestroyed()) return;

    const attentionCount = desktopAttentionBadgeCount();
    targetWindow.setOverlayIcon(
      attentionCount > 0 ? createDesktopTaskbarOverlayIconImage(attentionCount) : null,
      attentionCount > 0 ? desktopAttentionDescription(attentionState) : "",
    );
    if (attentionCount > 0) {
      requestDesktopAttentionForState(options);
      return;
    }

    targetWindow.flashFrame(false);
  }

  function setDesktopAttentionState(input) {
    const previousState = attentionState;
    const nextState = normalizeDesktopAttentionInput(input);
    attentionState = nextState;
    unreadCount = nextState.badgeCount;
    updateDesktopUnreadState({
      attentionIncreased: nextState.count > previousState.count,
      levelIncreased: attentionLevelRank(nextState.level) > attentionLevelRank(previousState.level),
    });
    return attentionState;
  }

  function setDesktopUnreadCount(nextUnreadCount) {
    return setDesktopAttentionState({
      badgeCount: nextUnreadCount,
      body: nextUnreadCount > 0 ? unreadDescription(nextUnreadCount) : "",
      count: nextUnreadCount,
      latestEventId: nextUnreadCount > 0 ? "chat-unread" : null,
      latestTargetPath: nextUnreadCount > 0 ? "/chat" : null,
      level: nextUnreadCount > 0 ? "badge" : "none",
      reason: nextUnreadCount > 0 ? "chat.unread" : null,
      title: nextUnreadCount > 0 ? "聊天消息未读" : "ORF",
      workItemCount: 0,
    });
  }

  function createDesktopTray() {
    if (process.platform !== "win32" || tray) return;
    tray = new Tray(createDesktopTrayIconImage("normal", false));
    tray.on("click", () => deps.showMainWindow());
    tray.on("double-click", () => deps.showMainWindow("/chat"));
    updateDesktopUnreadState();
  }

  function destroyDesktopTray() {
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
    }
    tray = null;
  }

  function hasDesktopTray() {
    return Boolean(tray);
  }

  function getAttentionState() {
    return attentionState;
  }

  return {
    createDesktopTaskbarIconImage,
    createDesktopTray,
    createDesktopTrayIconImage,
    destroyDesktopTray,
    getAttentionState,
    hasDesktopTray,
    requestDesktopAttention,
    requestDesktopAttentionForState,
    setDesktopAttentionState,
    setDesktopUnreadCount,
    stopDesktopAttentionIconFlash,
    updateDesktopUnreadState,
    updateTrayUnreadState,
  };
}

module.exports = {
  attentionLevelRank,
  createDesktopTaskbarOverlayIconImage,
  createEmptyDesktopAttentionState,
  createTrayAttention,
  normalizeDesktopUnreadInput,
};
