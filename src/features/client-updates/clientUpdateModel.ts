export type ClientUpdatePlatform = "android" | "desktop-windows" | "desktop-other" | "web";
export type ClientUpdateNativePlatform = Extract<ClientUpdatePlatform, "android" | "desktop-windows">;
export type ClientUpdateReceiptStage = "activated" | "checked" | "install_started" | "prompted";

export type ClientReleaseAsset = {
  contentType?: string | null;
  downloadUrl: string;
  mirrorDownloadUrl?: string | null;
  name: string;
  size?: number | null;
};

export type ClientReleaseInfo = {
  assets: ClientReleaseAsset[];
  body?: string | null;
  htmlUrl: string;
  isDraft: boolean;
  isPrerelease: boolean;
  name?: string | null;
  publishedAt?: string | null;
  tagName: string;
  version: string;
};

export type ClientUpdateDecision =
  | { status: "available"; asset: ClientReleaseAsset | null; currentVersion: string; platform: ClientUpdatePlatform; release: ClientReleaseInfo }
  | { status: "no_compatible_asset"; currentVersion: string; platform: ClientUpdatePlatform; release: ClientReleaseInfo }
  | { status: "not_newer"; currentVersion: string; platform: ClientUpdatePlatform; release: ClientReleaseInfo }
  | { status: "unsupported_platform"; currentVersion: string; platform: ClientUpdatePlatform; release: ClientReleaseInfo };

type ParsedVersion = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
};

const clientReleaseVersionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const trustedOrfClientUpdateHosts = new Set(["orf-xueyu.duckdns.org"]);

export function buildClientUpdateDecision(input: {
  currentVersion: string;
  platform: ClientUpdatePlatform;
  release: ClientReleaseInfo;
}): ClientUpdateDecision {
  const { currentVersion, platform, release } = input;
  if (compareReleaseVersions(release.version, currentVersion) <= 0) {
    return { status: "not_newer", currentVersion, platform, release };
  }
  if (platform === "web" || platform === "desktop-other") {
    return { status: "unsupported_platform", currentVersion, platform, release };
  }
  const asset = selectClientUpdateAsset(release.assets, platform);
  if (!asset) {
    return { status: "no_compatible_asset", currentVersion, platform, release };
  }
  return { status: "available", asset, currentVersion, platform, release };
}

export function selectClientUpdateAsset(assets: ClientReleaseAsset[], platform: ClientUpdatePlatform) {
  if (platform === "desktop-windows") {
    return assets.find((asset) => isWindowsInstallerAsset(asset)) ?? null;
  }
  if (platform === "android") {
    return assets.find((asset) => isAndroidApkAsset(asset)) ?? null;
  }
  return null;
}

export function isClientUpdateNativePlatform(platform: ClientUpdatePlatform): platform is ClientUpdateNativePlatform {
  return platform === "android" || platform === "desktop-windows";
}

export function resolveClientUpdateReceiptStage(input: {
  currentVersion: string;
  releaseVersion: string;
  stage: ClientUpdateReceiptStage;
}): ClientUpdateReceiptStage | null {
  const runningRelease = compareReleaseVersions(input.currentVersion, input.releaseVersion) >= 0;
  if (input.stage === "activated") return runningRelease ? "activated" : null;
  if (input.stage === "checked" && runningRelease) return "activated";
  return input.stage;
}

export function compareReleaseVersions(left: string, right: string) {
  const leftVersion = parseReleaseVersion(left);
  const rightVersion = parseReleaseVersion(right);
  for (const key of ["major", "minor", "patch"] as const) {
    const diff = leftVersion[key] - rightVersion[key];
    if (diff !== 0) return diff;
  }
  if (leftVersion.prerelease === rightVersion.prerelease) return 0;
  if (!leftVersion.prerelease) return 1;
  if (!rightVersion.prerelease) return -1;
  const leftParts = leftVersion.prerelease.split(".");
  const rightParts = rightVersion.prerelease.split(".");
  for (let i = 0; i < Math.min(leftParts.length, rightParts.length); i++) {
    const a = leftParts[i];
    const b = rightParts[i];
    if (a === b) continue;
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA !== numericB) return numericA ? -1 : 1;
    if (!numericA) return a < b ? -1 : 1;
    const diff = BigInt(a) - BigInt(b);
    if (diff !== 0n) return diff < 0n ? -1 : 1;
  }
  return leftParts.length - rightParts.length;
}

export function normalizeReleaseVersion(value: string) {
  return value.trim().replace(/^v/i, "");
}

export function isClientReleaseVersion(value: string) {
  return clientReleaseVersionPattern.test(normalizeReleaseVersion(value));
}

export function toClientReleaseTag(version: string) {
  return `v${normalizeReleaseVersion(version)}`;
}

export function isTrustedClientUpdateUrl(value: string) {
  try {
    const url = new URL(value);
    return isTrustedGitHubReleaseUrl(url) || isTrustedOrfClientUpdateAssetUrl(url);
  } catch {
    return false;
  }
}

export function selectClientUpdateMirrorFallbackUrl(
  asset: ClientReleaseAsset,
  rejection: { attemptedUrl: string; reason?: string | null },
) {
  if (!isClientUpdateMirrorFallbackReason(rejection.reason)) return null;
  const mirrorDownloadUrl = cleanClientUpdateUrl(asset.mirrorDownloadUrl);
  if (!mirrorDownloadUrl || !isTrustedClientUpdateUrl(mirrorDownloadUrl)) return null;
  const attemptedUrl = cleanClientUpdateUrl(rejection.attemptedUrl);
  return mirrorDownloadUrl !== attemptedUrl ? mirrorDownloadUrl : null;
}

function isClientUpdateMirrorFallbackReason(reason: string | null | undefined) {
  return reason === "invalid_payload" || reason === "untrusted_url";
}

function isTrustedGitHubReleaseUrl(url: URL) {
  return (
    url.protocol === "https:" &&
    url.hostname === "github.com" &&
    /^\/xueyu888\/ORF\/releases(?:\/|$)/.test(url.pathname)
  );
}

function isTrustedOrfClientUpdateAssetUrl(url: URL) {
  return (
    url.protocol === "https:" &&
    trustedOrfClientUpdateHosts.has(url.hostname) &&
    /^\/api\/client-updates\/assets\/[^/]+\/[^/]+$/.test(url.pathname)
  );
}

function cleanClientUpdateUrl(value: string | null | undefined) {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || null;
}

function parseReleaseVersion(value: string): ParsedVersion {
  const normalized = normalizeReleaseVersion(value);
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(normalized);
  if (!match) {
    return { major: 0, minor: 0, patch: 0, prerelease: normalized || null };
  }
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ?? null,
  };
}

function isWindowsInstallerAsset(asset: ClientReleaseAsset) {
  const name = asset.name.toLowerCase();
  return name.endsWith(".exe") && (name.includes("win11") || name.includes("windows") || name.includes("setup"));
}

function isAndroidApkAsset(asset: ClientReleaseAsset) {
  const name = asset.name.toLowerCase();
  return name.endsWith(".apk") && name.includes("android");
}
