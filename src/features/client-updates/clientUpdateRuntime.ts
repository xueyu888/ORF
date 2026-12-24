import {
  getPlatformAdapter,
  type PlatformClientUpdateInstallPayload,
  type PlatformClientUpdateInstallProgress,
  type PlatformClientUpdateInstallProgressHandler,
  type PlatformClientUpdateInstallProgressStage,
  type PlatformClientUpdateInstallResult,
  type PlatformNativeRuntimeInfo,
} from "../../platform/orfPlatformAdapter";
import {
  isClientReleaseVersion,
  isTrustedClientUpdateUrl,
  selectClientUpdateMirrorFallbackUrl,
  type ClientReleaseAsset,
  type ClientUpdatePlatform,
} from "./clientUpdateModel";

export type NativeRuntimeInfo = PlatformNativeRuntimeInfo;

export type ClientUpdateRuntimeInfo = {
  currentVersion: string;
  platform: ClientUpdatePlatform;
  versionSource: "native" | "unknown" | "web";
};

export type ClientUpdateInstallResult = PlatformClientUpdateInstallResult;

export type ClientUpdateInstallProgressStage = PlatformClientUpdateInstallProgressStage;

export type ClientUpdateInstallProgress = PlatformClientUpdateInstallProgress;

export type ClientUpdateInstallProgressHandler = PlatformClientUpdateInstallProgressHandler;

type ClientUpdateInstaller = (payload: PlatformClientUpdateInstallPayload) => Promise<ClientUpdateInstallResult | undefined>;
type ClientUpdateProgressEmitter = (
  progress: Partial<ClientUpdateInstallProgress> & { stage: ClientUpdateInstallProgressStage },
) => void;

export async function detectClientUpdatePlatform(): Promise<ClientUpdatePlatform> {
  return (await detectClientUpdateRuntimeInfo("0.0.0")).platform;
}

export async function detectAndroidNativeRuntimeInfo(): Promise<NativeRuntimeInfo | null> {
  const androidClientUpdate = getPlatformAdapter().getAndroidClientUpdatePlugin();
  if (!androidClientUpdate) return null;
  return androidClientUpdate.getInfo?.().catch(() => null) ?? null;
}

export async function detectClientUpdateRuntimeInfo(webFallbackVersion: string): Promise<ClientUpdateRuntimeInfo> {
  const adapter = getPlatformAdapter();
  const nativeRuntime = adapter.getNativeRuntimeBridge();
  if (nativeRuntime?.getInfo) {
    const info = await nativeRuntime.getInfo().catch(() => null);
    return {
      currentVersion: nativeClientVersion(info),
      platform: info?.platform === "win32" ? "desktop-windows" : "desktop-other",
      versionSource: nativeClientVersionSource(info),
    };
  }
  if (adapter.isAndroidNative()) {
    const info = await detectAndroidNativeRuntimeInfo();
    return {
      currentVersion: nativeClientVersion(info),
      platform: "android",
      versionSource: nativeClientVersionSource(info),
    };
  }
  return {
    currentVersion: webFallbackVersion,
    platform: "web",
    versionSource: "web",
  };
}

export async function installClientUpdateAsset(
  asset: ClientReleaseAsset,
  options: { onProgress?: ClientUpdateInstallProgressHandler } = {},
): Promise<ClientUpdateInstallResult> {
  if (!isTrustedClientUpdateUrl(asset.downloadUrl)) {
    return { status: "not_sent", reason: "untrusted_url" };
  }

  const installId = createClientUpdateInstallId();
  const payload: PlatformClientUpdateInstallPayload = {
    installId,
    name: asset.name,
    url: asset.downloadUrl,
  };
  const emitProgress = (progress: Partial<ClientUpdateInstallProgress> & { stage: ClientUpdateInstallProgressStage }) => {
    options.onProgress?.(normalizeClientUpdateInstallProgress(progress, {
      assetName: asset.name,
      installId,
      totalBytes: asset.size ?? null,
    }));
  };

  const adapter = getPlatformAdapter();
  const nativeRuntime = adapter.getNativeRuntimeBridge();
  if (nativeRuntime?.installUpdate) {
    const removeProgressListener = subscribeDesktopInstallProgress(installId, asset, options.onProgress);
    try {
      emitProgress({ downloadedBytes: 0, stage: "preparing" });
      const result = await installClientUpdateWithMirrorFallback(nativeRuntime.installUpdate, asset, payload, emitProgress);
      emitTerminalInstallProgress(result, emitProgress);
      return result;
    } finally {
      removeProgressListener?.();
    }
  }
  const androidClientUpdate = adapter.getAndroidClientUpdatePlugin();
  if (androidClientUpdate) {
    const removeProgressListener = await subscribeAndroidInstallProgress(installId, asset, options.onProgress);
    try {
      emitProgress({ downloadedBytes: 0, stage: "preparing" });
      const result = await installClientUpdateWithMirrorFallback(androidClientUpdate.install, asset, payload, emitProgress);
      emitTerminalInstallProgress(result, emitProgress);
      return result;
    } catch (error) {
      const result = { status: "unsupported", reason: "no_native_update_installer", data: String(error) } as const;
      emitTerminalInstallProgress(result, emitProgress);
      return result;
    } finally {
      removeProgressListener?.();
    }
  }
  const result = { status: "unsupported", reason: "no_native_update_installer" } as const;
  emitTerminalInstallProgress(result, emitProgress);
  return result;
}

export async function openClientUpdateUrl(url: string) {
  if (!isTrustedClientUpdateUrl(url)) {
    throw new Error("更新下载地址不可信");
  }
  const result = await getPlatformAdapter().openExternalUrl(url);
  if (result.status === "success") return;
  throw new Error(result.reason ?? "打开下载地址失败");
}

function normalizeClientUpdateInstallResult(result: ClientUpdateInstallResult | undefined): ClientUpdateInstallResult {
  return result?.status ? result : { status: "success" };
}

async function installClientUpdateWithMirrorFallback(
  installUpdate: ClientUpdateInstaller,
  asset: ClientReleaseAsset,
  payload: PlatformClientUpdateInstallPayload,
  emitProgress: ClientUpdateProgressEmitter,
) {
  const primaryResult = await installClientUpdatePayload(installUpdate, payload);
  const fallbackUrl = selectClientUpdateMirrorFallbackUrl(asset, {
    attemptedUrl: payload.url,
    reason: primaryResult.reason,
  });
  if (!fallbackUrl) return primaryResult;

  emitProgress({ downloadedBytes: 0, stage: "preparing" });
  return installClientUpdatePayload(installUpdate, { ...payload, url: fallbackUrl });
}

async function installClientUpdatePayload(installUpdate: ClientUpdateInstaller, payload: PlatformClientUpdateInstallPayload) {
  return normalizeClientUpdateInstallResult(await installUpdate(payload));
}

function createClientUpdateInstallId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `client-update-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function subscribeDesktopInstallProgress(
  installId: string,
  asset: ClientReleaseAsset,
  onProgress?: ClientUpdateInstallProgressHandler,
) {
  const nativeRuntime = getPlatformAdapter().getNativeRuntimeBridge();
  if (!onProgress || !nativeRuntime?.onInstallProgress) {
    return undefined;
  }
  try {
    return nativeRuntime.onInstallProgress((progress) => {
      if (progress.installId !== installId) return;
      onProgress(normalizeClientUpdateInstallProgress(progress, {
        assetName: asset.name,
        installId,
        totalBytes: asset.size ?? null,
      }));
    });
  } catch {
    return undefined;
  }
}

async function subscribeAndroidInstallProgress(
  installId: string,
  asset: ClientReleaseAsset,
  onProgress?: ClientUpdateInstallProgressHandler,
) {
  const androidClientUpdate = getPlatformAdapter().getAndroidClientUpdatePlugin();
  if (!onProgress || !androidClientUpdate?.addListener) {
    return undefined;
  }
  try {
    const listener = await androidClientUpdate.addListener("installProgress", (progress) => {
      if (progress.installId !== installId) return;
      onProgress(normalizeClientUpdateInstallProgress(progress, {
        assetName: asset.name,
        installId,
        totalBytes: asset.size ?? null,
      }));
    });
    return () => {
      void listener.remove();
    };
  } catch {
    return undefined;
  }
}

function emitTerminalInstallProgress(
  result: ClientUpdateInstallResult,
  emitProgress: ClientUpdateProgressEmitter,
) {
  if (result.status === "success") {
    if (result.reason === "installer_scheduled") {
      emitProgress({ percent: 100, stage: "closing" });
      return;
    }
    emitProgress({ percent: 100, stage: "complete" });
    return;
  }
  if (result.status === "error") {
    emitProgress({ error: result.data ?? result.reason ?? null, stage: "failed" });
  }
}

function normalizeClientUpdateInstallProgress(
  progress: Partial<ClientUpdateInstallProgress> & { stage: ClientUpdateInstallProgressStage },
  fallback: { assetName: string; installId: string; totalBytes: number | null },
): ClientUpdateInstallProgress {
  const downloadedBytes = finiteNonNegative(progress.downloadedBytes);
  const totalBytes = positiveNumber(progress.totalBytes) ?? fallback.totalBytes;
  const percent = boundedPercent(progress.percent ?? calculatePercent(downloadedBytes, totalBytes));
  return {
    assetName: progress.assetName ?? fallback.assetName,
    downloadedBytes,
    error: cleanProgressText(progress.error),
    installId: progress.installId ?? fallback.installId,
    percent,
    stage: progress.stage,
    totalBytes,
  };
}

function calculatePercent(downloadedBytes: number | null, totalBytes: number | null) {
  if (downloadedBytes === null || totalBytes === null || totalBytes <= 0) return null;
  return (downloadedBytes / totalBytes) * 100;
}

function boundedPercent(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function finiteNonNegative(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  return Math.max(0, value);
}

function positiveNumber(value: number | null | undefined) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

function cleanProgressText(value: string | null | undefined) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed ? trimmed.slice(0, 240) : null;
}

function nativeClientVersion(info: NativeRuntimeInfo | null | undefined) {
  return isClientReleaseVersion(info?.version ?? "") ? String(info?.version) : "0.0.0";
}

function nativeClientVersionSource(info: NativeRuntimeInfo | null | undefined): ClientUpdateRuntimeInfo["versionSource"] {
  return isClientReleaseVersion(info?.version ?? "") ? "native" : "unknown";
}
