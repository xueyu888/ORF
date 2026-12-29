import {
  CHAT_SYNC_PROTOCOL_VERSION,
  type ChatSyncEvent,
  type ChatSyncMode,
  type ChatSyncResponse,
  type StoredChatSyncCursor,
} from "../../../domain/chatSync";
import type { ChatSyncChanges, ChatSyncChannelInvalidation } from "../../realtime/chatRealtimeEventBus";
import { chatRealtimeReconciliationScope } from "./chatRealtimeReconciliation";

export const fullChatSyncChanges: ChatSyncChanges = { bootstrap: true, channels: null };

export type ChatSyncCheckpoint = Pick<
  StoredChatSyncCursor,
  "cursor" | "permissionFingerprint" | "teamId"
>;

export type ChatSyncRecoveryResult = {
  changes: ChatSyncChanges;
  checkpoint: ChatSyncCheckpoint;
  mode: ChatSyncMode;
};

type MutableChannelInvalidation = {
  evict: boolean;
  feed: boolean;
  messageIds: Set<string>;
  thread: boolean;
  threadAnyRoot: boolean;
  threadRootMessageIds: Set<string>;
};

function classifyEventThreadTarget(event: ChatSyncEvent): {
  affectsThread: boolean;
  anyRoot: boolean;
  rootMessageId: string | null;
} {
  const metadataRoot = event.metadata?.rootMessageId;
  if (typeof metadataRoot === "string" && metadataRoot.trim()) {
    return { affectsThread: true, anyRoot: false, rootMessageId: metadataRoot.trim() };
  }
  if (event.eventType === "thread.follow.changed" && event.objectId) {
    return { affectsThread: true, anyRoot: false, rootMessageId: event.objectId };
  }
  // A brand-new main channel message (no rootMessageId) cannot belong to an existing open thread.
  if (event.eventType === "message.created") {
    return { affectsThread: false, anyRoot: false, rootMessageId: null };
  }
  // Main message edits/deletions include rootMessageId metadata for replies, so absence means root message.
  if (
    (event.eventType === "message.updated" || event.eventType === "message.deleted") &&
    event.objectType === "message" &&
    event.objectId
  ) {
    return { affectsThread: true, anyRoot: false, rootMessageId: event.objectId };
  }
  // reaction.changed, message.pin.changed, and message.save.changed omit rootMessageId in sync metadata,
  // so replies and root messages both match conservatively across the channel's open thread.
  return { affectsThread: true, anyRoot: true, rootMessageId: null };
}

export function applyChatSyncRecoveryInvalidations(input: {
  evictChannel: (channelId: string) => void;
  forceFull: boolean;
  invalidateBootstrap: () => void;
  invalidatePreviews: (channelIds: string[] | null) => void;
  publishSync: (changes: ChatSyncChanges) => void;
  recordAffectedMessages: (channelId: string, messageIds: ReadonlySet<string>) => void;
  syncChanges: ChatSyncChanges;
}) {
  // Always consume exact per-channel invalidations (including deleted/edited message IDs and
  // archived channel evictions) BEFORE widening to full invalidation after disconnect/reconnect.
  if (input.syncChanges.channels) {
    for (const [channelId, invalidation] of input.syncChanges.channels) {
      if (invalidation.evict) {
        input.evictChannel(channelId);
      } else if (invalidation.messageIds.size > 0) {
        input.recordAffectedMessages(channelId, invalidation.messageIds);
      }
    }
  }
  const effectiveChanges = input.forceFull ? fullChatSyncChanges : input.syncChanges;
  if (effectiveChanges.bootstrap) input.invalidateBootstrap();
  if (effectiveChanges.channels === null) {
    input.invalidatePreviews(null);
  } else if (effectiveChanges.channels.size > 0) {
    const previewIds: string[] = [];
    for (const [channelId, invalidation] of effectiveChanges.channels) {
      if (!invalidation.evict && invalidation.feed) previewIds.push(channelId);
    }
    if (previewIds.length > 0) input.invalidatePreviews(previewIds);
  }
  if (
    effectiveChanges.bootstrap ||
    effectiveChanges.channels === null ||
    effectiveChanges.channels.size > 0
  ) {
    input.publishSync(effectiveChanges);
  }
  return effectiveChanges;
}

export async function resolveChatSyncRecovery(input: {
  fetchPage: (params: {
    cursor?: string;
    permissionFingerprint?: string;
    protocolVersion: number;
    signal?: AbortSignal;
  }) => Promise<ChatSyncResponse>;
  signal?: AbortSignal;
  storedCursor: StoredChatSyncCursor | null;
}): Promise<ChatSyncRecoveryResult> {
  const channels = new Map<string, MutableChannelInvalidation>();
  let bootstrap = false;
  let sawFull = false;
  let cursor = input.storedCursor?.cursor;
  let permissionFingerprint = input.storedCursor?.permissionFingerprint;
  let seedNeedsValidation = input.storedCursor !== null;
  let expectedTeamId: string | null = null;
  let expectedPermissionFingerprint: string | null = null;

  const resetForFullResync = () => {
    cursor = undefined;
    permissionFingerprint = undefined;
    seedNeedsValidation = false;
    expectedTeamId = null;
    expectedPermissionFingerprint = null;
    channels.clear();
    bootstrap = false;
    sawFull = true;
  };

  for (let page = 0; page < 50; page += 1) {
    const response = await input.fetchPage({
      cursor,
      permissionFingerprint,
      protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
      signal: input.signal,
    });
    if (response.protocolVersion !== CHAT_SYNC_PROTOCOL_VERSION) {
      throw new Error("聊天同步协议版本不匹配");
    }
    if (seedNeedsValidation && input.storedCursor) {
      const teamMismatch = response.teamId !== input.storedCursor.teamId;
      const fingerprintMismatch =
        response.mode === "incremental" &&
        response.permissionFingerprint !== input.storedCursor.permissionFingerprint;
      if (teamMismatch || fingerprintMismatch) {
        resetForFullResync();
        continue;
      }
      seedNeedsValidation = false;
    }

    if (
      expectedTeamId !== null &&
      (response.teamId !== expectedTeamId || response.permissionFingerprint !== expectedPermissionFingerprint)
    ) {
      resetForFullResync();
      continue;
    }
    expectedTeamId = response.teamId;
    expectedPermissionFingerprint = response.permissionFingerprint;

    if (response.mode === "full") {
      sawFull = true;
    } else if (cursor !== undefined) {
      const previousSeq = BigInt(cursor);
      const nextSeq = BigInt(response.nextCursor);
      if (response.hasMore && nextSeq <= previousSeq) {
        throw new Error("聊天同步游标未前进");
      }
      if (!response.hasMore && nextSeq < previousSeq) {
        throw new Error("聊天同步游标倒退");
      }
    }

    if (!sawFull) {
      for (const event of response.events) {
        const scope = chatRealtimeReconciliationScope(event.eventType);
        bootstrap ||= scope.bootstrap;
        if (!scope.feed && !scope.thread && event.eventType !== "channel.archived") continue;
        let entry = channels.get(event.channelId);
        if (!entry) {
          entry = {
            evict: false,
            feed: false,
            messageIds: new Set(),
            thread: false,
            threadAnyRoot: false,
            threadRootMessageIds: new Set(),
          };
          channels.set(event.channelId, entry);
        }
        if (event.eventType === "channel.archived") {
          entry.evict = true;
        }
        entry.feed ||= scope.feed;
        const metadataRoot = typeof event.metadata?.rootMessageId === "string" && event.metadata.rootMessageId.trim()
          ? event.metadata.rootMessageId.trim()
          : null;
        if (scope.feed && event.objectType === "message" && event.objectId && !metadataRoot) {
          entry.messageIds.add(event.objectId);
        }
        if (scope.thread) {
          const threadTarget = classifyEventThreadTarget(event);
          if (threadTarget.affectsThread) {
            entry.thread = true;
            if (threadTarget.anyRoot) entry.threadAnyRoot = true;
            else if (threadTarget.rootMessageId) entry.threadRootMessageIds.add(threadTarget.rootMessageId);
          }
        }
      }
    }

    cursor = response.nextCursor;
    permissionFingerprint = response.permissionFingerprint;
    if (response.mode === "full" || !response.hasMore) {
      const mode: ChatSyncMode = sawFull ? "full" : "incremental";
      const normalizedChannels = sawFull
        ? null
        : new Map<string, ChatSyncChannelInvalidation>(
            Array.from(channels.entries(), ([channelId, entry]) => [
              channelId,
              {
                evict: entry.evict,
                feed: entry.feed,
                messageIds: entry.messageIds,
                thread: entry.thread,
                threadRootMessageIds: entry.threadAnyRoot ? null : entry.threadRootMessageIds,
              },
            ]),
          );
      return {
        changes: sawFull
          ? fullChatSyncChanges
          : { bootstrap, channels: normalizedChannels },
        checkpoint: {
          cursor,
          permissionFingerprint,
          teamId: response.teamId,
        },
        mode,
      };
    }
  }

  throw new Error("聊天同步翻页超过上限");
}

export async function resolveChatSyncCheckpoint(input: {
  fetchPage: (params: {
    cursor?: string;
    permissionFingerprint?: string;
    protocolVersion: number;
    signal?: AbortSignal;
  }) => Promise<ChatSyncResponse>;
  signal?: AbortSignal;
  storedCursor: StoredChatSyncCursor | null;
}): Promise<ChatSyncCheckpoint> {
  const result = await resolveChatSyncRecovery(input);
  return result.checkpoint;
}
