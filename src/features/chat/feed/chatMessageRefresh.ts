import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent, type AuthSessionSnapshot } from "../../../state/authSessionGuard";
import { ApiError, getChatMessage } from "../../../state/apiClient";
import type { ChatMessage } from "../../../types/orf";
import {
  getActiveChatSyncTeamId,
  getActiveChatSyncTeamSwitchEpoch,
  subscribeActiveChatSyncTeam,
} from "../sync/chatSyncCursor";
import { registerChatSessionResetHandler } from "./chatFeedSessionCache";
import {
  beginChatMessageSyncRequest,
  finishChatMessageSyncRequest,
  isChatMessageUnavailableForSyncRequest,
  publishChatMessageRefresh,
  publishChatUnavailableMessages,
} from "./chatMessageSyncTracker";
import { chatMessagePendingSend } from "./chatModels";

export type ChatMessageRefreshOutcome = "active" | "deleted" | "failed" | "forbidden" | "skipped" | "unavailable";

const maxAttemptedRefreshEntries = 512;
const refreshCooldownMs = 15_000;
const inFlightRefreshes = new Map<string, Promise<ChatMessageRefreshOutcome>>();
const attemptedRefreshUntil = new Map<string, number>();

function resetChatMessageRefreshes() {
  inFlightRefreshes.clear();
  attemptedRefreshUntil.clear();
}

function recordRefreshAttempt(key: string, retryAfterMs: number) {
  attemptedRefreshUntil.delete(key);
  attemptedRefreshUntil.set(key, retryAfterMs);
  if (attemptedRefreshUntil.size > maxAttemptedRefreshEntries) {
    const oldest = attemptedRefreshUntil.keys().next().value;
    if (oldest) attemptedRefreshUntil.delete(oldest);
  }
}

function isRefreshScopeCurrent(
  authSession: AuthSessionSnapshot,
  startTeamId: string | null,
  startTeamSwitchEpoch: number,
) {
  if (!isAuthSessionSnapshotCurrent(authSession)) return false;
  const currentTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(authSession.userId);
  if (currentTeamSwitchEpoch !== startTeamSwitchEpoch) return false;
  if (startTeamId !== null && getActiveChatSyncTeamId(authSession.userId) !== startTeamId) {
    return false;
  }
  return true;
}

registerChatSessionResetHandler(resetChatMessageRefreshes);
subscribeActiveChatSyncTeam(resetChatMessageRefreshes);

export function refreshChatMessage(
  message: Pick<ChatMessage, "channelId" | "id"> & Partial<ChatMessage>,
  options: { force?: boolean; requireFreshAfterCall?: boolean } = {},
): Promise<ChatMessageRefreshOutcome> {
  if (chatMessagePendingSend(message as ChatMessage)) return Promise.resolve("skipped");
  const authSession = getActiveAuthSessionSnapshot();
  if (!authSession.userId) return Promise.resolve("skipped");
  const startTeamId = getActiveChatSyncTeamId(authSession.userId);
  const startTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(authSession.userId);
  const key = `${authSession.generation}:t${startTeamSwitchEpoch}:${authSession.userId}:${message.channelId}:${message.id}`;
  const existing = inFlightRefreshes.get(key);
  if (existing && !options.requireFreshAfterCall) return existing;
  const blockedUntil = attemptedRefreshUntil.get(key);
  if (!options.force && blockedUntil !== undefined && blockedUntil > Date.now()) {
    return Promise.resolve("skipped");
  }

  const requestSeq = beginChatMessageSyncRequest();
  const request: Promise<ChatMessageRefreshOutcome> = getChatMessage({ channelId: message.channelId, messageId: message.id })
    .then(({ message: refreshed }): ChatMessageRefreshOutcome => {
      if (!isRefreshScopeCurrent(authSession, startTeamId, startTeamSwitchEpoch)) return "skipped";
      if (refreshed.id !== message.id) return "failed";
      const unavailable = isChatMessageUnavailableForSyncRequest(refreshed.id, requestSeq);
      if (refreshed.channelId === message.channelId) {
        publishChatMessageRefresh([refreshed], requestSeq, { actorUserId: authSession.userId ?? undefined, channelId: message.channelId });
      }
      if (unavailable) return "unavailable";
      return refreshed.deletedAt || refreshed.rootMessageId ? "deleted" : "active";
    })
    .catch((error): ChatMessageRefreshOutcome => {
      if (
        isRefreshScopeCurrent(authSession, startTeamId, startTeamSwitchEpoch) &&
        error instanceof ApiError &&
        [403, 404, 410].includes(error.status)
      ) {
        publishChatUnavailableMessages(message.channelId, [message.id], {
          actorUserId: authSession.userId ?? undefined,
          excludeRequestSeq: requestSeq,
          revokeSync: error.status === 403,
        });
        return error.status === 403 ? "forbidden" : "unavailable";
      }
      return isRefreshScopeCurrent(authSession, startTeamId, startTeamSwitchEpoch) ? "failed" : "skipped";
    })
    .then((outcome) => {
      if (inFlightRefreshes.get(key) === request && outcome !== "skipped") {
        const retryable = outcome === "active" || outcome === "failed";
        recordRefreshAttempt(key, retryable ? Date.now() + refreshCooldownMs : Infinity);
      }
      return outcome;
    })
    .finally(() => {
      finishChatMessageSyncRequest(requestSeq);
      if (inFlightRefreshes.get(key) === request) {
        inFlightRefreshes.delete(key);
      }
    });

  inFlightRefreshes.set(key, request);
  return request;
}

export function refreshChatMessageForReadRecovery(
  channelId: string,
  messageId: string,
): Promise<ChatMessageRefreshOutcome> {
  return refreshChatMessage({ channelId, id: messageId }, { force: true, requireFreshAfterCall: true });
}

export function refreshChatAttachmentMessage(
  message: Pick<ChatMessage, "channelId" | "id"> & Partial<ChatMessage>,
  options: { force?: boolean } = {},
): Promise<void> {
  return refreshChatMessage(message, options).then(() => undefined);
}
