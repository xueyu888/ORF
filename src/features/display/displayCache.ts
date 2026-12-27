import {
  userDisplayPreferencesSchema,
  type UserDisplayPreferences,
} from "../../domain/settings/personalPreferences";
import { readJsonStorage, writeJsonStorage } from "../../utils/clientStorage";

export function readCachedDisplayPreferences(userId: string | null): UserDisplayPreferences | null {
  if (!userId) return null;
  const stored = readJsonStorage("userDisplayPreferences", { suffix: encodeURIComponent(userId) });
  const parsed = userDisplayPreferencesSchema.safeParse(stored);
  return parsed.success ? parsed.data : null;
}

export function cacheConfirmedDisplayPreferences(userId: string, display: UserDisplayPreferences) {
  if (!userId) return;
  writeJsonStorage("userDisplayPreferences", display, { suffix: encodeURIComponent(userId) });
}
