const { app, Menu } = require("electron");
const {
  configureStableDesktopStoragePaths,
  createDesktopLifecycle,
  resolveClientUrl,
  shouldStartHidden,
} = require("./src/deepLinksAndLifecycle.cjs");
const { registerDesktopIpcHandlers } = require("./src/ipcRegistry.cjs");
const { createToastService } = require("./src/toastService.cjs");
const { attentionLevelRank, createTrayAttention } = require("./src/trayAttention.cjs");
const { createDesktopUpdater } = require("./src/updater.cjs");
const { createWindowManager } = require("./src/windowManager.cjs");

app.setName("ORF");
app.setAppUserModelId("org.duckdns.orfxueyu.orf");
configureStableDesktopStoragePaths();
Menu.setApplicationMenu(null);

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  let lifecycle;
  let trayAttention;
  let windowManager;

  lifecycle = createDesktopLifecycle({
    onLoginSettingsChanged: () => trayAttention.updateDesktopUnreadState(),
    showMainWindow: (targetPath) => windowManager.showMainWindow(targetPath),
  });

  trayAttention = createTrayAttention({
    getLaunchAtLoginState: () => lifecycle.desktopLaunchAtLoginState(),
    getMainWindow: () => windowManager.getMainWindow(),
    onQuitRequested: () => lifecycle.markQuitting(),
    reloadDesktopWindow: (targetWindow, options) => windowManager.reloadDesktopWindow(targetWindow, options),
    setLaunchAtLoginEnabled: (enabled) => lifecycle.setDesktopLaunchAtLoginEnabled(enabled),
    showMainWindow: (targetPath) => windowManager.showMainWindow(targetPath),
  });

  windowManager = createWindowManager({
    createTaskbarIcon: (state, pulse) => trayAttention.createDesktopTaskbarIconImage(state, pulse),
    isQuitting: () => lifecycle.isQuitting(),
    onUnreadStateSync: () => trayAttention.updateDesktopUnreadState(),
    resolveClientUrl,
    shouldKeepWindowInTray: () => process.platform === "win32" && trayAttention.hasDesktopTray() && !lifecycle.isQuitting(),
  });

  const toastService = createToastService({
    attentionLevelRank,
    onActivateTarget: (targetPath) => windowManager.showMainWindow(targetPath),
    onRequestAttentionFlash: () => trayAttention.requestDesktopAttentionForState({ forceFlash: true }),
  });

  const updater = createDesktopUpdater({
    onScheduleQuit: () => lifecycle.scheduleDesktopQuitForUpdate(),
  });

  app.on("second-instance", (_event, commandLine) => {
    lifecycle.showMainWindowFromLaunchArguments(commandLine);
  });

  app.on("before-quit", () => {
    lifecycle.markQuitting();
    trayAttention.stopDesktopAttentionIconFlash();
    trayAttention.destroyDesktopTray();
  });

  app.whenReady().then(() => {
    const clientUrl = resolveClientUrl();
    const startHidden = shouldStartHidden();
    windowManager.setClientUrl(clientUrl);
    toastService.resetNotificationAvatarCache();
    toastService.registerNotificationActivationHandler();
    registerDesktopIpcHandlers({
      clientUrl,
      lifecycle,
      toastService,
      trayAttention,
      updater,
      windowManager,
    });
    trayAttention.createDesktopTray();
    const mainWindow = windowManager.createMainWindow(clientUrl, { show: !startHidden });
    lifecycle.scheduleDesktopLaunchAtLoginPrompt(mainWindow);

    app.on("activate", () => {
      windowManager.showMainWindow();
    });
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !trayAttention.hasDesktopTray()) app.quit();
  });
}
