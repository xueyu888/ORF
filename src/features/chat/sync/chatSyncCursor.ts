import {
  CHAT_SYNC_PROTOCOL_VERSION,
  parseStoredChatSyncCursor,
  type StoredChatSyncCursor,
} from "../../../domain/chatSync";
import { readJsonStorage, writeJsonStorage } from "../../../utils/clientStorage";
import { getRealtimeClientId } from "../../realtime/realtimeClientId";

function storageSuffix(userId: string) {
  return `${userId}:${getRealtimeClientId()}`;
}

export function readChatSyncCursor(userId: string): StoredChatSyncCursor | null {
  const stored = readJsonStorage<unknown>("chatSyncCursor", { suffix: storageSuffix(userId) });
  return stored === null ? null : parseStoredChatSyncCursor(stored);
}

export function writeChatSyncCursor(
  userId: string,
  input: { cursor: string; permissionFingerprint: string; teamId: string },
) {
  const record: StoredChatSyncCursor = {
    cursor: input.cursor,
    permissionFingerprint: input.permissionFingerprint,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
    teamId: input.teamId,
  };
  writeJsonStorage("chatSyncCursor", record, { suffix: storageSuffix(userId) });
}
