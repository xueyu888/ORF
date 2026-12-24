import {
  getPlatformAdapter,
  type PlatformAttentionLevel,
  type PlatformDesktopAppearanceModeResult,
  type PlatformDesktopAttentionPayload,
  type PlatformDesktopAttentionResult,
  type PlatformDesktopLaunchAtLoginState,
  type PlatformDesktopShellLaunchAtLoginResult,
  type PlatformDesktopShellUnreadResult,
  type PlatformDesktopShellWindowResult,
  type PlatformDesktopSystemIdleResult,
  type PlatformDesktopSystemIdleSnapshot,
  type PlatformDesktopToastDuration,
  type PlatformDesktopToastIntent,
  type PlatformDesktopToastResult,
  type PlatformDesktopToastSource,
  type PlatformDesktopWindowState,
  type PlatformDesktopWorkbenchZoomResult,
} from "../../platform/orfPlatformAdapter";

export type DesktopShellUnreadResult = PlatformDesktopShellUnreadResult;
export type DesktopToastSource = PlatformDesktopToastSource;
export type DesktopToastDuration = PlatformDesktopToastDuration;
export type DesktopToastIntent = PlatformDesktopToastIntent;
export type DesktopAttentionPayload = PlatformDesktopAttentionPayload;
export type DesktopAttentionResult = PlatformDesktopAttentionResult;
export type DesktopToastResult = PlatformDesktopToastResult;
export type DesktopLaunchAtLoginState = PlatformDesktopLaunchAtLoginState;
export type DesktopShellLaunchAtLoginResult = PlatformDesktopShellLaunchAtLoginResult;
export type DesktopWindowState = PlatformDesktopWindowState;
export type DesktopSystemIdleSnapshot = PlatformDesktopSystemIdleSnapshot;
export type DesktopShellWindowResult = PlatformDesktopShellWindowResult;
export type DesktopSystemIdleResult = PlatformDesktopSystemIdleResult;
export type DesktopWorkbenchZoomResult = PlatformDesktopWorkbenchZoomResult;
export type DesktopAppearanceModeResult = PlatformDesktopAppearanceModeResult;

export async function syncDesktopChatUnreadCount(count: number): Promise<DesktopShellUnreadResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.setChatUnreadCount) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  const normalizedCount = normalizeUnreadCount(count);
  try {
    const result = await desktopShell.setChatUnreadCount({ count: normalizedCount });
    return result?.status ? result : { data: normalizedCount, status: "success" };
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function syncDesktopAttentionState(payload: DesktopAttentionPayload): Promise<DesktopAttentionResult> {
  const normalizedPayload = normalizeDesktopAttentionPayload(payload);
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  if (desktopShell.setAttentionState) {
    try {
      const result = await desktopShell.setAttentionState(normalizedPayload);
      return result?.status ? result : { data: normalizedPayload, status: "success" };
    } catch {
      return { status: "error", reason: "desktop_shell_bridge_failed" };
    }
  }
  if (desktopShell.setChatUnreadCount) {
    const result = await syncDesktopChatUnreadCount(normalizedPayload.count);
    return result.status === "success"
      ? { data: normalizedPayload, status: "success" }
      : { reason: result.reason, status: result.status };
  }
  return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
}

export async function showDesktopToastIntent(intent: DesktopToastIntent): Promise<DesktopToastResult> {
  const normalizedIntent = normalizeDesktopToastIntent(intent);
  if (!normalizedIntent) {
    return { status: "not_sent", reason: "invalid_payload" };
  }
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.showToastIntent) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    const result = await desktopShell.showToastIntent(normalizedIntent);
    return result?.status ? result : { data: normalizedIntent, status: "success" };
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export function isDesktopShellAvailable() {
  return getPlatformAdapter().isDesktopShellAvailable();
}

export async function syncDesktopAppearanceMode(appearanceMode: "dark" | "light"): Promise<DesktopAppearanceModeResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.setAppearanceMode) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    const result = await desktopShell.setAppearanceMode({ appearanceMode });
    return result?.status ? result : { status: "error", reason: "desktop_shell_bridge_invalid_result" };
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function getDesktopLaunchAtLoginState(): Promise<DesktopShellLaunchAtLoginResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.getLaunchAtLoginState) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    return normalizeDesktopLaunchAtLoginResult(await desktopShell.getLaunchAtLoginState());
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function setDesktopLaunchAtLoginEnabled(enabled: boolean): Promise<DesktopShellLaunchAtLoginResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.setLaunchAtLoginEnabled) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    return normalizeDesktopLaunchAtLoginResult(await desktopShell.setLaunchAtLoginEnabled({ enabled }));
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function setDesktopWorkbenchZoomLevel(level: number): Promise<DesktopWorkbenchZoomResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.setWorkbenchZoomLevel) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    const result = await desktopShell.setWorkbenchZoomLevel({ level });
    return result?.status ? result : { data: { level }, status: "success" };
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function getDesktopWindowState(): Promise<DesktopShellWindowResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.getWindowState) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    return normalizeDesktopWindowResult(await desktopShell.getWindowState());
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function getDesktopSystemIdleSnapshot(): Promise<DesktopSystemIdleResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.getSystemIdleSnapshot) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    return normalizeDesktopSystemIdleResult(await desktopShell.getSystemIdleSnapshot());
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function minimizeDesktopWindow(): Promise<DesktopShellWindowResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.minimizeWindow) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    return normalizeDesktopWindowResult(await desktopShell.minimizeWindow());
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function toggleMaximizeDesktopWindow(): Promise<DesktopShellWindowResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.toggleMaximizeWindow) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    return normalizeDesktopWindowResult(await desktopShell.toggleMaximizeWindow());
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export async function closeDesktopWindow(): Promise<DesktopShellWindowResult> {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.closeWindow) {
    return { status: "unsupported", reason: "desktop_shell_bridge_unavailable" };
  }
  try {
    return normalizeDesktopWindowResult(await desktopShell.closeWindow());
  } catch {
    return { status: "error", reason: "desktop_shell_bridge_failed" };
  }
}

export function subscribeDesktopWindowState(handler: (state: DesktopWindowState) => void) {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.onWindowStateChange) {
    return undefined;
  }
  return desktopShell.onWindowStateChange((state) => {
    const normalizedState = normalizeDesktopWindowState(state);
    if (normalizedState) {
      handler(normalizedState);
    }
  });
}

export function subscribeDesktopTargetOpen(handler: (targetPath: string) => void) {
  const desktopShell = getPlatformAdapter().getDesktopShellBridge();
  if (!desktopShell?.onOpenTarget) {
    return undefined;
  }
  return desktopShell.onOpenTarget((targetPath) => {
    if (isSafeDesktopTargetPath(targetPath)) {
      handler(targetPath);
    }
  });
}

export function isSafeDesktopTargetPath(targetPath: string | null | undefined) {
  return typeof targetPath === "string"
    && /^\/(?!\/)[\w\-./~%]*(?:\?[^#\s]*)?(?:#[^\s]*)?$/.test(targetPath)
    && !targetPath.startsWith("/api/")
    && !targetPath.startsWith("/auth");
}

function normalizeUnreadCount(count: number) {
  return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0;
}

function normalizeDesktopAttentionPayload(payload: DesktopAttentionPayload): DesktopAttentionPayload {
  const count = normalizeUnreadCount(payload.count);
  const badgeCount = normalizeUnreadCount(payload.badgeCount ?? count);
  const workItemCount = normalizeUnreadCount(payload.workItemCount ?? count);
  const level = normalizeAttentionLevel(payload.level, badgeCount);
  const latestTargetPath = isSafeDesktopTargetPath(payload.latestTargetPath) ? payload.latestTargetPath : null;
  return {
    badgeCount,
    body: normalizeDesktopAttentionText(payload.body, workItemCount > 0 ? `${workItemCount} 条待处理提醒` : badgeCount > 0 ? `${badgeCount} 条未读消息` : ""),
    count,
    latestEventId: normalizeDesktopAttentionText(payload.latestEventId, "") || null,
    latestTargetPath,
    level,
    reason: normalizeDesktopAttentionText(payload.reason, "") || null,
    title: normalizeDesktopAttentionText(payload.title, "ORF"),
    workItemCount,
  };
}

function normalizeDesktopToastIntent(intent: DesktopToastIntent): DesktopToastIntent | null {
  if (!intent || !isSafeDesktopTargetPath(intent.targetPath)) return null;
  const eventId = normalizeDesktopAttentionText(intent.eventId, "");
  const source = normalizeDesktopToastSource(intent.source);
  if (!eventId || !source) return null;
  return {
    avatarDataUrl: normalizeDesktopAvatarDataUrl(intent.avatarDataUrl),
    body: normalizeDesktopAttentionText(intent.body, "你有一条新的提醒"),
    duration: intent.duration === "long" ? "long" : intent.duration === "short" ? "short" : undefined,
    eventId,
    sender: normalizeDesktopNotificationSender(intent.sender),
    level: normalizeDesktopToastLevel(intent.level),
    source,
    targetPath: intent.targetPath,
    title: normalizeDesktopAttentionText(intent.title, "ORF 提醒"),
  };
}

function normalizeDesktopToastSource(source: DesktopToastIntent["source"]): DesktopToastSource | null {
  return source === "chat" || source === "notification" || source === "worklog" ? source : null;
}

function normalizeDesktopToastLevel(
  level: PlatformAttentionLevel | undefined,
): Extract<PlatformAttentionLevel, "flash" | "toast" | "urgent"> {
  return level === "urgent" || level === "flash" ? level : "toast";
}

function normalizeDesktopNotificationSender(sender: DesktopToastIntent["sender"]): DesktopToastIntent["sender"] {
  if (!sender) return undefined;
  const name = normalizeDesktopAttentionText(sender.name, "");
  if (!name) return undefined;
  return {
    avatarUrl: typeof sender.avatarUrl === "string" ? sender.avatarUrl : null,
    name,
    userId: normalizeDesktopAttentionText(sender.userId, "") || null,
  };
}

function normalizeDesktopAvatarDataUrl(value: string | null | undefined) {
  if (typeof value !== "string" || value.length > 1_000_000 || !value.startsWith("data:image/png;base64,")) return null;
  return value;
}

function normalizeAttentionLevel(level: PlatformAttentionLevel | undefined, count: number): PlatformAttentionLevel {
  if (level === "urgent" || level === "flash" || level === "toast" || level === "badge") {
    return count > 0 ? level : "none";
  }
  return count > 0 ? "badge" : "none";
}

function normalizeDesktopAttentionText(value: string | null | undefined, fallback: string) {
  const text = typeof value === "string" ? value.trim() : "";
  return (text || fallback).slice(0, 500);
}

function normalizeDesktopWindowResult(result: DesktopShellWindowResult | undefined): DesktopShellWindowResult {
  if (result?.status === "success" && result.data) {
    const data = normalizeDesktopWindowState(result.data);
    return data ? { status: "success", data } : { status: "error", reason: "desktop_window_state_invalid" };
  }
  return result?.status ? result : { status: "success" };
}

function normalizeDesktopLaunchAtLoginResult(result: DesktopShellLaunchAtLoginResult | undefined): DesktopShellLaunchAtLoginResult {
  if (result?.status === "success" && result.data) {
    return {
      status: "success",
      data: {
        enabled: result.data.enabled === true,
        promptSeen: result.data.promptSeen === true,
        supported: result.data.supported !== false,
      },
    };
  }
  return result?.status ? result : { status: "error", reason: "desktop_launch_at_login_result_invalid" };
}

function normalizeDesktopWindowState(state: DesktopWindowState | undefined): DesktopWindowState | null {
  if (!state || typeof state.isMaximized !== "boolean") return null;
  return {
    isFocused: state.isFocused === true,
    isFullScreen: state.isFullScreen === true,
    isMaximized: state.isMaximized,
    isMinimized: state.isMinimized === true,
    isVisible: state.isVisible !== false,
  };
}

function normalizeDesktopSystemIdleResult(result: DesktopSystemIdleResult | undefined): DesktopSystemIdleResult {
  if (result?.status === "success" && result.data) {
    const idleSeconds = typeof result.data.idleSeconds === "number" && Number.isFinite(result.data.idleSeconds)
      ? Math.max(0, result.data.idleSeconds)
      : null;
    const state = result.data.state === "active" || result.data.state === "idle" || result.data.state === "locked"
      ? result.data.state
      : "unknown";
    return {
      status: "success",
      data: {
        idleSeconds,
        state,
        supported: result.data.supported === true,
      },
    };
  }
  return result?.status ? result : { status: "error", reason: "desktop_system_idle_result_invalid" };
}
