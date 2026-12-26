import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildClientUpdateDecision,
  compareReleaseVersions,
  isClientReleaseVersion,
  isTrustedClientUpdateUrl,
  selectClientUpdateAsset,
  selectClientUpdateMirrorFallbackUrl,
  toClientReleaseTag,
  type ClientReleaseInfo,
} from "../src/features/client-updates/clientUpdateModel";

const require = createRequire(import.meta.url);
const {
  desktopUpdateInstallerArgs,
  desktopUpdateInstallerLauncherScript,
  desktopUpdateLauncherExecutable,
  launchDesktopUpdateInstallerAfterExit,
} = require("../clients/desktop/update-installer.cjs") as {
  desktopUpdateInstallerArgs: readonly string[];
  desktopUpdateInstallerLauncherScript: (installerPath: string, processId: number) => string;
  desktopUpdateLauncherExecutable: string;
  launchDesktopUpdateInstallerAfterExit: (installerPath: string, processId: number, spawnProcess: (...args: unknown[]) => EventEmitter & { unref: () => void }) => Promise<void>;
};

const release: ClientReleaseInfo = {
  assets: [
    {
      downloadUrl: "https://github.com/xueyu888/ORF/releases/download/v0.0.2/ORF-0.0.2-win11-x64-setup.exe",
      name: "ORF-0.0.2-win11-x64-setup.exe",
    },
    {
      downloadUrl: "https://github.com/xueyu888/ORF/releases/download/v0.0.2/ORF-v0.0.2-android-preview.apk",
      name: "ORF-v0.0.2-android-preview.apk",
    },
  ],
  body: "release notes",
  htmlUrl: "https://github.com/xueyu888/ORF/releases/tag/v0.0.2",
  isDraft: false,
  isPrerelease: false,
  name: "ORF v0.0.2",
  publishedAt: "2026-06-07T08:00:00.000Z",
  tagName: "v0.0.2",
  version: "0.0.2",
};

test("client update version comparison handles tag prefixes and numeric segments", () => {
  assert.equal(compareReleaseVersions("v0.0.10", "0.0.2") > 0, true);
  assert.equal(compareReleaseVersions("v0.0.2", "0.0.2"), 0);
  assert.equal(compareReleaseVersions("0.0.2-beta.1", "0.0.2") < 0, true);
});

test("client update version tags are normalized before GitHub release lookup", () => {
  assert.equal(isClientReleaseVersion("v0.0.2"), true);
  assert.equal(isClientReleaseVersion("0.0.2-beta.1"), true);
  assert.equal(isClientReleaseVersion("latest"), false);
  assert.equal(isClientReleaseVersion("../v0.0.2"), false);
  assert.equal(toClientReleaseTag("0.0.2"), "v0.0.2");
  assert.equal(toClientReleaseTag("v0.0.2"), "v0.0.2");
});

test("client update selects platform-specific release assets", () => {
  assert.equal(selectClientUpdateAsset(release.assets, "desktop-windows")?.name, "ORF-0.0.2-win11-x64-setup.exe");
  assert.equal(selectClientUpdateAsset(release.assets, "android")?.name, "ORF-v0.0.2-android-preview.apk");
  assert.equal(selectClientUpdateAsset(release.assets, "web"), null);
});

test("client update decision requires a newer compatible release", () => {
  const available = buildClientUpdateDecision({
    currentVersion: "0.0.1",
    platform: "desktop-windows",
    release,
  });
  assert.equal(available.status, "available");

  const current = buildClientUpdateDecision({
    currentVersion: "0.0.2",
    platform: "desktop-windows",
    release,
  });
  assert.equal(current.status, "not_newer");

  const web = buildClientUpdateDecision({
    currentVersion: "0.0.1",
    platform: "web",
    release,
  });
  assert.equal(web.status, "unsupported_platform");
});

test("client update external URLs are restricted to ORF assets and GitHub mirrors", () => {
  assert.equal(isTrustedClientUpdateUrl("https://github.com/xueyu888/ORF/releases/tag/v0.0.2"), true);
  assert.equal(
    isTrustedClientUpdateUrl("https://github.com/xueyu888/ORF/releases/download/v0.0.2/ORF-0.0.2-win11-x64-setup.exe"),
    true,
  );
  assert.equal(
    isTrustedClientUpdateUrl("https://orf-xueyu.duckdns.org:8443/api/client-updates/assets/0.0.2/ORF-0.0.2-win11-x64-setup.exe"),
    true,
  );
  assert.equal(isTrustedClientUpdateUrl("https://github.com/xueyu888/Other/releases/tag/v0.0.2"), false);
  assert.equal(isTrustedClientUpdateUrl("https://orf-xueyu.duckdns.org:8443/api/auth/session"), false);
  assert.equal(isTrustedClientUpdateUrl("https://example.com/xueyu888/ORF/releases/tag/v0.0.2"), false);
});

test("client update install falls back to trusted mirror only after native URL rejection", () => {
  const asset = {
    downloadUrl: "https://orf-xueyu.duckdns.org:8443/api/client-updates/assets/0.0.2/ORF-0.0.2-win11-x64-setup.exe",
    mirrorDownloadUrl: "https://github.com/xueyu888/ORF/releases/download/v0.0.2/ORF-0.0.2-win11-x64-setup.exe",
    name: "ORF-0.0.2-win11-x64-setup.exe",
  };

  assert.equal(
    selectClientUpdateMirrorFallbackUrl(asset, {
      attemptedUrl: asset.downloadUrl,
      reason: "invalid_payload",
    }),
    asset.mirrorDownloadUrl,
  );
  assert.equal(
    selectClientUpdateMirrorFallbackUrl(asset, {
      attemptedUrl: asset.downloadUrl,
      reason: "untrusted_url",
    }),
    asset.mirrorDownloadUrl,
  );
  assert.equal(
    selectClientUpdateMirrorFallbackUrl(asset, {
      attemptedUrl: asset.downloadUrl,
      reason: "installer_download_failed",
    }),
    null,
  );
  assert.equal(
    selectClientUpdateMirrorFallbackUrl({ ...asset, mirrorDownloadUrl: "https://example.com/ORF.exe" }, {
      attemptedUrl: asset.downloadUrl,
      reason: "invalid_payload",
    }),
    null,
  );
  assert.equal(
    selectClientUpdateMirrorFallbackUrl({ ...asset, mirrorDownloadUrl: asset.downloadUrl }, {
      attemptedUrl: asset.downloadUrl,
      reason: "invalid_payload",
    }),
    null,
  );
});

test("Win11 update waits for ORF to exit before showing the NSIS installer with progress", async () => {
  const child = new EventEmitter() as EventEmitter & { unref: () => void; unrefCalled?: boolean };
  child.unref = () => {
    child.unrefCalled = true;
  };
  let spawnCall: { args: string[]; file: string; options: Record<string, unknown> } | null = null;
  const spawnProcess = (file: unknown, args: unknown, options: unknown) => {
    spawnCall = { args: args as string[], file: String(file), options: options as Record<string, unknown> };
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
  const installDir = mkdtempSync(path.join(tmpdir(), "orf-update-installer-test-"));
  const installerPath = path.join(installDir, "ORF-update.exe");
  const launcherPath = `${installerPath}.4242.handoff.js`;

  await launchDesktopUpdateInstallerAfterExit(installerPath, 4242, spawnProcess);

  assert.deepEqual(desktopUpdateInstallerArgs, ["--updated", "--force-run", "--keep-shortcuts"]);
  const launcherScript = desktopUpdateInstallerLauncherScript(installerPath, 4242);
  assert.deepEqual(spawnCall, {
    args: [
      "//Nologo",
      launcherPath,
    ],
    file: desktopUpdateLauncherExecutable,
    options: { detached: true, stdio: "ignore", windowsHide: true },
  });
  assert.match(launcherScript, /Win32_Process WHERE ProcessId =/);
  assert.match(launcherScript, /shell\.Run\(installerCommand, 1, false\)/);
  assert.doesNotMatch(launcherScript, /\/S/);
  assert.doesNotMatch(launcherScript, /PowerShell/i);
  assert.equal(child.unrefCalled, true);
  assert.equal(readFileSync(launcherPath, "utf8"), launcherScript);
  rmSync(installDir, { force: true, recursive: true });
});

test("Win11 visible installer preserves an unambiguous install scope and restarts completed updates", () => {
  const installerInclude = readFileSync(path.resolve("clients/desktop/installer.nsh"), "utf8");
  const buildDesktopScript = readFileSync(path.resolve("scripts/build-desktop-client.mjs"), "utf8");

  assert.match(installerInclude, /!macro customInstallMode/);
  assert.match(installerInclude, /\$hasPerUserInstallation == "1"[\s\S]*\$hasPerMachineInstallation == "0"[\s\S]*\$isForceCurrentInstall "1"/);
  assert.match(installerInclude, /\$hasPerMachineInstallation == "1"[\s\S]*\$hasPerUserInstallation == "0"[\s\S]*\$isForceMachineInstall "1"/);
  assert.match(installerInclude, /!macro customInstall[\s\S]*\$\{isUpdated\}[\s\S]*\$\{StdUtils\.ExecShellAsUser\}[\s\S]*"--updated"[\s\S]*!insertmacro quitSuccess/);
  assert.doesNotMatch(installerInclude, /!insertmacro StartApp/);
  assert.doesNotMatch(installerInclude, /customInstall[\s\S]*\$\{isForceRun\}/);

  // Manual installs default to not creating a desktop shortcut and expose an
  // opt-in checkbox page; in-app updates capture the pre-update desktop icon
  // state before uninstallOldVersion runs and preserve it across both
  // keepShortcuts=true and keepShortcuts=false without falling through to the
  // manual checkbox gate.
  assert.match(buildDesktopScript, /createDesktopShortcut:\s*true/);
  assert.doesNotMatch(buildDesktopScript, /createDesktopShortcut:\s*"always"/);
  assert.match(installerInclude, /!macro customInit[\s\S]*StrCpy \$orfCreateDesktopShortcut "0"[\s\S]*StrCpy \$orfHadDesktopShortcutBeforeInstall "0"/);
  assert.match(
    installerInclude,
    /!undef isNoDesktopShortcut[\s\S]*!macro _orfShouldSkipDesktopShortcut[\s\S]*StrCmp "\$keepShortcuts" "true" \$\{_orfAllowLabel\} 0[\s\S]*StrCmp "\$orfHadDesktopShortcutBeforeInstall" "1" \$\{_orfAllowLabel\} \$\{_orfSkipLabel\}[\s\S]*\$\{_orfManualLabel\}:[\s\S]*StrCmp "\$orfCreateDesktopShortcut" "1" \$\{_orfAllowLabel\} \$\{_orfSkipLabel\}/,
  );
  assert.match(
    installerInclude,
    /\$\{_orfAllowLabel\}:[\s\S]*!if "\$\{_f\}" != ""[\s\S]*Goto \$\{_f\}[\s\S]*!else[\s\S]*Goto \$\{_orfDoneLabel\}[\s\S]*!endif/,
  );
  assert.match(installerInclude, /!macro customPageAfterChangeDir[\s\S]*Page custom orfDesktopShortcutPageCreate orfDesktopShortcutPageLeave/);
  assert.match(
    installerInclude,
    /Function orfDesktopShortcutPageCreate[\s\S]*\$\{If\} \$\{isUpdated\}[\s\S]*!insertmacro setLinkVars[\s\S]*\$\{FileExists\} "\$oldDesktopLink"[\s\S]*\$\{FileExists\} "\$newDesktopLink"[\s\S]*StrCpy \$orfHadDesktopShortcutBeforeInstall "1"[\s\S]*Abort[\s\S]*\$\{NSD_CreateCheckbox\}[\s\S]*在桌面创建 \$\{SHORTCUT_NAME\} 快捷方式/,
  );
  assert.match(installerInclude, /\$\{If\} \$orfCreateDesktopShortcut == "1"[\s\S]*\$\{NSD_Check\}[\s\S]*\$\{Else\}[\s\S]*\$\{NSD_Uncheck\}/);
});

test("Win11 desktop shortcut NSIS gate handles all update, keepShortcuts, manual, and CLI states without empty-jump fallthrough", () => {
  const installerInclude = readFileSync(path.resolve("clients/desktop/installer.nsh"), "utf8");
  const macroMatch = installerInclude.match(
    /!macro _orfShouldSkipDesktopShortcut _a _b _t _f\r?\n([\s\S]*?)\r?\n\s*!macroend/,
  );
  assert.ok(macroMatch, "Expected _orfShouldSkipDesktopShortcut macro in clients/desktop/installer.nsh");

  function expandMacro(targetTrue: string, targetFalse: string): string[] {
    const rawLines = macroMatch![1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const defines = new Map<string, string>([
      ["_t", targetTrue],
      ["_f", targetFalse],
    ]);
    const out: string[] = [];
    const stack: { active: boolean; branchTaken: boolean }[] = [];
    const isActive = () => stack.every((frame) => frame.active);
    const sub = (text: string) =>
      text.replace(/\$\{([^}]+)\}/g, (full, name: string) => defines.get(name) ?? full);

    for (const rawLine of rawLines) {
      const ifMatch = rawLine.match(/^!if\s+"([^"]*)"\s*(==|!=)\s*"([^"]*)"$/);
      if (ifMatch) {
        const lhs = sub(ifMatch[1]);
        const rhs = sub(ifMatch[3]);
        const cond = ifMatch[2] === "==" ? lhs === rhs : lhs !== rhs;
        const parentActive = isActive();
        stack.push({ active: parentActive && cond, branchTaken: cond });
        continue;
      }
      if (rawLine === "!else") {
        const top = stack[stack.length - 1];
        assert.ok(top);
        const parentActive = stack.slice(0, -1).every((frame) => frame.active);
        top.active = parentActive && !top.branchTaken;
        top.branchTaken = true;
        continue;
      }
      if (rawLine === "!endif") {
        stack.pop();
        continue;
      }
      if (!isActive()) continue;
      const defMatch = rawLine.match(/^!define\s+(\S+)\s+(\S+)$/);
      if (defMatch) {
        defines.set(defMatch[1], defMatch[2].replace(/\$\{__LINE__\}/g, "1"));
        continue;
      }
      if (rawLine.startsWith("!undef ")) continue;
      out.push(sub(rawLine));
    }
    return out;
  }

  function simulateIfNot(state: {
    checkbox: boolean;
    cliNoDesktop: boolean;
    hadBefore: boolean;
    keepShortcuts: boolean;
    updated: boolean;
  }): boolean {
    const instructions = [...expandMacro("__SKIP__", ""), "ENTER_ADD_DESKTOP_LINK", "__SKIP__:"];
    const labels = new Map<string, number>();
    instructions.forEach((line, index) => {
      if (line.endsWith(":")) labels.set(line.slice(0, -1), index);
    });
    const vars: Record<string, string> = {
      $R9: "",
      $keepShortcuts: state.keepShortcuts ? "true" : "false",
      $orfCreateDesktopShortcut: state.checkbox ? "1" : "0",
      $orfHadDesktopShortcutBeforeInstall: state.hadBefore ? "1" : "0",
    };
    let ip = 0;
    for (let steps = 0; steps < 100 && ip < instructions.length; steps++) {
      const line = instructions[ip];
      if (line.endsWith(":")) {
        ip++;
        continue;
      }
      if (line === "ENTER_ADD_DESKTOP_LINK") return true;
      const paramMatch = line.match(/^\$\{StdUtils\.TestParameter\}\s+\$R9\s+"([^"]+)"$/);
      if (paramMatch) {
        vars.$R9 =
          (paramMatch[1] === "no-desktop-shortcut" ? state.cliNoDesktop : state.updated)
            ? "true"
            : "false";
        ip++;
        continue;
      }
      const cmpMatch = line.match(/^StrCmp\s+"([^"]+)"\s+"([^"]+)"\s+(\S+)\s+(\S+)$/);
      if (cmpMatch) {
        const lhs = vars[cmpMatch[1]] ?? cmpMatch[1];
        const rhs = vars[cmpMatch[2]] ?? cmpMatch[2];
        const target = lhs === rhs ? cmpMatch[3] : cmpMatch[4];
        if (target === "0") {
          ip++;
        } else {
          const nextIp = labels.get(target);
          assert.notEqual(nextIp, undefined, `Unknown jump target ${target}`);
          ip = nextIp!;
        }
        continue;
      }
      const gotoMatch = line.match(/^Goto\s+(\S+)$/);
      if (gotoMatch) {
        const nextIp = labels.get(gotoMatch[1]);
        assert.notEqual(nextIp, undefined, `Unknown Goto target ${gotoMatch[1]}`);
        ip = nextIp!;
        continue;
      }
      assert.fail(`Unexpected NSIS instruction: ${line}`);
    }
    return false;
  }

  for (const cliNoDesktop of [false, true]) {
    for (const updated of [false, true]) {
      for (const keepShortcuts of [false, true]) {
        for (const hadBefore of [false, true]) {
          for (const checkbox of [false, true]) {
            const state = { checkbox, cliNoDesktop, hadBefore, keepShortcuts, updated };
            const expectedAllow = cliNoDesktop
              ? false
              : updated
                ? keepShortcuts || hadBefore
                : checkbox;
            assert.equal(
              simulateIfNot(state),
              expectedAllow,
              `Unexpected desktop shortcut gate result for ${JSON.stringify(state)}`,
            );
          }
        }
      }
    }
  }
});
