import type { ChatMessage, ChatUnreadTarget } from "../../../types/orf";
import {
  acknowledgeSessionPendingThreadReplies,
  chatFeedInvalidationGeneration,
  chatFeedSessionSnapshots,
  evictUnavailableChatFeedMessages,
  notifyChatFeedSnapshotChanged,
  registerChatSessionResetHandler,
} from "./chatFeedSessionCache";
import {
  acknowledgeConfirmedMessagesInSnapshot,
  allChatMessageMutationFields,
  applyProtectedFieldEntries,
  chatMessagePendingSend,
  isChatFeedSnapshotAtCompleteTail,
  promoteReconciledLatestWindow,
  mergeConfirmedChatMessage,
  optimisticToggleChatReaction,
  type ChatMessageMutationField,
  type ChatMessageProtectedFieldEntry,
  type ChatMessageProtectedFieldSources,
} from "./chatModels";

type TrackedFieldEntry = {
  emojiName?: string;
  field: ChatMessageMutationField;
  message: ChatMessage;
  seq: number;
};

type TrackedContentEntry = {
  message: ChatMessage;
  protectUntilSeq: number;
};

type TrackedThreadFollowEntry = {
  following: boolean;
  seq: number;
};

type TrackedConfirmedThreadReplyEntry = {
  authoritativeSeq: number;
  message: ChatMessage;
  seq: number;
};

type PendingFieldOptimistic = {
  mutationSeq: number;
  valueMessage: ChatMessage;
};

type InFlightFieldMutationState = {
  confirmedBaseline: ChatMessage;
  inFlightCount: number;
  latestConfirmedAckSeq: number;
  latestConfirmedPatchSeq: number;
  latestConfirmedReadSeq: number;
  pendingOptimistic: PendingFieldOptimistic[];
};

type PendingOptimisticReaction = {
  emojiName: string;
  mutationSeq: number;
  reacting: boolean;
};

type InFlightReactionState = {
  actorUserId?: string;
  confirmedEmojiSeq: Map<string, number>;
  confirmedMessage: ChatMessage;
  confirmedSelfAck: boolean | null;
  confirmedSelfAckSeenSelfEmojis: ReadonlySet<string> | null;
  confirmedSelfAckSeq: number;
  inFlightCount: number;
  latestAuthoritativeMessage: ChatMessage | null;
  latestAuthoritativeSeq: number;
  pendingOptimistic: PendingOptimisticReaction[];
};

export type ChatMessageSyncView = "refresh" | "feed" | "mutation" | "panel" | "rollback" | "thread";

type AuthoritativeMessagesListener = (
  messages: readonly ChatMessage[],
  sourceView: ChatMessageSyncView,
  actorUserId?: string,
  mutationFields?: readonly ChatMessageMutationField[],
  reactionEmojiName?: string,
  requestSeq?: number,
) => void;

export type ChatUnavailableMessagesEvent = {
  actorUserId?: string;
  channelId: string;
  messageIds: ReadonlySet<string>;
  requestSeq?: number;
  revokeSync: boolean;
};

type UnavailableMessagesListener = (event: ChatUnavailableMessagesEvent) => void;

export type ChatMessageSyncScope = {
  begin: (kind?: "latest") => number;
  afterLatest: (run: () => void) => void;
  finish: (requestSeq: number) => void;
  isActive: (requestSeq: number) => boolean;
  releaseAll: () => void;
};

// Monotonic across the runtime lifetime so an old auth session's delayed `finally`
// can never collide with or release a newly signed-in session's sync request seq.
let syncSeq = 0;
const inFlightSyncRequests = new Set<number>();
const latestPageCommittedSeqByChannel = new Map<string, number>();
const trackedContentByMessageId = new Map<string, TrackedContentEntry>();
const trackedFieldsByMessageId = new Map<string, Map<string, TrackedFieldEntry>>();
const trackedThreadFollowByRootId = new Map<string, TrackedThreadFollowEntry>();
const trackedConfirmedThreadRepliesByRootId = new Map<string, Map<string, TrackedConfirmedThreadReplyEntry>>();
const inFlightFieldMutationByKey = new Map<string, InFlightFieldMutationState>();
const inFlightReactionStateByMessageId = new Map<string, InFlightReactionState>();
const trackedUnavailableByMessageId = new Map<string, number>();
const authoritativeMessagesListeners = new Set<AuthoritativeMessagesListener>();
const unavailableMessagesListeners = new Set<UnavailableMessagesListener>();

function fieldKey(field: ChatMessageMutationField, emojiName?: string) {
  return field === "selfReaction" && emojiName ? `${field}:${emojiName}` : field;
}

function minInFlightSyncSeq() {
  let minSeq = Number.POSITIVE_INFINITY;
  for (const seq of inFlightSyncRequests) {
    if (seq < minSeq) minSeq = seq;
  }
  return minSeq;
}

function maxInFlightSyncSeqExcluding(excludeSeq?: number) {
  let maxSeq = 0;
  for (const seq of inFlightSyncRequests) {
    if (seq !== excludeSeq && seq > maxSeq) maxSeq = seq;
  }
  return maxSeq;
}

function pruneCompletedTrackedState() {
  if (inFlightSyncRequests.size === 0) {
    trackedContentByMessageId.clear();
    trackedFieldsByMessageId.clear();
    trackedThreadFollowByRootId.clear();
    trackedConfirmedThreadRepliesByRootId.clear();
    trackedUnavailableByMessageId.clear();
    return;
  }
  const minSeq = minInFlightSyncSeq();
  for (const [messageId, entry] of trackedContentByMessageId) {
    if (entry.protectUntilSeq < minSeq) trackedContentByMessageId.delete(messageId);
  }
  for (const [messageId, protectUntilSeq] of trackedUnavailableByMessageId) {
    if (protectUntilSeq < minSeq) trackedUnavailableByMessageId.delete(messageId);
  }
  for (const [messageId, fieldMap] of trackedFieldsByMessageId) {
    for (const [key, entry] of fieldMap) {
      if (entry.seq <= minSeq) fieldMap.delete(key);
    }
    if (fieldMap.size === 0) trackedFieldsByMessageId.delete(messageId);
  }
  for (const [rootMessageId, entry] of trackedThreadFollowByRootId) {
    if (entry.seq <= minSeq) trackedThreadFollowByRootId.delete(rootMessageId);
  }
  for (const [rootMessageId, replyMap] of trackedConfirmedThreadRepliesByRootId) {
    for (const [replyId, entry] of replyMap) {
      if (entry.seq <= minSeq) replyMap.delete(replyId);
    }
    if (replyMap.size === 0) trackedConfirmedThreadRepliesByRootId.delete(rootMessageId);
  }
}

function recordMonotonicContent(message: ChatMessage, excludeRequestSeq?: number) {
  if (chatMessagePendingSend(message) || (!message.deletedAt && !message.editedAt)) return;
  const targetMaxSeq = maxInFlightSyncSeqExcluding(excludeRequestSeq);
  if (targetMaxSeq <= 0) return;
  const existing = trackedContentByMessageId.get(message.id);
  const merged = existing ? mergeConfirmedChatMessage(existing.message, message, ["content"]) : message;
  trackedContentByMessageId.set(message.id, {
    message: merged,
    protectUntilSeq: existing ? Math.max(existing.protectUntilSeq, targetMaxSeq) : targetMaxSeq,
  });
}

export function subscribeChatAuthoritativeMessages(listener: AuthoritativeMessagesListener) {
  authoritativeMessagesListeners.add(listener);
  return () => {
    authoritativeMessagesListeners.delete(listener);
  };
}

export function subscribeChatUnavailableMessages(listener: UnavailableMessagesListener) {
  unavailableMessagesListeners.add(listener);
  return () => {
    unavailableMessagesListeners.delete(listener);
  };
}

export function isChatMessageUnavailableForSyncRequest(messageId: string, requestSeq?: number): boolean {
  if (requestSeq === undefined) return false;
  const protectUntilSeq = trackedUnavailableByMessageId.get(messageId);
  return protectUntilSeq !== undefined && requestSeq <= protectUntilSeq;
}

export function filterChatMessagesUnavailableForSyncRequest<T>(
  items: readonly T[],
  getId: (item: T) => string,
  requestSeq?: number,
): T[] {
  if (requestSeq === undefined || trackedUnavailableByMessageId.size === 0 || items.length === 0) {
    return items as T[];
  }
  let filtered = false;
  const next: T[] = [];
  for (const item of items) {
    if (isChatMessageUnavailableForSyncRequest(getId(item), requestSeq)) {
      filtered = true;
      continue;
    }
    next.push(item);
  }
  return filtered ? next : (items as T[]);
}

export function publishChatUnavailableMessages(
  channelId: string,
  messageIds: Iterable<string>,
  options: { actorUserId?: string; excludeRequestSeq?: number; revokeSync?: boolean } = {},
) {
  const idSet = new Set<string>();
  for (const id of messageIds) {
    if (id) idSet.add(id);
  }
  if (idSet.size === 0) return;
  const targetMaxSeq = maxInFlightSyncSeqExcluding(options.excludeRequestSeq);
  if (targetMaxSeq > 0) {
    for (const id of idSet) {
      const existing = trackedUnavailableByMessageId.get(id) ?? 0;
      if (targetMaxSeq > existing) {
        trackedUnavailableByMessageId.set(id, targetMaxSeq);
      }
    }
  }
  const revokeSync = Boolean(options.revokeSync);
  const event: ChatUnavailableMessagesEvent = {
    actorUserId: options.actorUserId,
    channelId,
    messageIds: idSet,
    requestSeq: options.excludeRequestSeq,
    revokeSync,
  };
  // Remove forbidden rows first. Only a verified, deferred page needs a chance to
  // merge its remaining rows before a 403 invalidates the cache preview.
  const settleBeforeRevocation = revokeSync && event.requestSeq !== undefined &&
    chatFeedSessionSnapshots().get(channelId)?.latestWindowSynced;
  try {
    evictUnavailableChatFeedMessages(channelId, idSet, { revokeSync: revokeSync && !settleBeforeRevocation });
    for (const listener of unavailableMessagesListeners) listener(event);
  } finally {
    if (settleBeforeRevocation) evictUnavailableChatFeedMessages(channelId, idSet, { revokeSync });
  }
}

export function broadcastChatAuthoritativeMessages(
  messages: readonly ChatMessage[],
  sourceView: ChatMessageSyncView,
  options: {
    actorUserId?: string;
    mutationFields?: readonly ChatMessageMutationField[];
    protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
    reactionEmojiName?: string;
    requestSeq?: number;
  } = {},
) {
  if (messages.length === 0 || authoritativeMessagesListeners.size === 0) return;
  const resolved: ChatMessage[] = [];
  for (const message of messages) {
    if (chatMessagePendingSend(message)) continue;
    const entries = options.protectedFieldsByMessageId?.get(message.id);
    resolved.push(entries?.length ? applyProtectedFieldEntries(message, entries, options.actorUserId) : message);
  }
  if (resolved.length === 0) return;
  for (const listener of authoritativeMessagesListeners) {
    listener(resolved, sourceView, options.actorUserId, options.mutationFields, options.reactionEmojiName, options.requestSeq);
  }
}

// Refresh matching rows in every view without replacing the active window or inserting missing rows.
export function publishChatMessageRefresh(
  messages: ChatMessage[],
  requestSeq: number,
  scope: { actorUserId?: string; channelId: string },
) {
  const availableMessages = filterChatMessagesUnavailableForSyncRequest(
    messages,
    (message) => message.id,
    requestSeq,
  );
  if (availableMessages.length) {
    const fields = collectChatMessageProtectedFields(availableMessages, requestSeq, scope);
    observeChatAuthoritativeMessages(availableMessages, requestSeq, scope);
    broadcastChatAuthoritativeMessages(availableMessages, "refresh", { ...fields, requestSeq });
  }
  if (availableMessages !== messages) {
    // Only the deletion evidence can cross the eviction boundary, never the row itself.
    const deletedIds = messages.filter(m => m.deletedAt && m.channelId === scope.channelId &&
      isChatMessageUnavailableForSyncRequest(m.id, requestSeq)).map(m => m.id);
    if (deletedIds.length) publishChatUnavailableMessages(scope.channelId, deletedIds, {
      actorUserId: scope.actorUserId, excludeRequestSeq: requestSeq,
    });
  }
  return availableMessages;
}

export function resetChatMessageSyncTracker() {
  inFlightSyncRequests.clear();
  latestPageCommittedSeqByChannel.clear();
  trackedContentByMessageId.clear();
  trackedFieldsByMessageId.clear();
  trackedThreadFollowByRootId.clear();
  trackedConfirmedThreadRepliesByRootId.clear();
  trackedUnavailableByMessageId.clear();
  inFlightFieldMutationByKey.clear();
  inFlightReactionStateByMessageId.clear();
}

registerChatSessionResetHandler(resetChatMessageSyncTracker);

export function beginChatMessageSyncRequest() {
  const requestSeq = ++syncSeq;
  inFlightSyncRequests.add(requestSeq);
  return requestSeq;
}

export function finishChatMessageSyncRequest(requestSeq: number) {
  if (!inFlightSyncRequests.delete(requestSeq)) return;
  pruneCompletedTrackedState();
}

export function createChatMessageSyncScope(): ChatMessageSyncScope {
  const activeSeqs = new Map<number, "latest" | undefined>();
  let onIdle: (() => void) | undefined;
  const drain = () => {
    if (!onIdle || [...activeSeqs.values()].includes("latest")) return;
    const run = onIdle;
    onIdle = undefined;
    run();
  };
  return {
    afterLatest(run) {
      onIdle = run;
      drain();
    },
    begin(kind) {
      const requestSeq = beginChatMessageSyncRequest();
      activeSeqs.set(requestSeq, kind);
      return requestSeq;
    },
    finish(requestSeq: number) {
      // Give the coordinator its turn to start a queued reconciliation before falling back.
      if (onIdle && activeSeqs.get(requestSeq) === "latest") setTimeout(drain, 0);
      activeSeqs.delete(requestSeq);
      finishChatMessageSyncRequest(requestSeq);
    },
    isActive(requestSeq: number) {
      return activeSeqs.has(requestSeq);
    },
    releaseAll() {
      onIdle = undefined;
      for (const requestSeq of activeSeqs.keys()) {
        finishChatMessageSyncRequest(requestSeq);
      }
      activeSeqs.clear();
    },
  };
}

type ChatContextResponse = { messages: ChatMessage[] } | { target: ChatUnreadTarget };

export function createChatContextRequest(
  channelId: string,
  scope: ChatMessageSyncScope,
  options: {
    mode: "explicit" | "restore" | "preview";
    isCurrent: () => boolean;
    ownsViewport: () => boolean;
    acknowledge: (messages: ChatMessage[], requestSeq: number) => void;
    confirm: (response: ChatContextResponse) => void;
    onExhausted: (requestSeq: number) => void;
  },
) {
  let requestSeq = scope.begin();
  let generation = chatFeedInvalidationGeneration(channelId);
  let attempt: "initial" | "retry" | "anchor" = "initial";
  const status = () => {
    if (!scope.isActive(requestSeq) || !options.isCurrent()) return "aborted";
    const invalidated = generation !== chatFeedInvalidationGeneration(channelId);
    if (!options.ownsViewport()) {
      // A scrolled silent restore can verify the live anchor once, never reclaim the old position.
      if (options.mode === "restore") return !invalidated ? "current" : attempt === "anchor" ? "exhausted" : "anchor";
      if (options.mode === "explicit" || invalidated || attempt !== "initial") return "aborted";
    }
    return !invalidated ? "current" : attempt === "initial" ? "retry" : "exhausted";
  };
  return {
    get requestSeq() { return requestSeq; },
    current: () => status() === "current",
    finish: () => scope.finish(requestSeq),
    async load<T extends ChatContextResponse>(fetchContext: () => Promise<T>): Promise<T | undefined> {
      for (;;) {
        let value: T | undefined;
        try {
          value = await fetchContext();
        } catch (error) {
          if (status() === "current") throw error;
        }
        // A superseded window can still confirm pending sends in the same session.
        if (value && "messages" in value) options.acknowledge(value.messages, requestSeq);
        else if (value?.target.kind === "main") options.acknowledge(value.target.context.messages, requestSeq);
        const outcome = status();
        switch (outcome) {
          case "current":
            if (value) options.confirm(value);
            return value;
          case "aborted":
            return;
          case "exhausted":
            options.onExhausted(requestSeq);
            return;
          case "anchor":
          case "retry":
            attempt = outcome;
            scope.finish(requestSeq);
            requestSeq = scope.begin();
            generation = chatFeedInvalidationGeneration(channelId);
        }
      }
    },
  };
}

// A live reconciliation may finish before the context retry. Neither a preview from
// a previous visit nor a page invalidated again may finish this positioning intent.
export function reconciledChatLatestWindowSince(channelId: string, requestSeq: number) {
  if ((latestPageCommittedSeqByChannel.get(channelId) ?? 0) < requestSeq) return;
  const snapshot = chatFeedSessionSnapshots().get(channelId);
  if (!snapshot?.syncedAt) return;
  const promoted = promoteReconciledLatestWindow(snapshot);
  if (promoted !== snapshot) return promoted;
  if (snapshot.windowKind === "latest" && isChatFeedSnapshotAtCompleteTail(snapshot)) return snapshot;
}

export function commitChatLatestPageSyncSeq(channelId: string, requestSeq?: number) {
  if (requestSeq === undefined) return;
  const previous = latestPageCommittedSeqByChannel.get(channelId) ?? 0;
  if (requestSeq > previous) {
    latestPageCommittedSeqByChannel.set(channelId, requestSeq);
  }
}

export function recordChatMessageMutation(
  message: ChatMessage,
  fields: readonly ChatMessageMutationField[],
  reactionEmojiName?: string,
  explicitSeq?: number,
) {
  if (chatMessagePendingSend(message) || fields.length === 0) return;
  const nextSeq = explicitSeq ?? ++syncSeq;
  if (inFlightSyncRequests.size === 0) return;
  if (message.deletedAt || message.editedAt) {
    recordMonotonicContent(message);
  }
  const reversibleFields = fields.filter((field) => field !== "content");
  if (reversibleFields.length === 0) return;
  let fieldMap = trackedFieldsByMessageId.get(message.id);
  if (!fieldMap) {
    fieldMap = new Map();
    trackedFieldsByMessageId.set(message.id, fieldMap);
  }
  for (const field of reversibleFields) {
    const emojiName = field === "selfReaction" ? reactionEmojiName : undefined;
    const key = fieldKey(field, emojiName);
    const existing = fieldMap.get(key);
    if (!existing || existing.seq <= nextSeq) {
      fieldMap.set(key, { emojiName, field, message, seq: nextSeq });
    }
  }
}

export type ChatFieldSettlementDecision =
  | {
      confirmedMessage: ChatMessage;
      displayMessage: ChatMessage;
      hasPendingOverlay: boolean;
      kind: "applyResponse";
    }
  | { kind: "ignore" };

export type ChatFieldRevertDecision =
  | {
      kind: "apply";
      message: ChatMessage;
      sourceView: "mutation" | "rollback";
    }
  | { kind: "none" };

function latestActiveFieldOptimistic(state: InFlightFieldMutationState): PendingFieldOptimistic | null {
  for (let index = state.pendingOptimistic.length - 1; index >= 0; index -= 1) {
    const remaining = state.pendingOptimistic[index]!;
    if (
      remaining.mutationSeq > state.latestConfirmedPatchSeq &&
      remaining.mutationSeq > state.latestConfirmedReadSeq
    ) {
      return remaining;
    }
  }
  return null;
}

export function hasPendingChatFieldCollectionRetention(messageId: string, field: "pin" | "save"): boolean {
  const state = inFlightFieldMutationByKey.get(`${messageId}:${field}`);
  if (!state || state.pendingOptimistic.length === 0) return false;
  if (latestActiveFieldOptimistic(state) !== null) return true;
  return state.pendingOptimistic.some((entry) => (
    entry.mutationSeq > state.latestConfirmedPatchSeq &&
    (field === "save" ? Boolean(entry.valueMessage.savedByCurrentUser) : Boolean(entry.valueMessage.pinnedAt))
  ));
}

export function beginChatFieldMutation(
  message: ChatMessage,
  field: "pin" | "save",
  optimisticMessage: ChatMessage,
) {
  const mutationSeq = ++syncSeq;
  const key = `${message.id}:${field}`;
  let state = inFlightFieldMutationByKey.get(key);
  if (!state) {
    state = {
      confirmedBaseline: message,
      inFlightCount: 0,
      latestConfirmedAckSeq: 0,
      latestConfirmedPatchSeq: 0,
      latestConfirmedReadSeq: 0,
      pendingOptimistic: [],
    };
    inFlightFieldMutationByKey.set(key, state);
  }
  const ownedState = state;
  ownedState.inFlightCount += 1;
  ownedState.pendingOptimistic.push({ mutationSeq, valueMessage: optimisticMessage });
  const removePending = () => {
    const index = ownedState.pendingOptimistic.findIndex((entry) => entry.mutationSeq === mutationSeq);
    if (index >= 0) ownedState.pendingOptimistic.splice(index, 1);
  };
  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      const current = inFlightFieldMutationByKey.get(key);
      if (current !== ownedState) return;
      removePending();
      ownedState.inFlightCount -= 1;
      if (ownedState.inFlightCount <= 0) {
        inFlightFieldMutationByKey.delete(key);
      }
    },
    resolveConfirm(responseMessage: ChatMessage): ChatFieldSettlementDecision {
      const current = inFlightFieldMutationByKey.get(key);
      if (current !== ownedState) {
        recordChatMessageMutation(responseMessage, [field]);
        return {
          confirmedMessage: responseMessage,
          displayMessage: responseMessage,
          hasPendingOverlay: false,
          kind: "applyResponse",
        };
      }
      removePending();
      if (mutationSeq < ownedState.latestConfirmedPatchSeq) {
        return { kind: "ignore" };
      }
      const confirmSeq = ++syncSeq;
      ownedState.latestConfirmedPatchSeq = mutationSeq;
      ownedState.latestConfirmedAckSeq = Math.max(ownedState.latestConfirmedAckSeq, confirmSeq);
      ownedState.confirmedBaseline = mergeConfirmedChatMessage(ownedState.confirmedBaseline, responseMessage, [field]);
      recordChatMessageMutation(responseMessage, [field], undefined, confirmSeq);
      const activeOptimistic = latestActiveFieldOptimistic(ownedState);
      if (activeOptimistic) {
        return {
          confirmedMessage: responseMessage,
          displayMessage: mergeConfirmedChatMessage(responseMessage, activeOptimistic.valueMessage, [field]),
          hasPendingOverlay: true,
          kind: "applyResponse",
        };
      }
      return {
        confirmedMessage: responseMessage,
        displayMessage: responseMessage,
        hasPendingOverlay: false,
        kind: "applyResponse",
      };
    },
    resolveRevert(): ChatFieldRevertDecision {
      const current = inFlightFieldMutationByKey.get(key);
      if (current !== ownedState) return { kind: "none" };
      removePending();
      const superseded =
        ownedState.latestConfirmedPatchSeq >= mutationSeq ||
        ownedState.latestConfirmedReadSeq >= mutationSeq;
      if (superseded) {
        if (hasPendingChatFieldCollectionRetention(message.id, field)) return { kind: "none" };
        return {
          kind: "apply",
          message: ownedState.confirmedBaseline,
          sourceView: "mutation",
        };
      }
      const activeOptimistic = latestActiveFieldOptimistic(ownedState);
      if (activeOptimistic) {
        return {
          kind: "apply",
          message: activeOptimistic.valueMessage,
          sourceView: "rollback",
        };
      }
      return {
        kind: "apply",
        message: ownedState.confirmedBaseline,
        sourceView:
          ownedState.latestConfirmedPatchSeq > 0 || ownedState.latestConfirmedReadSeq > 0
            ? "mutation"
            : "rollback",
      };
    },
  };
}

export function acknowledgeConfirmedSessionMessages(
  messages: readonly ChatMessage[],
  requestSeq?: number,
  options: { actorUserId?: string; fields?: readonly ChatMessageMutationField[] } = {},
) {
  if (messages.length === 0) return;
  const confirmedMessages = messages.filter((message) => !chatMessagePendingSend(message));
  if (confirmedMessages.length === 0) return;
  const rootByChannel = new Map<string, ChatMessage[]>();
  for (const message of confirmedMessages) {
    if (message.rootMessageId) continue;
    const list = rootByChannel.get(message.channelId);
    if (list) list.push(message);
    else rootByChannel.set(message.channelId, [message]);
  }
  const snapshots = chatFeedSessionSnapshots();
  for (const [channelId, channelMessages] of rootByChannel) {
    const current = snapshots.get(channelId);
    if (!current) continue;
    const next = acknowledgeConfirmedMessagesInSnapshot(current, channelMessages);
    if (next && next !== current) {
      snapshots.set(channelId, next);
      notifyChatFeedSnapshotChanged(channelId);
    }
  }
  const acknowledgedReplies = acknowledgeSessionPendingThreadReplies(confirmedMessages);
  const acknowledgedReplyIds = new Set<string>();
  for (const reply of acknowledgedReplies) {
    acknowledgedReplyIds.add(reply.id);
    recordConfirmedThreadReply(reply, {
      authoritativeSeq: options.fields ? undefined : requestSeq,
    });
  }
  if (trackedConfirmedThreadRepliesByRootId.size === 0) return;
  const effectiveFields = options.fields ?? allChatMessageMutationFields;
  for (const message of confirmedMessages) {
    if (!message.rootMessageId || acknowledgedReplyIds.has(message.id)) continue;
    const replyMap = trackedConfirmedThreadRepliesByRootId.get(message.rootMessageId);
    const existing = replyMap?.get(message.id);
    if (!existing) continue;
    if (requestSeq !== undefined && requestSeq <= existing.authoritativeSeq) {
      if (message.deletedAt || message.editedAt) {
        existing.message = mergeConfirmedChatMessage(existing.message, message, ["content"], options.actorUserId);
      }
      continue;
    }
    const { protectedFieldsByMessageId } =
      requestSeq !== undefined
        ? collectChatMessageProtectedFields([message], requestSeq, {
            actorUserId: options.actorUserId,
            includeInFlightOptimistic: false,
          })
        : { protectedFieldsByMessageId: undefined };
    const protectedEntries = protectedFieldsByMessageId?.get(message.id);
    const safeIncoming = protectedEntries?.length
      ? applyProtectedFieldEntries(message, protectedEntries, options.actorUserId)
      : message;
    existing.message = mergeConfirmedChatMessage(
      existing.message,
      safeIncoming,
      effectiveFields,
      options.actorUserId,
    );
    if (requestSeq !== undefined && !options.fields) {
      existing.authoritativeSeq = Math.max(existing.authoritativeSeq, requestSeq);
    }
  }
}

export function recordConfirmedThreadReply(
  message: ChatMessage,
  options: { authoritativeSeq?: number; confirmedSeq?: number; contentOnly?: boolean } = {},
) {
  if (!message.rootMessageId || chatMessagePendingSend(message)) return;
  const seq = options.confirmedSeq ?? ++syncSeq;
  if (inFlightSyncRequests.size === 0 || minInFlightSyncSeq() >= seq) return;
  let replyMap = trackedConfirmedThreadRepliesByRootId.get(message.rootMessageId);
  if (!replyMap) {
    replyMap = new Map();
    trackedConfirmedThreadRepliesByRootId.set(message.rootMessageId, replyMap);
  }
  const existing = replyMap.get(message.id);
  const incomingAuthoritativeSeq = options.authoritativeSeq ?? 0;
  replyMap.set(message.id, {
    authoritativeSeq: existing ? Math.max(existing.authoritativeSeq, incomingAuthoritativeSeq) : incomingAuthoritativeSeq,
    message: existing
      ? mergeConfirmedChatMessage(
          existing.message,
          message,
          options.contentOnly ? ["content"] : allChatMessageMutationFields,
        )
      : message,
    seq: existing ? Math.max(existing.seq, seq) : seq,
  });
}

export function collectProtectedThreadReplies(rootMessageId: string, requestSeq?: number): ChatMessage[] {
  if (requestSeq === undefined) return [];
  const replyMap = trackedConfirmedThreadRepliesByRootId.get(rootMessageId);
  if (!replyMap || replyMap.size === 0) return [];
  const replies: ChatMessage[] = [];
  for (const entry of replyMap.values()) {
    if (entry.seq > requestSeq) replies.push(entry.message);
  }
  return replies;
}

export function recordChatThreadFollow(rootMessageId: string, following: boolean) {
  const nextSeq = ++syncSeq;
  if (inFlightSyncRequests.size === 0) return;
  trackedThreadFollowByRootId.set(rootMessageId, { following, seq: nextSeq });
}

export function observeChatThreadFollow(rootMessageId: string, following: boolean, requestSeq?: number) {
  if (requestSeq === undefined || minInFlightSyncSeq() >= requestSeq) return;
  const existing = trackedThreadFollowByRootId.get(rootMessageId);
  if (!existing || existing.seq < requestSeq) {
    trackedThreadFollowByRootId.set(rootMessageId, { following, seq: requestSeq });
  }
}

export function resolveChatThreadFollowing(
  rootMessageId: string,
  incomingFollowing: boolean,
  requestSeq?: number,
) {
  if (requestSeq === undefined) return incomingFollowing;
  const tracked = trackedThreadFollowByRootId.get(rootMessageId);
  return tracked && tracked.seq > requestSeq ? tracked.following : incomingFollowing;
}

function selfReactedEmojiNames(message: ChatMessage, actorUserId?: string): Set<string> {
  const emojis = new Set<string>();
  for (const reaction of message.reactions) {
    if (reaction.reactedByCurrentUser || (actorUserId && reaction.userIds.includes(actorUserId))) {
      emojis.add(reaction.emojiName);
    }
  }
  return emojis;
}

function latestConfirmedSeqForEmoji(state: InFlightReactionState, emojiName: string) {
  return Math.max(state.latestAuthoritativeSeq, state.confirmedEmojiSeq.get(emojiName) ?? 0);
}

function projectPendingOptimisticReactions(
  confirmedMessage: ChatMessage,
  confirmedSelfAck: boolean | null,
  pendingOptimistic: readonly PendingOptimisticReaction[],
  actorUserId?: string,
): ChatMessage {
  let projected = confirmedMessage;
  for (const pending of pendingOptimistic) {
    const current = projected.reactions.find((reaction) => reaction.emojiName === pending.emojiName);
    if (pending.reacting !== Boolean(current?.reactedByCurrentUser)) {
      projected = optimisticToggleChatReaction(projected, pending.emojiName, actorUserId);
    }
  }
  const baseAck = confirmedMessage.acknowledgement;
  if (!actorUserId || !baseAck || !baseAck.recipientUserIds.includes(actorUserId)) {
    return projected;
  }
  const hasActiveSelfReaction = projected.reactions.some(
    (reaction) => reaction.reactedByCurrentUser || reaction.userIds.includes(actorUserId),
  );
  const selfAcknowledged = Boolean(confirmedSelfAck ?? baseAck.currentUserAcknowledged) || hasActiveSelfReaction;
  const alreadyMatches =
    projected.acknowledgement?.currentUserAcknowledged === selfAcknowledged &&
    projected.acknowledgement?.currentUserPending === !selfAcknowledged &&
    projected.acknowledgement?.acknowledgedUserIds.includes(actorUserId) === selfAcknowledged &&
    projected.acknowledgement?.pendingUserIds.includes(actorUserId) === !selfAcknowledged;
  if (alreadyMatches) {
    return projected;
  }
  const acknowledgedUserIds = selfAcknowledged
    ? (baseAck.acknowledgedUserIds.includes(actorUserId)
      ? baseAck.acknowledgedUserIds
      : [...baseAck.acknowledgedUserIds, actorUserId])
    : baseAck.acknowledgedUserIds.filter((userId) => userId !== actorUserId);
  const pendingUserIds = selfAcknowledged
    ? baseAck.pendingUserIds.filter((userId) => userId !== actorUserId)
    : (baseAck.pendingUserIds.includes(actorUserId)
      ? baseAck.pendingUserIds
      : [...baseAck.pendingUserIds, actorUserId]);
  return {
    ...projected,
    acknowledgement: {
      ...baseAck,
      acknowledgedUserIds,
      currentUserAcknowledged: selfAcknowledged,
      currentUserPending: !selfAcknowledged,
      pendingUserIds,
    },
  };
}

function activePendingOptimisticReactions(state: InFlightReactionState) {
  return state.pendingOptimistic.filter(
    (pending) => pending.mutationSeq >= latestConfirmedSeqForEmoji(state, pending.emojiName),
  );
}

function removePendingOptimisticReaction(state: InFlightReactionState, mutationSeq: number) {
  const index = state.pendingOptimistic.findIndex((pending) => pending.mutationSeq === mutationSeq);
  if (index >= 0) {
    state.pendingOptimistic.splice(index, 1);
  }
}

export function beginChatReactionMutation(
  message: ChatMessage,
  emojiName: string,
  reacting: boolean,
  actorUserId?: string,
) {
  const mutationSeq = ++syncSeq;
  let state = inFlightReactionStateByMessageId.get(message.id);
  if (!state) {
    const initialSelfAck =
      actorUserId && message.acknowledgement?.recipientUserIds.includes(actorUserId)
        ? message.acknowledgement.currentUserAcknowledged
        : null;
    state = {
      actorUserId,
      confirmedEmojiSeq: new Map(),
      confirmedMessage: message,
      confirmedSelfAck: initialSelfAck,
      confirmedSelfAckSeenSelfEmojis: initialSelfAck ? selfReactedEmojiNames(message, actorUserId) : null,
      confirmedSelfAckSeq: 0,
      inFlightCount: 0,
      latestAuthoritativeMessage: null,
      latestAuthoritativeSeq: 0,
      pendingOptimistic: [],
    };
    inFlightReactionStateByMessageId.set(message.id, state);
  } else if (!state.actorUserId && actorUserId) {
    state.actorUserId = actorUserId;
  }
  const ownedState = state;
  ownedState.inFlightCount += 1;
  ownedState.pendingOptimistic.push({ emojiName, mutationSeq, reacting });
  const optimisticMessage = projectPendingOptimisticReactions(
    ownedState.confirmedMessage,
    ownedState.confirmedSelfAck,
    activePendingOptimisticReactions(ownedState),
    actorUserId,
  );
  let released = false;
  return {
    isActive() {
      return !released && inFlightReactionStateByMessageId.get(message.id) === ownedState;
    },
    mutationSeq,
    optimisticMessage,
    release() {
      if (released) return;
      released = true;
      const current = inFlightReactionStateByMessageId.get(message.id);
      if (current !== ownedState) return;
      removePendingOptimisticReaction(ownedState, mutationSeq);
      ownedState.inFlightCount -= 1;
      if (ownedState.inFlightCount <= 0) {
        inFlightReactionStateByMessageId.delete(message.id);
      }
    },
  };
}

function collectDeletedSelfEmojis(
  state: InFlightReactionState,
  actorUserId?: string,
  filterSet?: ReadonlySet<string>,
): string[] {
  const result: string[] = [];
  for (const emoji of state.confirmedEmojiSeq.keys()) {
    if (filterSet && !filterSet.has(emoji)) continue;
    const stillReacted = state.confirmedMessage.reactions.some(
      (reaction) =>
        reaction.emojiName === emoji &&
        (reaction.reactedByCurrentUser || (actorUserId ? reaction.userIds.includes(actorUserId) : false)),
    );
    if (!stillReacted) result.push(emoji);
  }
  return result;
}

export type ChatReactionSettlementDecision =
  | {
      confirmEmojiNames?: string[];
      confirmedMessage: ChatMessage;
      displayFields: ChatMessageMutationField[];
      displayMessage: ChatMessage;
      fields: ChatMessageMutationField[];
      hasPendingOverlay: boolean;
      kind: "applyResponse";
      needsServerConfirm: boolean;
    }
  | {
      authoritativeFields: ChatMessageMutationField[];
      authoritativeMessage: ChatMessage;
      kind: "authoritativeTakeover";
      needsServerConfirm: boolean;
    }
  | { kind: "ignore" };

export function resolveChatReactionSettlement({
  actorUserId,
  affectsSelfAck,
  emojiName,
  messageId,
  mutationSeq,
  responseMessage,
}: {
  actorUserId?: string;
  affectsSelfAck?: boolean;
  emojiName: string;
  messageId: string;
  mutationSeq: number;
  responseMessage: ChatMessage;
}): ChatReactionSettlementDecision {
  const state = inFlightReactionStateByMessageId.get(messageId);
  if (!state) return { kind: "ignore" };
  removePendingOptimisticReaction(state, mutationSeq);
  const latestEmojiSeq = latestConfirmedSeqForEmoji(state, emojiName);
  if (mutationSeq < state.latestAuthoritativeSeq) {
    if (!state.latestAuthoritativeMessage) return { kind: "ignore" };
    const authReacted = Boolean(
      state.latestAuthoritativeMessage.reactions.find((reaction) => reaction.emojiName === emojiName)?.reactedByCurrentUser,
    );
    const responseSelfReacted = Boolean(
      responseMessage.reactions.find((reaction) => reaction.emojiName === emojiName)?.reactedByCurrentUser,
    );
    const authoritativeFields: ChatMessageMutationField[] = [];
    if (state.latestAuthoritativeSeq >= latestEmojiSeq) {
      authoritativeFields.push("selfReaction");
    }
    if (affectsSelfAck && actorUserId && state.latestAuthoritativeSeq >= state.confirmedSelfAckSeq) {
      authoritativeFields.push("selfAcknowledgement");
    }
    const authoritativeMessage = projectPendingOptimisticReactions(
      state.confirmedMessage,
      state.confirmedSelfAck,
      activePendingOptimisticReactions(state),
      actorUserId,
    );
    return {
      authoritativeFields,
      authoritativeMessage,
      kind: "authoritativeTakeover",
      needsServerConfirm: state.latestAuthoritativeSeq >= latestEmojiSeq && authReacted !== responseSelfReacted,
    };
  }
  if (mutationSeq < latestEmojiSeq) {
    return { kind: "ignore" };
  }
  state.confirmedEmojiSeq.set(emojiName, mutationSeq);
  state.confirmedMessage = mergeConfirmedChatMessage(
    state.confirmedMessage,
    responseMessage,
    ["selfReaction"],
    actorUserId,
    emojiName,
  );
  if (!state.confirmedMessage.acknowledgement && responseMessage.acknowledgement) {
    state.confirmedMessage = {
      ...state.confirmedMessage,
      acknowledgement: responseMessage.acknowledgement,
    };
  }
  let fields: ChatMessageMutationField[] = ["selfReaction"];
  let needsServerConfirm = false;
  let confirmEmojiNames: string[] | undefined;
  if (affectsSelfAck && actorUserId && responseMessage.acknowledgement) {
    const responseSelfReacted = Boolean(
      responseMessage.reactions.find((reaction) => reaction.emojiName === emojiName)?.reactedByCurrentUser,
    );
    const rawServerAck = responseMessage.acknowledgement.currentUserAcknowledged;
    const confirmedHasSelfReaction = state.confirmedMessage.reactions.some(
      (reaction) => reaction.reactedByCurrentUser || reaction.userIds.includes(actorUserId),
    );
    const responseSeen = rawServerAck && !responseSelfReacted
      ? selfReactedEmojiNames(responseMessage, actorUserId)
      : undefined;
    const conflictedDeletedEmojis = responseSeen
      ? collectDeletedSelfEmojis(state, actorUserId, responseSeen)
      : [];
    if (mutationSeq >= state.confirmedSelfAckSeq) {
      if (conflictedDeletedEmojis.length > 0) {
        needsServerConfirm = true;
        confirmEmojiNames = Array.from(new Set([...collectDeletedSelfEmojis(state, actorUserId), emojiName]));
        if (state.confirmedSelfAck !== false) {
          state.confirmedSelfAckSeq = mutationSeq;
          state.confirmedSelfAck = rawServerAck;
          state.confirmedSelfAckSeenSelfEmojis = responseSeen ?? selfReactedEmojiNames(responseMessage, actorUserId);
          fields = ["selfReaction", "selfAcknowledgement"];
        }
      } else {
        state.confirmedSelfAckSeq = mutationSeq;
        state.confirmedSelfAck = rawServerAck;
        state.confirmedSelfAckSeenSelfEmojis = rawServerAck
          ? selfReactedEmojiNames(responseMessage, actorUserId)
          : null;
        fields = ["selfReaction", "selfAcknowledgement"];
      }
    } else if (responseSelfReacted) {
      fields = ["selfReaction", "selfAcknowledgement"];
    } else if (
      !rawServerAck &&
      state.latestAuthoritativeSeq <= mutationSeq &&
      state.confirmedSelfAck === true &&
      !confirmedHasSelfReaction &&
      state.confirmedSelfAckSeenSelfEmojis?.has(emojiName)
    ) {
      state.confirmedSelfAck = false;
      state.confirmedSelfAckSeenSelfEmojis = null;
      fields = ["selfReaction", "selfAcknowledgement"];
      needsServerConfirm = true;
      confirmEmojiNames = Array.from(new Set([...collectDeletedSelfEmojis(state, actorUserId), emojiName]));
    } else if (
      rawServerAck &&
      state.latestAuthoritativeSeq <= mutationSeq &&
      state.confirmedSelfAck === true &&
      conflictedDeletedEmojis.length > 0
    ) {
      needsServerConfirm = true;
      confirmEmojiNames = Array.from(new Set([...collectDeletedSelfEmojis(state, actorUserId), emojiName]));
    }
  }
  const activePending = activePendingOptimisticReactions(state);
  const hasPendingOverlay = activePending.length > 0;
  const projectedDisplay = projectPendingOptimisticReactions(
    state.confirmedMessage,
    state.confirmedSelfAck,
    activePending,
    actorUserId,
  );
  const displayFields: ChatMessageMutationField[] =
    affectsSelfAck && actorUserId && projectedDisplay.acknowledgement?.recipientUserIds.includes(actorUserId)
      ? ["selfReaction", "selfAcknowledgement"]
      : fields;
  return {
    confirmEmojiNames,
    confirmedMessage: responseMessage,
    displayFields,
    displayMessage: projectedDisplay,
    fields,
    hasPendingOverlay: hasPendingOverlay || displayFields.length !== fields.length,
    kind: "applyResponse",
    needsServerConfirm,
  };
}

export function resolveChatReactionRevert({
  actorUserId,
  emojiName,
  messageId,
  mutationSeq,
  reacting,
}: {
  actorUserId?: string;
  emojiName: string;
  messageId: string;
  mutationSeq: number;
  reacting: boolean;
}): {
  confirmedByNewerRead: boolean;
  fields: ChatMessageMutationField[];
  message: ChatMessage;
} | null {
  const state = inFlightReactionStateByMessageId.get(messageId);
  if (!state) return null;
  removePendingOptimisticReaction(state, mutationSeq);
  const latestEmojiSeq = latestConfirmedSeqForEmoji(state, emojiName);
  const supersededByAuthoritative = mutationSeq < state.latestAuthoritativeSeq && Boolean(state.latestAuthoritativeMessage);
  const confirmedByNewerRead = Boolean(
    supersededByAuthoritative &&
    state.latestAuthoritativeMessage &&
    Boolean(
      state.latestAuthoritativeMessage.reactions.find((reaction) => reaction.emojiName === emojiName)?.reactedByCurrentUser,
    ) === reacting,
  );
  if (mutationSeq < latestEmojiSeq && state.latestAuthoritativeSeq < latestEmojiSeq) {
    return { confirmedByNewerRead, fields: [], message: state.confirmedMessage };
  }
  const projected = projectPendingOptimisticReactions(
    state.confirmedMessage,
    state.confirmedSelfAck,
    activePendingOptimisticReactions(state),
    actorUserId,
  );
  const affectsSelfAck = Boolean(
    actorUserId && projected.acknowledgement?.recipientUserIds.includes(actorUserId),
  );
  const fields: ChatMessageMutationField[] = ["selfReaction"];
  if (affectsSelfAck) {
    fields.push("selfAcknowledgement");
  }
  return { confirmedByNewerRead, fields, message: projected };
}

export function observeChatAuthoritativeMessages(
  authoritativeMessages: ChatMessage[],
  requestSeq?: number,
  options: { actorUserId?: string; fields?: readonly ChatMessageMutationField[] } = {},
) {
  if (requestSeq === undefined || authoritativeMessages.length === 0) return;
  const confirmedMessages = authoritativeMessages.filter((message) => !chatMessagePendingSend(message));
  if (confirmedMessages.length === 0) return;
  const hasOlderInFlight = minInFlightSyncSeq() < requestSeq;
  const observedFields = options.fields ?? allChatMessageMutationFields;
  const observedNonContentFields = observedFields.filter((field) => field !== "content");
  const observedReaction = observedNonContentFields.includes("reaction");
  const observedAck = observedNonContentFields.includes("acknowledgement");
  acknowledgeConfirmedSessionMessages(confirmedMessages, requestSeq, options);
  for (const message of confirmedMessages) {
    for (const field of ["pin", "save"] as const) {
      if (!observedNonContentFields.includes(field)) continue;
      const inFlightField = inFlightFieldMutationByKey.get(`${message.id}:${field}`);
      if (
        inFlightField &&
        requestSeq > inFlightField.latestConfirmedAckSeq &&
        requestSeq > inFlightField.latestConfirmedReadSeq
      ) {
        inFlightField.latestConfirmedReadSeq = requestSeq;
        inFlightField.confirmedBaseline = mergeConfirmedChatMessage(inFlightField.confirmedBaseline, message, [field]);
      }
    }
    if (message.deletedAt || message.editedAt) {
      recordMonotonicContent(message, requestSeq);
    }
    const reactionState = inFlightReactionStateByMessageId.get(message.id);
    if (reactionState && (observedReaction || observedAck)) {
      if (requestSeq > reactionState.latestAuthoritativeSeq) {
        let nextConfirmed = mergeConfirmedChatMessage(
          reactionState.confirmedMessage,
          message,
          ["content", "reaction", "acknowledgement"],
          reactionState.actorUserId,
        );
        for (const [emoji, emojiSeq] of reactionState.confirmedEmojiSeq) {
          if (emojiSeq > requestSeq) {
            nextConfirmed = mergeConfirmedChatMessage(
              nextConfirmed,
              reactionState.confirmedMessage,
              ["selfReaction"],
              reactionState.actorUserId,
              emoji,
            );
          } else {
            reactionState.confirmedEmojiSeq.delete(emoji);
          }
        }
        reactionState.latestAuthoritativeSeq = requestSeq;
        reactionState.latestAuthoritativeMessage = message;
        reactionState.confirmedMessage = nextConfirmed;
        if (requestSeq > reactionState.confirmedSelfAckSeq && message.acknowledgement) {
          const authSelfAcked = message.acknowledgement.currentUserAcknowledged;
          reactionState.confirmedSelfAckSeq = requestSeq;
          reactionState.confirmedSelfAck = authSelfAcked;
          reactionState.confirmedSelfAckSeenSelfEmojis = authSelfAcked
            ? selfReactedEmojiNames(message, reactionState.actorUserId)
            : null;
        }
      } else if (message.deletedAt || message.editedAt) {
        reactionState.confirmedMessage = mergeConfirmedChatMessage(
          reactionState.confirmedMessage,
          message,
          ["content"],
          reactionState.actorUserId,
        );
      }
    }
    if (!hasOlderInFlight || observedNonContentFields.length === 0) continue;
    let fieldMap = trackedFieldsByMessageId.get(message.id);
    if (!fieldMap) {
      fieldMap = new Map();
      trackedFieldsByMessageId.set(message.id, fieldMap);
    }
    for (const field of observedNonContentFields) {
      const key = fieldKey(field);
      const existing = fieldMap.get(key);
      if (!existing || existing.seq < requestSeq) {
        fieldMap.set(key, { field, message, seq: requestSeq });
      }
    }
    if (observedReaction || observedAck) {
      for (const [key, entry] of fieldMap) {
        if (entry.seq >= requestSeq) continue;
        if (observedReaction && entry.field === "selfReaction") {
          fieldMap.delete(key);
        } else if (observedAck && entry.field === "selfAcknowledgement") {
          fieldMap.delete(key);
        }
      }
    }
  }
}

export function collectChatMessageProtectedFields(
  incomingMessages: ChatMessage[],
  requestSeq?: number,
  options: {
    actorUserId?: string;
    channelId?: string;
    includeInFlightOptimistic?: boolean;
  } = {},
): {
  actorUserId?: string;
  isStaleRequest?: boolean;
  protectedFieldsByMessageId?: Map<string, ChatMessageProtectedFieldSources>;
} {
  if (requestSeq === undefined) return { actorUserId: options.actorUserId };
  const includeInFlightOptimistic = options.includeInFlightOptimistic ?? true;
  const channelCommittedSeq = options.channelId ? (latestPageCommittedSeqByChannel.get(options.channelId) ?? 0) : 0;
  const isStaleRequest = Boolean(options.channelId && requestSeq < channelCommittedSeq);
  let protectedFieldsByMessageId: Map<string, ChatMessageProtectedFieldSources> | undefined;

  for (const message of incomingMessages) {
    if (chatMessagePendingSend(message)) continue;
    let entriesByKey: Map<string, ChatMessageProtectedFieldEntry> | undefined;
    const setFieldEntry = (key: string, entry: ChatMessageProtectedFieldEntry) => {
      if (!entriesByKey) entriesByKey = new Map();
      entriesByKey.set(key, entry);
    };
    const trackedContent = trackedContentByMessageId.get(message.id);
    if (trackedContent) {
      setFieldEntry("content", { field: "content", source: trackedContent.message });
    }
    const fieldSeqs = trackedFieldsByMessageId.get(message.id);
    if (fieldSeqs) {
      const ordered = Array.from(fieldSeqs.entries())
        .filter(([, entry]) => entry.seq > requestSeq)
        .sort(([, left], [, right]) => left.seq - right.seq);
      for (const [key, entry] of ordered) {
        setFieldEntry(key, { emojiName: entry.emojiName, field: entry.field, source: entry.message });
      }
    }
    if (includeInFlightOptimistic) {
      for (const field of ["pin", "save"] as const) {
        const inFlightField = inFlightFieldMutationByKey.get(`${message.id}:${field}`);
        if (!inFlightField) continue;
        const activeOptimistic = latestActiveFieldOptimistic(inFlightField);
        if (activeOptimistic && activeOptimistic.mutationSeq > requestSeq) {
          setFieldEntry(field, { field, source: activeOptimistic.valueMessage });
        }
      }
      const reactionState = inFlightReactionStateByMessageId.get(message.id);
      if (reactionState) {
        const reactionSourceSeq = Math.max(requestSeq, fieldSeqs?.get("reaction")?.seq ?? 0);
        const newerPending = activePendingOptimisticReactions(reactionState).filter(
          (pending) => pending.mutationSeq > reactionSourceSeq,
        );
        if (newerPending.length > 0) {
          const effectiveActorUserId = options.actorUserId ?? reactionState.actorUserId;
          const projected = projectPendingOptimisticReactions(
            reactionState.confirmedMessage,
            reactionState.confirmedSelfAck,
            newerPending,
            effectiveActorUserId,
          );
          for (const pending of newerPending) {
            setFieldEntry(fieldKey("selfReaction", pending.emojiName), {
              emojiName: pending.emojiName,
              field: "selfReaction",
              source: projected,
            });
          }
          if (effectiveActorUserId && projected.acknowledgement?.recipientUserIds.includes(effectiveActorUserId)) {
            setFieldEntry("selfAcknowledgement", {
              field: "selfAcknowledgement",
              source: projected,
            });
          }
        }
      }
    }
    if (entriesByKey && entriesByKey.size > 0) {
      if (!protectedFieldsByMessageId) protectedFieldsByMessageId = new Map();
      protectedFieldsByMessageId.set(message.id, Array.from(entriesByKey.values()));
    }
  }

  return {
    actorUserId: options.actorUserId,
    isStaleRequest,
    protectedFieldsByMessageId,
  };
}
