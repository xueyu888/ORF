const fs = require("node:fs");
const path = require("node:path");
const { app, BrowserWindow, nativeTheme, powerMonitor, screen, shell } = require("electron");
const { isSafeDesktopTargetPath } = require("./toastService.cjs");

const DESKTOP_PRELOAD_PATH = path.resolve(__dirname, "..", "preload.cjs");
const DESKTOP_SETTINGS_FILE_NAME = "desktop-settings.v1.json";
const MAX_PENDING_DESKTOP_TARGETS = 16;
const DESKTOP_RECOVERY_ROOT_CHECK_DELAY_MS = 4000;
const DESKTOP_RECOVERY_RELOAD_COOLDOWN_MS = 8000;
const DESKTOP_RECOVERY_STABLE_RESET_DELAY_MS = 30000;
const DESKTOP_RECOVERY_MAX_AUTOMATIC_RELOADS = 2;
const DESKTOP_WINDOW_BACKGROUND_COLORS = Object.freeze({
  dark: "#0e1115",
  light: "#e9edee",
});
const DESKTOP_WINDOW_BORDER_COLORS = Object.freeze({
  dark: "#26292e",
  light: "#cfd5d9",
});
const DESKTOP_MAIN_WINDOW_SIZE = Object.freeze({
  height: 900,
  minHeight: 680,
  minWidth: 820,
  width: 1360,
});
const CHAT_IMAGE_POPOUT_MINIMUM_SIZE = Object.freeze({
  height: 360,
  width: 520,
});
const DESKTOP_WORKBENCH_ZOOM_MIN = -2;
const DESKTOP_WORKBENCH_ZOOM_MAX = 4;
const DESKTOP_SYSTEM_IDLE_THRESHOLD_SECONDS = 10 * 60;
const DESKTOP_RECOVERY_CHECK_SCRIPT = `
(() => {
  const root = document.getElementById("root");
  return {
    href: window.location.href,
    rootChildCount: root ? root.childElementCount : -1
  };
})()
`;

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

function parseSafeUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

function isAllowedExternalUrl(rawUrl) {
  const parsed = parseSafeUrl(rawUrl);
  return Boolean(parsed && ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol));
}

function openAllowedExternalUrl(rawUrl) {
  if (!isAllowedExternalUrl(rawUrl)) return false;
  void shell.openExternal(rawUrl);
  return true;
}

function attachWindowNavigationGuards(targetWindow, targetClientUrl, { allowSameOriginPopouts = false, parentWindow = null } = {}) {
  targetWindow.webContents.setWindowOpenHandler(({ url }) => {
    const targetUrl = parseSafeUrl(url);
    if (!targetUrl) return { action: "deny" };
    if (targetUrl.origin === targetClientUrl.origin) {
      if (!allowSameOriginPopouts) {
        return { action: "deny" };
      }
      if (isChatImagePopoutUrl(targetUrl)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: chatImagePopoutBrowserWindowOptions(parentWindow ?? targetWindow),
        };
      }
      if (isDriveFilePreviewPopoutUrl(targetUrl)) {
        return {
          action: "allow",
          overrideBrowserWindowOptions: driveFilePreviewPopoutBrowserWindowOptions(),
        };
      }
      return { action: "allow" };
    }
    openAllowedExternalUrl(targetUrl.toString());
    return { action: "deny" };
  });

  targetWindow.webContents.on("will-navigate", (event, url) => {
    const targetUrl = parseSafeUrl(url);
    if (targetUrl && targetUrl.origin === targetClientUrl.origin) return;
    event.preventDefault();
    if (targetUrl) {
      openAllowedExternalUrl(targetUrl.toString());
    }
  });
}

function createWindowManager(deps) {
  let activeMainWindow = null;
  let clientUrl = null;
  const pendingDesktopTargetsByWebContents = new Map();
  const recoveryStateByWebContents = new Map();

  function setClientUrl(nextClientUrl) {
    clientUrl = nextClientUrl;
  }

  function getClientUrl() {
    return clientUrl;
  }

  function getMainWindow() {
    return activeMainWindow;
  }

  /**
   * @param {URL} targetClientUrl
   * @param {{ show?: boolean }} [options]
   */
  function createMainWindow(targetClientUrl, options = {}) {
    const appearanceMode = syncDesktopNativeTheme();
    const mainWindow = new BrowserWindow({
      ...DESKTOP_MAIN_WINDOW_SIZE,
      title: "ORF",
      icon: deps.createTaskbarIcon("normal", false),
      frame: false,
      ...desktopWindowAppearanceOptions(appearanceMode),
      autoHideMenuBar: true,
      show: false,
      webPreferences: desktopBrowserWindowWebPreferences(),
    });
    const webContentsId = mainWindow.webContents.id;
    clientUrl = targetClientUrl;
    activeMainWindow = mainWindow;
    recoveryStateByWebContents.set(webContentsId, createDesktopRecoveryState());

    attachWindowNavigationGuards(mainWindow, targetClientUrl, {
      allowSameOriginPopouts: true,
      parentWindow: mainWindow,
    });

    mainWindow.webContents.on("did-create-window", (childWindow, details) => {
      attachWindowNavigationGuards(childWindow, targetClientUrl, {
        allowSameOriginPopouts: false,
      });
      const childUrl = parseSafeUrl(details?.url);
      if (!childUrl) return;
      if (isChatImagePopoutUrl(childUrl)) {
        centerAndRevealChatImagePopoutWindow(childWindow, mainWindow);
        return;
      }
      if (isDriveFilePreviewPopoutUrl(childUrl)) {
        revealDesktopWindowWhenReady(childWindow);
      }
    });
    registerDesktopRecoveryHandlers(mainWindow, targetClientUrl);

    mainWindow.on("close", (event) => {
      if (!deps.shouldKeepWindowInTray()) return;
      event.preventDefault();
      mainWindow.hide();
      deps.onUnreadStateSync();
    });
    mainWindow.on("focus", () => {
      mainWindow.flashFrame(false);
      sendDesktopWindowState(mainWindow);
    });
    mainWindow.on("blur", () => sendDesktopWindowState(mainWindow));
    mainWindow.on("show", () => {
      deps.onUnreadStateSync();
      sendDesktopWindowState(mainWindow);
    });
    mainWindow.on("hide", () => sendDesktopWindowState(mainWindow));
    mainWindow.on("minimize", () => sendDesktopWindowState(mainWindow));
    mainWindow.on("restore", () => sendDesktopWindowState(mainWindow));
    mainWindow.on("maximize", () => sendDesktopWindowState(mainWindow));
    mainWindow.on("unmaximize", () => sendDesktopWindowState(mainWindow));
    mainWindow.on("enter-full-screen", () => sendDesktopWindowState(mainWindow));
    mainWindow.on("leave-full-screen", () => sendDesktopWindowState(mainWindow));
    mainWindow.on("closed", () => {
      pendingDesktopTargetsByWebContents.delete(webContentsId);
      clearDesktopRecoveryTimersByWebContentsId(webContentsId);
      recoveryStateByWebContents.delete(webContentsId);
      if (activeMainWindow === mainWindow) {
        activeMainWindow = null;
      }
    });

    if (options.show !== false) {
      mainWindow.once("ready-to-show", () => revealDesktopWindow(mainWindow));
    }

    void mainWindow.loadURL(targetClientUrl.toString());
    deps.onUnreadStateSync();
    return mainWindow;
  }

  function showMainWindow(targetPath) {
    const resolvedClientUrl = clientUrl ?? deps.resolveClientUrl();
    clientUrl = resolvedClientUrl;
    const currentWindow = activeMainWindow;
    const targetWindow = currentWindow && !currentWindow.isDestroyed()
      ? currentWindow
      : createMainWindow(resolvedClientUrl, { show: false });
    revealDesktopWindowWhenReady(targetWindow);
    if (isSafeDesktopTargetPath(targetPath)) {
      openDesktopTargetInWindow(targetWindow, targetPath);
    }
    return targetWindow;
  }

  function openDesktopTargetInWindow(targetWindow, targetPath) {
    enqueueDesktopTarget(targetWindow, targetPath);
    const sendOpenTarget = () => {
      if (!targetWindow.isDestroyed()) {
        targetWindow.webContents.send("orf:desktop-shell:open-pending");
      }
    };
    if (targetWindow.webContents.isLoading()) {
      targetWindow.webContents.once("did-finish-load", sendOpenTarget);
      return;
    }
    sendOpenTarget();
  }

  function enqueueDesktopTarget(targetWindow, targetPath) {
    if (!isSafeDesktopTargetPath(targetPath) || targetWindow.isDestroyed()) return;
    const webContentsId = targetWindow.webContents.id;
    const pendingTargets = pendingDesktopTargetsByWebContents.get(webContentsId) ?? [];
    pendingTargets.push(targetPath);
    pendingDesktopTargetsByWebContents.set(
      webContentsId,
      pendingTargets.slice(-MAX_PENDING_DESKTOP_TARGETS),
    );
  }

  function consumePendingDesktopTarget(webContents) {
    if (!webContents || webContents.isDestroyed()) return null;
    const webContentsId = webContents.id;
    const pendingTargets = pendingDesktopTargetsByWebContents.get(webContentsId) ?? [];
    const targetPath = pendingTargets.shift() ?? null;
    if (pendingTargets.length > 0) {
      pendingDesktopTargetsByWebContents.set(webContentsId, pendingTargets);
    } else {
      pendingDesktopTargetsByWebContents.delete(webContentsId);
    }
    return isSafeDesktopTargetPath(targetPath) ? targetPath : null;
  }

  function registerDesktopRecoveryHandlers(targetWindow, targetClientUrl) {
    targetWindow.webContents.on("before-input-event", (event, input) => {
      if (isDesktopReloadShortcut(input)) {
        event.preventDefault();
        reloadDesktopWindow(targetWindow, { resetRecovery: true });
      }
    });

    targetWindow.webContents.on("did-start-loading", () => {
      clearDesktopRecoveryCheck(targetWindow);
    });

    targetWindow.webContents.on("did-finish-load", () => {
      scheduleDesktopRootCheck(targetWindow, targetClientUrl);
    });

    targetWindow.webContents.on("did-fail-load", (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
      if (isMainFrame === false) return;
      scheduleDesktopRecoveryReload(targetWindow, `main-frame-load-failed:${errorCode}`);
    });

    targetWindow.webContents.on("render-process-gone", (_event, details) => {
      scheduleDesktopRecoveryReload(targetWindow, `renderer-gone:${details?.reason ?? "unknown"}`);
    });

    targetWindow.webContents.on("console-message", (_event, _level, message) => {
      if (!isRecoverableDesktopConsoleMessage(message)) return;
      scheduleDesktopRecoveryReload(targetWindow, "asset-load-failed");
    });
  }

  function getDesktopRecoveryState(targetWindow) {
    if (!targetWindow || targetWindow.isDestroyed()) return null;
    const webContentsId = targetWindow.webContents.id;
    let recoveryState = recoveryStateByWebContents.get(webContentsId);
    if (!recoveryState) {
      recoveryState = createDesktopRecoveryState();
      recoveryStateByWebContents.set(webContentsId, recoveryState);
    }
    return recoveryState;
  }

  function clearDesktopRecoveryCheck(targetWindow) {
    const recoveryState = getDesktopRecoveryState(targetWindow);
    if (!recoveryState || !recoveryState.checkTimer) return;
    clearTimeout(recoveryState.checkTimer);
    recoveryState.checkTimer = null;
  }

  function clearDesktopRecoveryTimers(targetWindow) {
    clearDesktopRecoveryStateTimers(getDesktopRecoveryState(targetWindow));
  }

  function clearDesktopRecoveryTimersByWebContentsId(webContentsId) {
    clearDesktopRecoveryStateTimers(recoveryStateByWebContents.get(webContentsId) ?? null);
  }

  function scheduleDesktopRootCheck(targetWindow, targetClientUrl) {
    if (!targetWindow || targetWindow.isDestroyed() || deps.isQuitting()) return;
    const recoveryState = getDesktopRecoveryState(targetWindow);
    if (!recoveryState) return;
    clearDesktopRecoveryCheck(targetWindow);
    recoveryState.checkTimer = setTimeout(() => {
      recoveryState.checkTimer = null;
      void checkDesktopRootRendered(targetWindow, targetClientUrl);
    }, DESKTOP_RECOVERY_ROOT_CHECK_DELAY_MS);
  }

  async function checkDesktopRootRendered(targetWindow, targetClientUrl) {
    if (!targetWindow || targetWindow.isDestroyed() || deps.isQuitting()) return;
    if (!isClientWindowUrl(targetWindow.webContents.getURL(), targetClientUrl)) return;

    let result = null;
    try {
      result = await targetWindow.webContents.executeJavaScript(DESKTOP_RECOVERY_CHECK_SCRIPT, true);
    } catch {
      scheduleDesktopRecoveryReload(targetWindow, "root-check-failed");
      return;
    }

    if (!result || !isClientWindowUrl(result.href, targetClientUrl)) return;
    if (typeof result.rootChildCount === "number" && result.rootChildCount > 0) {
      scheduleDesktopRecoveryStableReset(targetWindow);
      return;
    }
    scheduleDesktopRecoveryReload(targetWindow, "root-not-mounted");
  }

  function scheduleDesktopRecoveryStableReset(targetWindow) {
    const recoveryState = getDesktopRecoveryState(targetWindow);
    if (!recoveryState) return;
    if (recoveryState.automaticReloadCount <= 0) return;
    if (recoveryState.stableTimer) clearTimeout(recoveryState.stableTimer);
    recoveryState.stableTimer = setTimeout(() => {
      recoveryState.stableTimer = null;
      recoveryState.automaticReloadCount = 0;
    }, DESKTOP_RECOVERY_STABLE_RESET_DELAY_MS);
  }

  function scheduleDesktopRecoveryReload(targetWindow, reason) {
    if (!targetWindow || targetWindow.isDestroyed() || deps.isQuitting()) return;
    const recoveryState = getDesktopRecoveryState(targetWindow);
    if (!recoveryState || recoveryState.recoveryTimer) return;
    if (recoveryState.stableTimer) {
      clearTimeout(recoveryState.stableTimer);
      recoveryState.stableTimer = null;
    }

    if (recoveryState.automaticReloadCount >= DESKTOP_RECOVERY_MAX_AUTOMATIC_RELOADS) {
      showDesktopRecoveryFallback(targetWindow, reason);
      return;
    }

    const delay = Math.max(0, DESKTOP_RECOVERY_RELOAD_COOLDOWN_MS - (Date.now() - recoveryState.lastReloadAt));
    recoveryState.recoveryTimer = setTimeout(() => {
      recoveryState.recoveryTimer = null;
      if (!targetWindow || targetWindow.isDestroyed() || deps.isQuitting()) return;
      recoveryState.automaticReloadCount += 1;
      reloadDesktopWindow(targetWindow, { resetRecovery: false });
    }, delay);
  }

  /**
   * @param {import("electron").BrowserWindow | null} targetWindow
   * @param {{ resetRecovery?: boolean }} [options]
   */
  function reloadDesktopWindow(targetWindow, options = {}) {
    if (!targetWindow || targetWindow.isDestroyed()) return;
    const recoveryState = getDesktopRecoveryState(targetWindow);
    if (recoveryState) {
      if (options.resetRecovery) recoveryState.automaticReloadCount = 0;
      if (recoveryState.stableTimer) {
        clearTimeout(recoveryState.stableTimer);
        recoveryState.stableTimer = null;
      }
      recoveryState.lastReloadAt = Date.now();
    }
    clearDesktopRecoveryTimers(targetWindow);

    const resolvedClientUrl = clientUrl ?? deps.resolveClientUrl();
    clientUrl = resolvedClientUrl;
    targetWindow.show();
    targetWindow.focus();

    if (isClientWindowUrl(targetWindow.webContents.getURL(), resolvedClientUrl)) {
      targetWindow.webContents.reloadIgnoringCache();
      return;
    }
    void targetWindow.loadURL(resolvedClientUrl.toString());
  }

  function showDesktopRecoveryFallback(targetWindow, reason) {
    if (!targetWindow || targetWindow.isDestroyed() || deps.isQuitting()) return;
    clearDesktopRecoveryTimers(targetWindow);
    const resolvedClientUrl = clientUrl ?? deps.resolveClientUrl();
    clientUrl = resolvedClientUrl;
    const fallbackHtml = [
      "<!doctype html>",
      '<html lang="zh-CN">',
      "<head>",
      '<meta charset="utf-8">',
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
      "<title>ORF 加载失败</title>",
      "<style>",
      "body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f6f8fb;color:#172033;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}",
      "main{width:min(520px,calc(100vw - 48px));border:1px solid #d7dee9;background:#fff;border-radius:8px;padding:28px;box-shadow:0 18px 50px rgba(23,32,51,.12)}",
      "h1{margin:0 0 12px;font-size:22px;line-height:1.3}",
      "p{margin:10px 0 0;font-size:14px;line-height:1.7;color:#526078}",
      "a{display:inline-flex;align-items:center;justify-content:center;margin-top:18px;min-height:38px;padding:0 16px;border-radius:6px;background:#1f6feb;color:#fff;text-decoration:none;font-size:14px;font-weight:600}",
      "code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;color:#6b7280}",
      "</style>",
      "</head>",
      "<body>",
      "<main>",
      "<h1>ORF 页面加载失败</h1>",
      "<p>客户端已经尝试自动恢复，但当前页面仍然没有成功加载。请从托盘菜单选择“刷新 ORF”，或按 Ctrl+R / F5 重新加载。</p>",
      "<p>如果刷新后仍然失败，请安装最新版本客户端。</p>",
      `<a href="${escapeHtmlAttribute(resolvedClientUrl.toString())}">重新加载 ORF</a>`,
      `<p><code>${escapeHtmlText(reason)}</code></p>`,
      "</main>",
      "</body>",
      "</html>",
    ].join("");
    void targetWindow.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fallbackHtml)}`);
  }

  return {
    consumePendingDesktopTarget,
    createMainWindow,
    getClientUrl,
    getMainWindow,
    openDesktopTargetInWindow,
    reloadDesktopWindow,
    setClientUrl,
    showMainWindow,
  };
}

function desktopBrowserWindowWebPreferences() {
  return {
    contextIsolation: true,
    nodeIntegration: false,
    preload: DESKTOP_PRELOAD_PATH,
    sandbox: true,
  };
}

function isChatImagePopoutUrl(url) {
  return url.pathname.startsWith("/chat/image-popout/");
}

function isDriveFilePreviewPopoutUrl(url) {
  return url.pathname.startsWith("/drive/file-preview-popout/");
}

function chatImagePopoutBrowserWindowOptions(parentWindow) {
  return {
    autoHideMenuBar: true,
    ...desktopWindowAppearanceOptions(),
    frame: false,
    minHeight: CHAT_IMAGE_POPOUT_MINIMUM_SIZE.height,
    minWidth: CHAT_IMAGE_POPOUT_MINIMUM_SIZE.width,
    parent: parentWindow,
    resizable: true,
    show: false,
    title: "ORF 图片窗口",
    webPreferences: desktopBrowserWindowWebPreferences(),
  };
}

function centerAndRevealChatImagePopoutWindow(popoutWindow, parentWindow) {
  if (popoutWindow.isDestroyed() || parentWindow.isDestroyed()) return;

  const parentBounds = parentWindow.getBounds();
  const workArea = screen.getDisplayMatching(parentBounds).workArea;
  const [requestedWidth, requestedHeight] = popoutWindow.getSize();
  const width = clampWindowDimension(requestedWidth, CHAT_IMAGE_POPOUT_MINIMUM_SIZE.width, workArea.width);
  const height = clampWindowDimension(requestedHeight, CHAT_IMAGE_POPOUT_MINIMUM_SIZE.height, workArea.height);
  popoutWindow.setBounds({
    height,
    width,
    x: workArea.x + Math.round((workArea.width - width) / 2),
    y: workArea.y + Math.round((workArea.height - height) / 2),
  });

  popoutWindow.once("ready-to-show", () => {
    if (popoutWindow.isDestroyed()) return;
    if (popoutWindow.isMinimized()) popoutWindow.restore();
    popoutWindow.show();
    popoutWindow.focus();
  });
}

function revealDesktopWindow(targetWindow) {
  if (targetWindow.isDestroyed()) return;
  if (targetWindow.isMinimized()) targetWindow.restore();
  targetWindow.show();
  targetWindow.focus();
}

function revealDesktopWindowWhenReady(targetWindow) {
  if (targetWindow.isDestroyed()) return;
  if (targetWindow.webContents.isLoadingMainFrame()) {
    targetWindow.once("ready-to-show", () => revealDesktopWindow(targetWindow));
    return;
  }
  revealDesktopWindow(targetWindow);
}

function clampWindowDimension(value, minimum, available) {
  const maximum = Math.max(1, available);
  const effectiveMinimum = Math.min(minimum, maximum);
  return Math.min(Math.max(Math.round(value), effectiveMinimum), maximum);
}

function driveFilePreviewPopoutBrowserWindowOptions() {
  return {
    autoHideMenuBar: true,
    ...desktopWindowAppearanceOptions(),
    frame: false,
    height: 820,
    minHeight: 640,
    minWidth: 900,
    resizable: true,
    show: false,
    title: "ORF 文件预览",
    width: 1180,
    webPreferences: desktopBrowserWindowWebPreferences(),
  };
}

function desktopSettingsFilePath() {
  return path.join(app.getPath("userData"), DESKTOP_SETTINGS_FILE_NAME);
}

function readDesktopSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(desktopSettingsFilePath(), "utf8"));
    return {
      appearanceMode: normalizeDesktopAppearanceMode(parsed?.appearanceMode) ?? "light",
      launchAtLoginPromptSeen: parsed?.launchAtLoginPromptSeen === true,
    };
  } catch {
    return { appearanceMode: "light", launchAtLoginPromptSeen: false };
  }
}

function updateDesktopSettings(patch) {
  const nextSettings = {
    ...readDesktopSettings(),
    ...patch,
  };
  const filePath = desktopSettingsFilePath();
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify({
    appearanceMode: normalizeDesktopAppearanceMode(nextSettings.appearanceMode) ?? "light",
    launchAtLoginPromptSeen: nextSettings.launchAtLoginPromptSeen === true,
  }, null, 2)}\n`);
}

function normalizeDesktopAppearanceMode(input) {
  return input === "dark" || input === "light" ? input : null;
}

function desktopWindowBackgroundColor(appearanceMode = readDesktopSettings().appearanceMode) {
  const normalizedMode = normalizeDesktopAppearanceMode(appearanceMode) ?? "light";
  return DESKTOP_WINDOW_BACKGROUND_COLORS[normalizedMode];
}

function desktopWindowBorderColor(appearanceMode = readDesktopSettings().appearanceMode) {
  const normalizedMode = normalizeDesktopAppearanceMode(appearanceMode) ?? "light";
  return DESKTOP_WINDOW_BORDER_COLORS[normalizedMode];
}

function desktopWindowAppearanceOptions(appearanceMode = readDesktopSettings().appearanceMode) {
  const normalizedMode = normalizeDesktopAppearanceMode(appearanceMode) ?? "light";
  const options = {
    backgroundColor: DESKTOP_WINDOW_BACKGROUND_COLORS[normalizedMode],
  };
  if (process.platform === "win32") {
    options.accentColor = DESKTOP_WINDOW_BORDER_COLORS[normalizedMode];
  }
  return options;
}

function syncDesktopNativeTheme(appearanceMode = readDesktopSettings().appearanceMode) {
  const normalizedMode = normalizeDesktopAppearanceMode(appearanceMode) ?? "light";
  if (nativeTheme && typeof nativeTheme === "object") {
    nativeTheme.themeSource = normalizedMode;
  }
  return normalizedMode;
}

function setDesktopAppearanceMode(input) {
  const appearanceMode = normalizeDesktopAppearanceMode(input?.appearanceMode);
  if (!appearanceMode) return { status: "error", reason: "invalid_appearance_mode" };
  updateDesktopSettings({ appearanceMode });
  syncDesktopNativeTheme(appearanceMode);
  const backgroundColor = desktopWindowBackgroundColor(appearanceMode);
  const borderColor = desktopWindowBorderColor(appearanceMode);
  for (const desktopWindow of BrowserWindow.getAllWindows()) {
    if (desktopWindow.isDestroyed()) continue;
    desktopWindow.setBackgroundColor(backgroundColor);
    if (process.platform === "win32" && typeof desktopWindow.setAccentColor === "function") {
      desktopWindow.setAccentColor(borderColor);
    }
  }
  return { status: "success", data: { appearanceMode, backgroundColor, borderColor } };
}

function createDesktopRecoveryState() {
  return {
    automaticReloadCount: 0,
    checkTimer: null,
    recoveryTimer: null,
    stableTimer: null,
    lastReloadAt: 0,
  };
}

function clearDesktopRecoveryStateTimers(recoveryState) {
  if (!recoveryState) return;
  if (recoveryState.checkTimer) {
    clearTimeout(recoveryState.checkTimer);
    recoveryState.checkTimer = null;
  }
  if (recoveryState.recoveryTimer) {
    clearTimeout(recoveryState.recoveryTimer);
    recoveryState.recoveryTimer = null;
  }
  if (recoveryState.stableTimer) {
    clearTimeout(recoveryState.stableTimer);
    recoveryState.stableTimer = null;
  }
}

function isDesktopReloadShortcut(input) {
  if (!input || input.type !== "keyDown") return false;
  const key = typeof input.key === "string" ? input.key.toLowerCase() : "";
  return key === "f5" || ((input.control || input.meta) && key === "r");
}

function isRecoverableDesktopConsoleMessage(message) {
  if (typeof message !== "string") return false;
  return /Failed to fetch dynamically imported module/i.test(message)
    || /Failed to load module script/i.test(message)
    || /Loading chunk .* failed/i.test(message)
    || /\/assets\/.*\b404\b/i.test(message);
}

function normalizeDesktopWorkbenchZoomLevel(input) {
  const numeric = Number(input);
  if (!Number.isFinite(numeric)) return null;
  const clamped = Math.max(DESKTOP_WORKBENCH_ZOOM_MIN, Math.min(DESKTOP_WORKBENCH_ZOOM_MAX, numeric));
  return Math.round(clamped * 4) / 4;
}

function desktopWindowState(targetWindow) {
  return {
    isFocused: targetWindow.isFocused(),
    isFullScreen: targetWindow.isFullScreen(),
    isMaximized: targetWindow.isMaximized(),
    isMinimized: targetWindow.isMinimized(),
    isVisible: targetWindow.isVisible(),
  };
}

function desktopSystemIdleSnapshot() {
  try {
    return {
      idleSeconds: Math.max(0, powerMonitor.getSystemIdleTime()),
      state: powerMonitor.getSystemIdleState(DESKTOP_SYSTEM_IDLE_THRESHOLD_SECONDS),
      supported: true,
    };
  } catch {
    return {
      idleSeconds: null,
      state: "unknown",
      supported: false,
    };
  }
}

function sendDesktopWindowState(targetWindow) {
  if (targetWindow.isDestroyed()) return;
  targetWindow.webContents.send("orf:desktop-shell:window-state", desktopWindowState(targetWindow));
}

function isClientWindowUrl(value, clientUrl) {
  if (typeof value !== "string" || !value) return false;
  try {
    return new URL(value).origin === clientUrl.origin;
  } catch {
    return false;
  }
}

function isTrustedDesktopIpcSender(event, clientUrl) {
  const frameUrl = typeof event.senderFrame?.url === "string" ? event.senderFrame.url : "";
  return isClientWindowUrl(frameUrl, clientUrl) || isClientWindowUrl(event.sender?.getURL?.(), clientUrl);
}

function escapeHtmlText(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttribute(value) {
  return escapeHtmlText(value)
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

module.exports = {
  createWindowManager,
  desktopSystemIdleSnapshot,
  desktopWindowAppearanceOptions,
  desktopWindowBackgroundColor,
  desktopWindowBorderColor,
  desktopWindowState,
  driveFilePreviewPopoutBrowserWindowOptions,
  isAllowedExternalUrl,
  isClientWindowUrl,
  isTrustedDesktopIpcSender,
  normalizeDesktopWorkbenchZoomLevel,
  parseSafeUrl,
  readDesktopSettings,
  revealDesktopWindow,
  revealDesktopWindowWhenReady,
  setDesktopAppearanceMode,
  syncDesktopNativeTheme,
  updateDesktopSettings,
};
