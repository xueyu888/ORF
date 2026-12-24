const { BrowserWindow, ipcMain, shell } = require("electron");
const {
  deleteDesktopCredentialAccount,
  desktopCredentialInput,
  isDesktopCredentialVaultAvailable,
  listDesktopCredentialAccounts,
  normalizeCredentialEmail,
  readDesktopCredentialPassword,
  upsertDesktopCredentialAccount,
} = require("./credentialsVault.cjs");
const { normalizeDesktopUnreadInput } = require("./trayAttention.cjs");
const { isTrustedClientUpdateUrl, resolveDesktopClientVersion } = require("./updater.cjs");
const {
  desktopSystemIdleSnapshot,
  desktopWindowState,
  isTrustedDesktopIpcSender,
  normalizeDesktopWorkbenchZoomLevel,
  setDesktopAppearanceMode,
} = require("./windowManager.cjs");

function registerDesktopIpcHandlers({
  clientUrl,
  lifecycle,
  toastService,
  trayAttention,
  updater,
  windowManager,
}) {
  // 1. Native notification target handoff
  ipcMain.handle("orf:desktop-shell:consume-open-target", (event) => ({
    status: "success",
    targetPath: windowManager.consumePendingDesktopTarget(event.sender),
  }));

  // 2. Desktop shell controls, attention state, and system snapshots
  ipcMain.handle("orf:desktop-shell:set-attention-state", (event, input) => {
    if (!isTrustedDesktopIpcSender(event, clientUrl)) return { status: "error", reason: "untrusted_sender" };
    const nextState = trayAttention.setDesktopAttentionState(input);
    return { status: "success", data: nextState };
  });
  ipcMain.handle("orf:desktop-shell:show-toast-intent", (event, input) => {
    if (!isTrustedDesktopIpcSender(event, clientUrl)) return { status: "not_sent", reason: "untrusted_sender" };
    return toastService.showDesktopToastIntent(input, clientUrl);
  });
  ipcMain.handle("orf:desktop-shell:set-chat-unread-count", (event, input) => {
    if (!isTrustedDesktopIpcSender(event, clientUrl)) return { status: "error", reason: "untrusted_sender" };
    const unreadCount = normalizeDesktopUnreadInput(input);
    trayAttention.setDesktopUnreadCount(unreadCount);
    return { status: "success", data: unreadCount };
  });
  ipcMain.handle("orf:desktop-shell:set-appearance-mode", (event, input) => {
    if (!isTrustedDesktopIpcSender(event, clientUrl)) return { status: "error", reason: "untrusted_sender" };
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow || targetWindow.isDestroyed()) return { status: "unsupported", reason: "window_unavailable" };
    return setDesktopAppearanceMode(input);
  });
  ipcMain.handle("orf:desktop-shell:get-launch-at-login-state", () => lifecycle.desktopLaunchAtLoginState());
  ipcMain.handle("orf:desktop-shell:set-launch-at-login-enabled", (_event, input) => (
    lifecycle.setDesktopLaunchAtLoginEnabled(Boolean(input?.enabled))
  ));
  ipcMain.handle("orf:desktop-shell:set-workbench-zoom-level", (event, input) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow || targetWindow.isDestroyed()) return { status: "unsupported", reason: "window_unavailable" };
    const level = normalizeDesktopWorkbenchZoomLevel(input?.level);
    if (level === null) return { status: "error", reason: "invalid_zoom_level" };
    targetWindow.webContents.setZoomLevel(level);
    return { status: "success", data: { level } };
  });
  ipcMain.handle("orf:desktop-shell:get-window-state", (event) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow || targetWindow.isDestroyed()) return { status: "unsupported", reason: "window_unavailable" };
    return { status: "success", data: desktopWindowState(targetWindow) };
  });
  ipcMain.handle("orf:desktop-shell:get-system-idle-snapshot", () => (
    { status: "success", data: desktopSystemIdleSnapshot() }
  ));
  ipcMain.handle("orf:desktop-shell:minimize-window", (event) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow || targetWindow.isDestroyed()) return { status: "unsupported", reason: "window_unavailable" };
    targetWindow.minimize();
    return { status: "success", data: desktopWindowState(targetWindow) };
  });
  ipcMain.handle("orf:desktop-shell:toggle-maximize-window", (event) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow || targetWindow.isDestroyed()) return { status: "unsupported", reason: "window_unavailable" };
    if (targetWindow.isMaximized()) {
      targetWindow.unmaximize();
    } else {
      targetWindow.maximize();
    }
    return { status: "success", data: desktopWindowState(targetWindow) };
  });
  ipcMain.handle("orf:desktop-shell:close-window", (event) => {
    const targetWindow = BrowserWindow.fromWebContents(event.sender);
    if (!targetWindow || targetWindow.isDestroyed()) return { status: "unsupported", reason: "window_unavailable" };
    targetWindow.close();
    return { status: "success" };
  });

  // 3. Credential vault (safeStorage)
  ipcMain.handle("orf:credentials:list-accounts", (event) => {
    if (!isTrustedDesktopIpcSender(event, clientUrl)) return { status: "error", reason: "untrusted_sender" };
    if (!isDesktopCredentialVaultAvailable()) return { status: "unsupported", reason: "safe_storage_unavailable" };
    return { status: "success", data: { accounts: listDesktopCredentialAccounts() } };
  });
  ipcMain.handle("orf:credentials:save-account", (event, input) => {
    if (!isTrustedDesktopIpcSender(event, clientUrl)) return { status: "error", reason: "untrusted_sender" };
    if (!isDesktopCredentialVaultAvailable()) return { status: "unsupported", reason: "safe_storage_unavailable" };
    const credential = desktopCredentialInput(input);
    if (!credential) return { status: "error", reason: "invalid_payload" };
    return { status: "success", data: { accounts: upsertDesktopCredentialAccount(credential) } };
  });
  ipcMain.handle("orf:credentials:get-password", (event, accountId) => {
    if (!isTrustedDesktopIpcSender(event, clientUrl)) return { status: "error", reason: "untrusted_sender" };
    if (!isDesktopCredentialVaultAvailable()) return { status: "unsupported", reason: "safe_storage_unavailable" };
    const id = normalizeCredentialEmail(typeof accountId === "string" ? accountId : "");
    if (!id) return { status: "error", reason: "invalid_payload" };
    const password = readDesktopCredentialPassword(id);
    if (typeof password !== "string") return { status: "error", reason: "credential_not_found" };
    return { status: "success", data: { password } };
  });
  ipcMain.handle("orf:credentials:delete-account", (event, accountId) => {
    if (!isTrustedDesktopIpcSender(event, clientUrl)) return { status: "error", reason: "untrusted_sender" };
    if (!isDesktopCredentialVaultAvailable()) return { status: "unsupported", reason: "safe_storage_unavailable" };
    const id = normalizeCredentialEmail(typeof accountId === "string" ? accountId : "");
    if (!id) return { status: "error", reason: "invalid_payload" };
    return { status: "success", data: { accounts: deleteDesktopCredentialAccount(id) } };
  });

  // 4. Native runtime & desktop updater
  ipcMain.handle("orf:runtime:get-info", () => ({
    platform: process.platform,
    version: resolveDesktopClientVersion(),
  }));
  ipcMain.handle("orf:runtime:open-external", async (_event, url) => {
    if (!isTrustedClientUpdateUrl(url)) {
      return { status: "error", reason: "untrusted_url" };
    }
    await shell.openExternal(url);
    return { status: "success" };
  });
  ipcMain.handle("orf:runtime:install-update", (event, input) => (
    updater.installClientUpdate(event.sender, input)
  ));
}

module.exports = {
  registerDesktopIpcHandlers,
};
