import { Browser } from "@capacitor/browser";
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";

export type PlatformAttentionLevel = "none" | "badge" | "toast" | "flash" | "urgent";

export type PlatformDesktopToastSource = "chat" | "notification" | "worklog";

export type PlatformDesktopToastDuration = "long" | "short";

export type PlatformDesktopToastIntent = {
  avatarDataUrl?: string | null;
  body: string;
  duration?: PlatformDesktopToastDuration;
  eventId: string;
  level?: PlatformAttentionLevel;
  sender?: {
    avatarUrl?: string | null;
    name: string;
    userId?: string | null;
  };
  source: PlatformDesktopToastSource;
  targetPath: string;
  title: string;
};

export type PlatformDesktopAttentionPayload = {
  badgeCount?: number;
  body: string;
  count: number;
  latestEventId?: string | null;
  latestTargetPath?: string | null;
  level: PlatformAttentionLevel;
  reason?: string | null;
  title: string;
  workItemCount?: number;
};

export type PlatformDesktopShellUnreadResult = {
  data?: number;
  reason?: string;
  status: "error" | "success" | "unsupported";
};

export type PlatformDesktopAttentionResult = {
  data?: PlatformDesktopAttentionPayload;
  reason?: string;
  status: "error" | "success" | "unsupported";
};

export type PlatformDesktopToastResult = {
  data?: PlatformDesktopToastIntent;
  reason?: string;
  status: "error" | "not_sent" | "success" | "unsupported";
};

export type PlatformDesktopLaunchAtLoginState = {
  enabled: boolean;
  promptSeen?: boolean;
  supported: boolean;
};

export type PlatformDesktopShellLaunchAtLoginResult = {
  data?: PlatformDesktopLaunchAtLoginState;
  reason?: string;
  status: "error" | "success" | "unsupported";
};

export type PlatformDesktopWindowState = {
  isFocused?: boolean;
  isFullScreen?: boolean;
  isMaximized: boolean;
  isMinimized?: boolean;
  isVisible?: boolean;
};

export type PlatformDesktopSystemIdleSnapshot = {
  idleSeconds: number | null;
  state: "active" | "idle" | "locked" | "unknown";
  supported: boolean;
};

export type PlatformDesktopShellWindowResult = {
  data?: PlatformDesktopWindowState;
  reason?: string;
  status: "error" | "success" | "unsupported";
};

export type PlatformDesktopSystemIdleResult = {
  data?: PlatformDesktopSystemIdleSnapshot;
  reason?: string;
  status: "error" | "success" | "unsupported";
};

export type PlatformDesktopWorkbenchZoomResult = {
  data?: { level: number };
  reason?: string;
  status: "error" | "success" | "unsupported";
};

export type PlatformDesktopAppearanceModeResult = {
  data?: { appearanceMode: "dark" | "light"; backgroundColor: string };
  reason?: string;
  status: "error" | "success" | "unsupported";
};

export type OrfDesktopShellBridge = {
  closeWindow?: () => Promise<PlatformDesktopShellWindowResult>;
  getLaunchAtLoginState?: () => Promise<PlatformDesktopShellLaunchAtLoginResult>;
  getSystemIdleSnapshot?: () => Promise<PlatformDesktopSystemIdleResult>;
  getWindowState?: () => Promise<PlatformDesktopShellWindowResult>;
  minimizeWindow?: () => Promise<PlatformDesktopShellWindowResult>;
  onOpenTarget?: (handler: (targetPath: string) => void) => (() => void) | undefined;
  onWindowStateChange?: (handler: (state: PlatformDesktopWindowState) => void) => (() => void) | undefined;
  setAppearanceMode?: (payload: { appearanceMode: "dark" | "light" }) => Promise<PlatformDesktopAppearanceModeResult>;
  setAttentionState?: (payload: PlatformDesktopAttentionPayload) => Promise<PlatformDesktopAttentionResult>;
  setChatUnreadCount?: (payload: { count: number }) => Promise<PlatformDesktopShellUnreadResult>;
  setLaunchAtLoginEnabled?: (payload: { enabled: boolean }) => Promise<PlatformDesktopShellLaunchAtLoginResult>;
  setWorkbenchZoomLevel?: (payload: { level: number }) => Promise<PlatformDesktopWorkbenchZoomResult>;
  showToastIntent?: (payload: PlatformDesktopToastIntent) => Promise<PlatformDesktopToastResult>;
  toggleMaximizeWindow?: () => Promise<PlatformDesktopShellWindowResult>;
};

export type PlatformSavedCredentialAccount = {
  displayName?: string;
  email: string;
  id: string;
  updatedAt: string;
};

export type PlatformDesktopCredentialStatus = "error" | "success" | "unsupported";

export type PlatformDesktopCredentialBridgeResult<T> = {
  data?: T;
  reason?: string;
  status: PlatformDesktopCredentialStatus;
};

export type OrfDesktopCredentialsBridge = {
  deleteAccount?: (accountId: string) => Promise<PlatformDesktopCredentialBridgeResult<{ accounts: PlatformSavedCredentialAccount[] }>>;
  getPassword?: (accountId: string) => Promise<PlatformDesktopCredentialBridgeResult<{ password: string }>>;
  listAccounts?: () => Promise<PlatformDesktopCredentialBridgeResult<{ accounts: PlatformSavedCredentialAccount[] }>>;
  saveAccount?: (payload: { displayName?: string; email: string; password: string }) => Promise<PlatformDesktopCredentialBridgeResult<{ accounts: PlatformSavedCredentialAccount[] }>>;
};

export type PlatformNativeRuntimeInfo = {
  deviceManufacturer?: string | null;
  deviceModel?: string | null;
  googlePlayServicesAvailable?: boolean | null;
  notificationPermission?: string | null;
  osVersion?: string | null;
  platform?: string;
  sdkInt?: number | null;
  version?: string | null;
  versionCode?: number | null;
};

export type PlatformClientUpdateInstallResult = {
  data?: string;
  reason?: string;
  status: "error" | "not_sent" | "success" | "unsupported";
};

export type PlatformClientUpdateInstallProgressStage =
  | "preparing"
  | "downloading"
  | "downloaded"
  | "validating"
  | "opening"
  | "closing"
  | "complete"
  | "failed";

export type PlatformClientUpdateInstallProgress = {
  assetName?: string;
  downloadedBytes?: number | null;
  error?: string | null;
  installId?: string;
  percent?: number | null;
  stage: PlatformClientUpdateInstallProgressStage;
  totalBytes?: number | null;
};

export type PlatformClientUpdateInstallProgressHandler = (progress: PlatformClientUpdateInstallProgress) => void;

export type PlatformClientUpdateInstallPayload = {
  installId: string;
  name: string;
  url: string;
};

export type OrfNativeRuntimeBridge = {
  getInfo?: () => Promise<PlatformNativeRuntimeInfo>;
  installUpdate?: (payload: PlatformClientUpdateInstallPayload) => Promise<PlatformClientUpdateInstallResult>;
  onInstallProgress?: (handler: PlatformClientUpdateInstallProgressHandler) => (() => void) | undefined;
  openExternal?: (url: string) => Promise<{ reason?: string; status: "error" | "success" | "unsupported" }>;
};

export type OrfPluginListenerHandle = PluginListenerHandle;

export type OrfAndroidClientUpdatePlugin = {
  addListener: (
    eventName: "installProgress",
    listenerFunc: PlatformClientUpdateInstallProgressHandler,
  ) => Promise<OrfPluginListenerHandle>;
  getInfo?: () => Promise<PlatformNativeRuntimeInfo>;
  install: (payload: PlatformClientUpdateInstallPayload) => Promise<PlatformClientUpdateInstallResult>;
};

export type OrfRuntimeKind = "android" | "desktop" | "ios" | "web";

export type OrfPlatformCapabilities = {
  readonly androidNative: boolean;
  readonly browserCredentials: boolean;
  readonly capacitorNative: boolean;
  readonly desktopCredentials: boolean;
  readonly desktopShell: boolean;
  readonly nativeRuntime: boolean;
};

export type PlatformActionResult = {
  reason?: string;
  status: "error" | "success" | "unsupported";
};

export type OrfPlatformAdapter = {
  readonly capabilities: OrfPlatformCapabilities;
  readonly kind: OrfRuntimeKind;
  getAndroidClientUpdatePlugin(): OrfAndroidClientUpdatePlugin | null;
  getCapacitorPlatform(): string;
  getDesktopCredentialsBridge(): OrfDesktopCredentialsBridge | null;
  getDesktopShellBridge(): OrfDesktopShellBridge | null;
  getNativeRuntimeBridge(): OrfNativeRuntimeBridge | null;
  isAndroidNative(): boolean;
  isCapacitorNative(): boolean;
  isDesktopCredentialVaultAvailable(): boolean;
  isDesktopShellAvailable(): boolean;
  isNativeRuntimeAvailable(): boolean;
  openExternalUrl(url: string): Promise<PlatformActionResult>;
  storeBrowserPasswordCredential(input: {
    displayName?: string;
    email: string;
    password: string;
  }): Promise<PlatformActionResult>;
};

type BrowserPasswordCredentialConstructor = new (data: { id: string; name?: string; password: string }) => Credential;

type BrowserCredentialNavigator = Navigator & {
  credentials?: Navigator["credentials"] & {
    store?: (credential: Credential) => Promise<Credential | null>;
  };
};

declare global {
  interface Window {
    PasswordCredential?: BrowserPasswordCredentialConstructor;
    orfDesktopCredentials?: OrfDesktopCredentialsBridge;
    orfDesktopShell?: OrfDesktopShellBridge;
    orfNativeRuntime?: OrfNativeRuntimeBridge;
  }
}

let cachedAndroidClientUpdatePlugin: OrfAndroidClientUpdatePlugin | null = null;

function resolveAndroidClientUpdatePlugin(): OrfAndroidClientUpdatePlugin {
  cachedAndroidClientUpdatePlugin ??= registerPlugin<OrfAndroidClientUpdatePlugin>("OrfClientUpdate");
  return cachedAndroidClientUpdatePlugin;
}

function readWindow(): Window | null {
  return typeof window === "undefined" ? null : window;
}

function safeIsCapacitorNative(): boolean {
  try {
    return Capacitor.isNativePlatform();
  } catch {
    return false;
  }
}

function safeGetCapacitorPlatform(): string {
  try {
    return Capacitor.getPlatform();
  } catch {
    return "web";
  }
}

function hasBrowserCredentialApi(): boolean {
  const currentWindow = readWindow();
  if (!currentWindow || typeof navigator === "undefined") return false;
  const credentials = (navigator as BrowserCredentialNavigator).credentials;
  return typeof currentWindow.PasswordCredential === "function" && typeof credentials?.store === "function";
}

export function createOrfPlatformAdapter(): OrfPlatformAdapter {
  function getDesktopShellBridge(): OrfDesktopShellBridge | null {
    return readWindow()?.orfDesktopShell ?? null;
  }

  function getDesktopCredentialsBridge(): OrfDesktopCredentialsBridge | null {
    return readWindow()?.orfDesktopCredentials ?? null;
  }

  function getNativeRuntimeBridge(): OrfNativeRuntimeBridge | null {
    return readWindow()?.orfNativeRuntime ?? null;
  }

  function isDesktopShellAvailable(): boolean {
    return Boolean(getDesktopShellBridge());
  }

  function isDesktopCredentialVaultAvailable(): boolean {
    return Boolean(getDesktopCredentialsBridge());
  }

  function isNativeRuntimeAvailable(): boolean {
    return Boolean(getNativeRuntimeBridge());
  }

  function isCapacitorNative(): boolean {
    return safeIsCapacitorNative();
  }

  function getCapacitorPlatform(): string {
    return safeGetCapacitorPlatform();
  }

  function isAndroidNative(): boolean {
    return isCapacitorNative() && getCapacitorPlatform() === "android";
  }

  function getAndroidClientUpdatePlugin(): OrfAndroidClientUpdatePlugin | null {
    return isAndroidNative() ? resolveAndroidClientUpdatePlugin() : null;
  }

  async function openExternalUrl(url: string): Promise<PlatformActionResult> {
    const runtime = getNativeRuntimeBridge();
    if (runtime?.openExternal) {
      try {
        const result = await runtime.openExternal(url);
        return result?.status ? result : { status: "success" };
      } catch {
        return { reason: "desktop_open_external_failed", status: "error" };
      }
    }
    if (isAndroidNative()) {
      try {
        await Browser.open({ url });
        return { status: "success" };
      } catch {
        return { reason: "android_browser_open_failed", status: "error" };
      }
    }
    const currentWindow = readWindow();
    if (!currentWindow) {
      return { reason: "window_unavailable", status: "unsupported" };
    }
    currentWindow.open(url, "_blank", "noopener,noreferrer");
    return { status: "success" };
  }

  async function storeBrowserPasswordCredential(input: {
    displayName?: string;
    email: string;
    password: string;
  }): Promise<PlatformActionResult> {
    const currentWindow = readWindow();
    if (!currentWindow || typeof navigator === "undefined") {
      return { reason: "browser_credential_api_unavailable", status: "unsupported" };
    }

    const PasswordCredentialCtor = currentWindow.PasswordCredential;
    const credentials = (navigator as BrowserCredentialNavigator).credentials;
    if (typeof PasswordCredentialCtor !== "function" || typeof credentials?.store !== "function") {
      return { reason: "browser_credential_api_unavailable", status: "unsupported" };
    }

    const normalizedEmail = input.email.trim().toLowerCase();
    const displayName = input.displayName?.trim() || normalizedEmail;
    try {
      const credential = new PasswordCredentialCtor({
        id: normalizedEmail,
        name: displayName,
        password: input.password,
      });
      await credentials.store(credential);
      return { status: "success" };
    } catch {
      return { reason: "browser_credential_api_failed", status: "error" };
    }
  }

  return {
    get capabilities(): OrfPlatformCapabilities {
      return {
        androidNative: isAndroidNative(),
        browserCredentials: hasBrowserCredentialApi(),
        capacitorNative: isCapacitorNative(),
        desktopCredentials: isDesktopCredentialVaultAvailable(),
        desktopShell: isDesktopShellAvailable(),
        nativeRuntime: isNativeRuntimeAvailable(),
      };
    },
    get kind(): OrfRuntimeKind {
      if (isDesktopShellAvailable() || isNativeRuntimeAvailable() || isDesktopCredentialVaultAvailable()) {
        return "desktop";
      }
      if (isAndroidNative()) return "android";
      if (isCapacitorNative() && getCapacitorPlatform() === "ios") return "ios";
      return "web";
    },
    getAndroidClientUpdatePlugin,
    getCapacitorPlatform,
    getDesktopCredentialsBridge,
    getDesktopShellBridge,
    getNativeRuntimeBridge,
    isAndroidNative,
    isCapacitorNative,
    isDesktopCredentialVaultAvailable,
    isDesktopShellAvailable,
    isNativeRuntimeAvailable,
    openExternalUrl,
    storeBrowserPasswordCredential,
  };
}

const defaultPlatformAdapter = createOrfPlatformAdapter();

export function getPlatformAdapter(): OrfPlatformAdapter {
  return defaultPlatformAdapter;
}
