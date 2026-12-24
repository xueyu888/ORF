import { applyDesignTokens } from "../../config/designTokens";
import type { AppearanceMode } from "../../domain/settings/personalPreferences";
import { readStorage, writeStorage } from "../../utils/clientStorage";

export type { AppearanceMode } from "../../domain/settings/personalPreferences";
export const defaultAppearanceMode: AppearanceMode = "light";

function parseAppearanceMode(stored: string | null): AppearanceMode | null {
  return stored === "dark" || stored === "light" ? stored : null;
}

export function readCachedAppearanceMode(): AppearanceMode {
  return parseAppearanceMode(readStorage("appearanceMode")) ?? defaultAppearanceMode;
}

export function readCachedUserAppearanceMode(userId: string | null | undefined): AppearanceMode | null {
  if (!userId) return null;
  return parseAppearanceMode(readStorage("userAppearanceMode", { suffix: encodeURIComponent(userId) }));
}

export function cacheConfirmedAppearanceMode(userId: string, appearanceMode: AppearanceMode) {
  if (!userId) return;
  writeStorage("appearanceMode", appearanceMode);
  writeStorage("userAppearanceMode", appearanceMode, { suffix: encodeURIComponent(userId) });
}

export function applyAppearanceModeToDocument(appearanceMode: AppearanceMode) {
  if (typeof document === "undefined") return;
  applyDesignTokens(appearanceMode, document.documentElement);
}

export function initializeAppearanceMode() {
  const appearanceMode = readCachedAppearanceMode();
  applyAppearanceModeToDocument(appearanceMode);
  return appearanceMode;
}
