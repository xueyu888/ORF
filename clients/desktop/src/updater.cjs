const fs = require("node:fs");
const path = require("node:path");
const { Readable, Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const { app, net } = require("electron");
const { launchDesktopUpdateInstallerAfterExit } = require("../update-installer.cjs");

const DESKTOP_PACKAGE_PATH = path.resolve(__dirname, "..", "package.json");

function isTrustedClientUpdateUrl(value) {
  try {
    const url = new URL(value);
    return isTrustedGitHubReleaseUrl(url) || isTrustedOrfClientUpdateAssetUrl(url);
  } catch {
    return false;
  }
}

function isTrustedGitHubReleaseUrl(url) {
  return (
    url.protocol === "https:" &&
    url.hostname === "github.com" &&
    /^\/xueyu888\/ORF\/releases(?:\/|$)/.test(url.pathname)
  );
}

function isTrustedOrfClientUpdateAssetUrl(url) {
  return (
    url.protocol === "https:" &&
    url.hostname === "orf-xueyu.duckdns.org" &&
    /^\/api\/client-updates\/assets\/[^/]+\/[^/]+$/.test(url.pathname)
  );
}

function resolveDesktopClientVersion() {
  try {
    const packageJson = JSON.parse(fs.readFileSync(DESKTOP_PACKAGE_PATH, "utf8"));
    return typeof packageJson.version === "string" ? packageJson.version : null;
  } catch {
    return null;
  }
}

function createDesktopUpdater(deps) {
  let clientUpdateInstallInProgress = false;

  async function installClientUpdate(senderWebContents, input) {
    if (process.platform !== "win32") {
      return { status: "unsupported", reason: "unsupported_platform" };
    }
    const payload = clientUpdateInstallPayload(input);
    if (!payload) {
      return { status: "not_sent", reason: "invalid_payload" };
    }
    if (clientUpdateInstallInProgress) {
      return { status: "not_sent", reason: "installer_already_running" };
    }
    clientUpdateInstallInProgress = true;
    const sendProgress = createClientUpdateProgressEmitter(senderWebContents, {
      assetName: payload.fileName,
      installId: payload.installId,
    });
    let installerPath;
    try {
      sendProgress({ downloadedBytes: 0, stage: "preparing" });
      installerPath = await downloadClientUpdateInstaller(payload, sendProgress);
    } catch (error) {
      clientUpdateInstallInProgress = false;
      const message = readableErrorMessage(error);
      sendProgress({ error: message, stage: "failed" });
      return { status: "error", reason: "installer_download_failed", data: message };
    }
    try {
      sendProgress({ percent: 100, stage: "opening" });
      await launchDesktopUpdateInstallerAfterExit(installerPath);
      sendProgress({ percent: 100, stage: "closing" });
      deps.onScheduleQuit();
      return { status: "success", reason: "installer_scheduled", data: installerPath };
    } catch (error) {
      clientUpdateInstallInProgress = false;
      const message = readableErrorMessage(error);
      sendProgress({ error: message, stage: "failed" });
      return { status: "error", reason: "installer_open_failed", data: message };
    }
  }

  return {
    installClientUpdate,
    isTrustedClientUpdateUrl,
    resolveDesktopClientVersion,
  };
}

function clientUpdateInstallPayload(input) {
  if (!input || typeof input !== "object") return null;
  const url = typeof input.url === "string" ? input.url.trim() : "";
  if (!isTrustedClientUpdateUrl(url)) return null;
  const installId = typeof input.installId === "string" && input.installId.trim()
    ? input.installId.trim().slice(0, 120)
    : `desktop-update-${Date.now()}`;
  const fileName = sanitizeUpdateInstallerName(input.name, "ORF-update-win11-x64-setup.exe");
  if (!fileName.endsWith(".exe")) return null;
  return { fileName, installId, url };
}

async function downloadClientUpdateInstaller(payload, sendProgress) {
  const updateDir = path.join(app.getPath("temp"), "orf-client-updates");
  fs.mkdirSync(updateDir, { recursive: true });
  const installDir = fs.mkdtempSync(path.join(updateDir, `${sanitizeUpdatePathSegment(payload.installId, "desktop-update")}-`));
  const installerPath = path.join(installDir, payload.fileName);
  const tempPath = path.join(installDir, `${payload.fileName}.download`);

  try {
    const response = await net.fetch(payload.url);
    if (!response.ok || !response.body) {
      throw new Error(`Download failed: HTTP ${response.status}`);
    }
    const totalBytes = parseContentLength(response.headers.get("content-length"));
    sendProgress({ downloadedBytes: 0, stage: "downloading", totalBytes });
    await pipeline(
      Readable.fromWeb(response.body),
      createDownloadProgressStream((downloadedBytes) => {
        sendProgress({ downloadedBytes, stage: "downloading", totalBytes });
      }),
      fs.createWriteStream(tempPath),
    );
    sendProgress({ percent: 100, stage: "downloaded", totalBytes });
    fs.renameSync(tempPath, installerPath);
    removeOtherClientUpdateInstallers(updateDir, installDir);
    return installerPath;
  } catch (error) {
    removeClientUpdateInstallPath(installDir);
    throw error;
  }
}

function createDownloadProgressStream(onProgress) {
  let downloadedBytes = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      downloadedBytes += chunk.length;
      onProgress(downloadedBytes);
      callback(null, chunk);
    },
  });
}

function parseContentLength(value) {
  const length = Number(value);
  return Number.isFinite(length) && length > 0 ? length : null;
}

function createClientUpdateProgressEmitter(webContents, baseProgress) {
  let lastPercent = -1;
  let lastSentAt = 0;
  return (progress) => {
    if (!webContents || webContents.isDestroyed()) return;
    const totalBytes = typeof progress.totalBytes === "number" && progress.totalBytes > 0 ? progress.totalBytes : null;
    const downloadedBytes = typeof progress.downloadedBytes === "number" && progress.downloadedBytes >= 0 ? progress.downloadedBytes : null;
    const percent = typeof progress.percent === "number"
      ? Math.max(0, Math.min(100, progress.percent))
      : totalBytes && downloadedBytes !== null
        ? Math.max(0, Math.min(100, (downloadedBytes / totalBytes) * 100))
        : null;
    const roundedPercent = percent === null ? null : Math.floor(percent);
    const now = Date.now();
    const shouldThrottle = progress.stage === "downloading" && roundedPercent === lastPercent && now - lastSentAt < 250;
    if (shouldThrottle) return;
    lastPercent = roundedPercent ?? lastPercent;
    lastSentAt = now;
    webContents.send("orf:runtime:install-progress", {
      assetName: baseProgress.assetName,
      downloadedBytes,
      error: typeof progress.error === "string" ? progress.error.slice(0, 240) : null,
      installId: baseProgress.installId,
      percent,
      stage: progress.stage,
      totalBytes,
    });
  };
}

function readableErrorMessage(error) {
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

function sanitizeUpdateInstallerName(value, fallback) {
  const rawName = typeof value === "string" ? path.basename(value.trim()) : "";
  const safeName = rawName.replace(/[^A-Za-z0-9._-]/g, "-").replace(/-+/g, "-");
  return safeName || fallback;
}

function sanitizeUpdatePathSegment(value, fallback) {
  const rawValue = typeof value === "string" ? value.trim() : "";
  const safeValue = rawValue
    .replace(/[^A-Za-z0-9._-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "")
    .slice(0, 80);
  return safeValue || fallback;
}

function removeOtherClientUpdateInstallers(updateDir, activeInstallDir) {
  const activePath = path.resolve(activeInstallDir);
  try {
    for (const entryName of fs.readdirSync(updateDir)) {
      const entryPath = path.join(updateDir, entryName);
      if (path.resolve(entryPath) === activePath) continue;
      removeClientUpdateInstallPath(entryPath);
    }
  } catch {
    // Temp cache cleanup must not block update downloads.
  }
}

function removeClientUpdateInstallPath(targetPath) {
  try {
    fs.rmSync(targetPath, { force: true, recursive: true });
  } catch {
    // The installer can be temporarily locked by Windows or antivirus; temp cleanup is best effort.
  }
}

module.exports = {
  createDesktopUpdater,
  isTrustedClientUpdateUrl,
  resolveDesktopClientVersion,
};
