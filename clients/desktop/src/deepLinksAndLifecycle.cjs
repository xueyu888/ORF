const path = require("node:path");
const { app, dialog } = require("electron");
const { targetPathFromActivationArguments } = require("./toastService.cjs");
const { readDesktopSettings, updateDesktopSettings } = require("./windowManager.cjs");

const DEFAULT_ORF_CLIENT_URL = "https://orf-xueyu.duckdns.org:8443/";
const ORF_APP_NAME = "ORF";
const DESKTOP_STABLE_DATA_DIR_NAME = "ORF";
const DESKTOP_LAUNCH_AT_LOGIN_ARG = "--orf-start-hidden";
const DESKTOP_LAUNCH_AT_LOGIN_PROMPT_DELAY_MS = 1200;

function configureStableDesktopStoragePaths() {
  const defaultUserDataPath = app.getPath("userData");
  const defaultSessionDataPath = app.getPath("sessionData");
  const stableDataPath = path.join(app.getPath("appData"), DESKTOP_STABLE_DATA_DIR_NAME);

  app.setPath("userData", stableDataPath);
  app.setPath("sessionData", stableDataPath);
  const storagePaths = {
    defaultSessionDataPath,
    defaultUserDataPath,
    sessionDataPath: stableDataPath,
    userDataPath: stableDataPath,
  };

  console.info("[ORF desktop] stable storage paths configured", storagePaths);
  return storagePaths;
}

function resolveClientUrl() {
  const rawUrl = process.env.ORF_CLIENT_URL || process.env.ORF_APP_URL || DEFAULT_ORF_CLIENT_URL;
  const clientUrl = new URL(rawUrl);
  if (clientUrl.protocol !== "https:" && clientUrl.hostname !== "localhost" && clientUrl.hostname !== "127.0.0.1") {
    throw new Error("ORF desktop client requires HTTPS unless it targets localhost.");
  }
  return clientUrl;
}

function shouldStartHidden() {
  return process.platform === "win32" && process.argv.includes(DESKTOP_LAUNCH_AT_LOGIN_ARG);
}

function isHiddenDesktopLaunch(commandLine) {
  return Array.isArray(commandLine) && commandLine.includes(DESKTOP_LAUNCH_AT_LOGIN_ARG);
}

function desktopTargetPathFromLaunchArguments(commandLine) {
  if (!Array.isArray(commandLine)) return null;
  for (const value of commandLine) {
    const targetPath = targetPathFromActivationArguments(value);
    if (targetPath) return targetPath;
  }
  return null;
}

function desktopLaunchAtLoginUnsupportedReason() {
  if (process.platform !== "win32") return "unsupported_platform";
  if (!app.isPackaged) return "desktop_client_not_installed";
  return null;
}

function desktopLaunchAtLoginSettingsOptions() {
  return {
    args: [DESKTOP_LAUNCH_AT_LOGIN_ARG],
    name: ORF_APP_NAME,
    path: process.execPath,
  };
}

function createDesktopLifecycle(deps) {
  let quitting = false;

  function isQuitting() {
    return quitting;
  }

  function markQuitting() {
    quitting = true;
  }

  function scheduleDesktopQuitForUpdate() {
    quitting = true;
    const timer = setTimeout(() => app.quit(), 650);
    if (typeof timer.unref === "function") timer.unref();
  }

  function showMainWindowFromLaunchArguments(commandLine) {
    const targetPath = desktopTargetPathFromLaunchArguments(commandLine);
    if (targetPath) {
      deps.showMainWindow(targetPath);
      return;
    }

    if (isHiddenDesktopLaunch(commandLine)) return;
    deps.showMainWindow();
  }

  function desktopLaunchAtLoginState() {
    const unsupportedReason = desktopLaunchAtLoginUnsupportedReason();
    if (unsupportedReason) return { status: "unsupported", reason: unsupportedReason };

    try {
      const settings = app.getLoginItemSettings(desktopLaunchAtLoginSettingsOptions());
      return {
        status: "success",
        data: {
          enabled: Boolean(settings.openAtLogin && settings.executableWillLaunchAtLogin !== false),
          promptSeen: readDesktopSettings().launchAtLoginPromptSeen,
          supported: true,
        },
      };
    } catch {
      return { status: "error", reason: "login_item_read_failed" };
    }
  }

  /**
   * @param {boolean} enabled
   * @param {{ markPromptSeen?: boolean }} [options]
   */
  function setDesktopLaunchAtLoginEnabled(enabled, options = {}) {
    const unsupportedReason = desktopLaunchAtLoginUnsupportedReason();
    if (unsupportedReason) return { status: "unsupported", reason: unsupportedReason };

    try {
      app.setLoginItemSettings({
        ...desktopLaunchAtLoginSettingsOptions(),
        enabled,
        openAtLogin: enabled,
      });
      if (options.markPromptSeen !== false) {
        updateDesktopSettings({ launchAtLoginPromptSeen: true });
      }
      const state = desktopLaunchAtLoginState();
      deps.onLoginSettingsChanged();
      return state.status === "success"
        ? state
        : {
          status: "success",
          data: {
            enabled,
            promptSeen: readDesktopSettings().launchAtLoginPromptSeen,
            supported: true,
          },
        };
    } catch {
      return { status: "error", reason: "login_item_write_failed" };
    }
  }

  function scheduleDesktopLaunchAtLoginPrompt(targetWindow) {
    if (shouldStartHidden()) return;
    setTimeout(() => {
      void promptDesktopLaunchAtLogin(targetWindow);
    }, DESKTOP_LAUNCH_AT_LOGIN_PROMPT_DELAY_MS);
  }

  async function promptDesktopLaunchAtLogin(targetWindow) {
    if (!targetWindow || targetWindow.isDestroyed() || quitting) return;
    const state = desktopLaunchAtLoginState();
    if (state.status !== "success" || state.data.enabled || state.data.promptSeen) return;

    const response = await dialog.showMessageBox(targetWindow, {
      buttons: ["开启", "暂不启用"],
      cancelId: 1,
      defaultId: 0,
      detail: "开启后，Windows 登录时会自动启动 ORF 并驻留托盘，不会直接弹出主窗口。你之后仍可在个人设置或托盘菜单里关闭。",
      message: "让 ORF 开机后自动启动？",
      noLink: true,
      title: "开机自启",
      type: "question",
    });

    updateDesktopSettings({ launchAtLoginPromptSeen: true });
    if (response.response !== 0) return;

    const result = setDesktopLaunchAtLoginEnabled(true, { markPromptSeen: false });
    if (result.status === "success") return;
    await dialog.showMessageBox(targetWindow, {
      buttons: ["知道了"],
      detail: "请稍后在个人设置或托盘菜单里重新开启。",
      message: "开机自启设置失败",
      noLink: true,
      title: "开机自启",
      type: "error",
    });
  }

  return {
    desktopLaunchAtLoginState,
    isQuitting,
    markQuitting,
    scheduleDesktopLaunchAtLoginPrompt,
    scheduleDesktopQuitForUpdate,
    setDesktopLaunchAtLoginEnabled,
    showMainWindowFromLaunchArguments,
  };
}

module.exports = {
  configureStableDesktopStoragePaths,
  createDesktopLifecycle,
  desktopTargetPathFromLaunchArguments,
  isHiddenDesktopLaunch,
  resolveClientUrl,
  shouldStartHidden,
};
