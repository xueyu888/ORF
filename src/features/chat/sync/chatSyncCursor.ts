import {
  CHAT_SYNC_PROTOCOL_VERSION,
  parseStoredChatSyncCursor,
  type ChatSyncMode,
  type StoredChatSyncCursor,
} from "../../../domain/chatSync";
import { readJsonStorage, writeJsonStorage } from "../../../utils/clientStorage";
import { registerChatSessionResetHandler } from "../feed/chatFeedSessionCache";
import { getRealtimeClientId } from "../../realtime/realtimeClientId";

// Store `null` explicitly after initial seed so a failed cold-start sync never later inherits another tab's cursor.
const tabChatSyncCursors = new Map<string, StoredChatSyncCursor | null>();
const activeTeamStateByUser = new Map<string, { switchEpoch: number; teamId: string }>();
const activeTeamListeners = new Set<() => void>();

function notifyActiveTeamListeners() {
  for (const listener of activeTeamListeners) {
    listener();
  }
}

function storageSuffix(userId: string, teamId: string) {
  const host = typeof globalThis.window !== "undefined" ? globalThis.window.location?.host?.trim() : "";
  const scopeParts = [userId, getRealtimeClientId(), `p${CHAT_SYNC_PROTOCOL_VERSION}`];
  if (host) scopeParts.push(host);
  scopeParts.push(teamId);
  return scopeParts.join(":");
}

function parseCursorSequence(cursor: string): bigint | null {
  try {
    return BigInt(cursor);
  } catch {
    return null;
  }
}

export function subscribeActiveChatSyncTeam(listener: () => void) {
  activeTeamListeners.add(listener);
  return () => {
    activeTeamListeners.delete(listener);
  };
}

export function getActiveChatSyncTeamId(userId: string | null | undefined): string | null {
  const normalized = userId?.trim();
  if (!normalized) return null;
  return activeTeamStateByUser.get(normalized)?.teamId ?? null;
}

export function getActiveChatSyncTeamSwitchEpoch(userId: string | null | undefined): number {
  const normalized = userId?.trim();
  if (!normalized) return 0;
  return activeTeamStateByUser.get(normalized)?.switchEpoch ?? 0;
}

// Establishes or switches the active authenticated team. Cold-start discovery (null -> A)
// keeps switchEpoch at 0 to avoid resetting an active connection coordinator; switching
// from an established team A to a different team B bumps switchEpoch and notifies subscribers.
export function setActiveChatSyncTeamId(userId: string | null | undefined, teamId: string | null | undefined) {
  const normalizedUser = userId?.trim();
  if (!normalizedUser) return;
  const normalizedTeam = teamId?.trim();
  const existing = activeTeamStateByUser.get(normalizedUser);
  if (!normalizedTeam) {
    if (!existing) return;
    activeTeamStateByUser.delete(normalizedUser);
    notifyActiveTeamListeners();
    return;
  }
  if (!existing) {
    activeTeamStateByUser.set(normalizedUser, { switchEpoch: 0, teamId: normalizedTeam });
    return;
  }
  if (existing.teamId === normalizedTeam) return;
  activeTeamStateByUser.set(normalizedUser, {
    switchEpoch: existing.switchEpoch + 1,
    teamId: normalizedTeam,
  });
  notifyActiveTeamListeners();
}

// Seeds the active team ONLY when none is established yet; never overrides an active team.
export function seedInitialChatSyncTeamId(userId: string | null | undefined, teamId: string | null | undefined) {
  const normalizedUser = userId?.trim();
  const normalizedTeam = teamId?.trim();
  if (!normalizedUser || !normalizedTeam) return;
  if (activeTeamStateByUser.has(normalizedUser)) return;
  activeTeamStateByUser.set(normalizedUser, { switchEpoch: 0, teamId: normalizedTeam });
}

export function shouldCommitChatSyncResult(input: {
  aborted?: boolean;
  currentTeamId: string | null;
  currentTeamSwitchEpoch: number;
  responseTeamId: string;
  startTeamId: string | null;
  startTeamSwitchEpoch: number;
}) {
  if (input.aborted) return false;
  if (input.currentTeamSwitchEpoch !== input.startTeamSwitchEpoch) return false;
  if (input.currentTeamId !== input.startTeamId && input.currentTeamId !== input.responseTeamId) {
    return false;
  }
  return true;
}

export function clearTabChatSyncCursors() {
  tabChatSyncCursors.clear();
  if (activeTeamStateByUser.size > 0) {
    activeTeamStateByUser.clear();
    notifyActiveTeamListeners();
  }
}

registerChatSessionResetHandler(clearTabChatSyncCursors);

export function readChatSyncCursor(userId: string, options: { teamId?: string | null } = {}): StoredChatSyncCursor | null {
  const teamId = options.teamId?.trim() || activeTeamStateByUser.get(userId)?.teamId || null;
  // Unseeded initialization when the authenticated team is not yet known; never fall back to a teamless shared key.
  if (!teamId) return null;
  const key = storageSuffix(userId, teamId);
  if (tabChatSyncCursors.has(key)) {
    return tabChatSyncCursors.get(key) ?? null;
  }
  const stored = readJsonStorage<unknown>("chatSyncCursor", { suffix: key });
  const parsed = stored === null ? null : parseStoredChatSyncCursor(stored);
  const validForScope =
    parsed &&
    parsed.protocolVersion === CHAT_SYNC_PROTOCOL_VERSION &&
    parsed.teamId === teamId
      ? parsed
      : null;
  tabChatSyncCursors.set(key, validForScope);
  return validForScope;
}

export function writeChatSyncCursor(
  userId: string,
  input: { cursor: string; mode?: ChatSyncMode; permissionFingerprint: string; teamId: string },
  options: { teamId?: string | null } = {},
) {
  const teamId = options.teamId?.trim() || input.teamId.trim();
  if (!teamId) return;
  // Cursor persistence never overrides an already-established active team.
  seedInitialChatSyncTeamId(userId, teamId);
  const key = storageSuffix(userId, teamId);
  const record: StoredChatSyncCursor = {
    cursor: input.cursor,
    permissionFingerprint: input.permissionFingerprint,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
    teamId,
  };
  tabChatSyncCursors.set(key, record);

  if (input.mode === "full") {
    writeJsonStorage("chatSyncCursor", record, { suffix: key });
    return;
  }

  const storedRaw = readJsonStorage<unknown>("chatSyncCursor", { suffix: key });
  const stored = storedRaw === null ? null : parseStoredChatSyncCursor(storedRaw);
  if (
    !stored ||
    stored.teamId !== record.teamId ||
    stored.permissionFingerprint !== record.permissionFingerprint ||
    stored.protocolVersion !== record.protocolVersion
  ) {
    writeJsonStorage("chatSyncCursor", record, { suffix: key });
    return;
  }

  const nextSeq = parseCursorSequence(record.cursor);
  const storedSeq = parseCursorSequence(stored.cursor);
  if (nextSeq === null || storedSeq === null || nextSeq > storedSeq) {
    writeJsonStorage("chatSyncCursor", record, { suffix: key });
  }
}
