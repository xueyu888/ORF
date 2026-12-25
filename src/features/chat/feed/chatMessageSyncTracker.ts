import type { ChatMessage } from "../../../types/orf";
import { registerChatSessionResetHandler } from "./chatFeedSessionCache";
import {
  allChatMessageMutationFields,
  chatMessagePendingSend,
  mergeConfirmedChatMessage,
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

type TrackedAuthoritativeEntry = {
  message: ChatMessage;
  seq: number;
};

type TrackedThreadFollowEntry = {
  following: boolean;
  seq: number;
};

type InFlightReactionState = {
  inFlightCount: number;
  latestAuthoritativeMessage: ChatMessage | null;
  latestAuthoritativeSeq: number;
  latestCommittedEmojiSeq: Map<string, number>;
  latestCommittedSelfAckSeq: number;
  latestCommittedSelfAckWasReactionOnly: boolean;
};

export type ChatMessageSyncScope = {
  begin: () => number;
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
const trackedAuthoritativeByMessageId = new Map<string, TrackedAuthoritativeEntry>();
const trackedFieldsByMessageId = new Map<string, Map<string, TrackedFieldEntry>>();
const trackedThreadFollowByRootId = new Map<string, TrackedThreadFollowEntry>();
const inFlightReactionStateByMessageId = new Map<string, InFlightReactionState>();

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
    trackedAuthoritativeByMessageId.clear();
    trackedFieldsByMessageId.clear();
    trackedThreadFollowByRootId.clear();
    return;
  }
  const minSeq = minInFlightSyncSeq();
  for (const [messageId, entry] of trackedContentByMessageId) {
    if (entry.protectUntilSeq < minSeq) trackedContentByMessageId.delete(messageId);
  }
  for (const [messageId, entry] of trackedAuthoritativeByMessageId) {
    if (entry.seq <= minSeq) trackedAuthoritativeByMessageId.delete(messageId);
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

export function resetChatMessageSyncTracker() {
  inFlightSyncRequests.clear();
  latestPageCommittedSeqByChannel.clear();
  trackedContentByMessageId.clear();
  trackedAuthoritativeByMessageId.clear();
  trackedFieldsByMessageId.clear();
  trackedThreadFollowByRootId.clear();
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
  const activeSeqs = new Set<number>();
  return {
    begin() {
      const requestSeq = beginChatMessageSyncRequest();
      activeSeqs.add(requestSeq);
      return requestSeq;
    },
    finish(requestSeq: number) {
      activeSeqs.delete(requestSeq);
      finishChatMessageSyncRequest(requestSeq);
    },
    isActive(requestSeq: number) {
      return activeSeqs.has(requestSeq);
    },
    releaseAll() {
      if (activeSeqs.size === 0) return;
      for (const requestSeq of activeSeqs) {
        finishChatMessageSyncRequest(requestSeq);
      }
      activeSeqs.clear();
    },
  };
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
) {
  if (chatMessagePendingSend(message) || fields.length === 0) return;
  const nextSeq = ++syncSeq;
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
    fieldMap.set(key, { emojiName, field, message, seq: nextSeq });
  }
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

export function beginChatReactionMutation(messageId: string) {
  const mutationSeq = ++syncSeq;
  let state = inFlightReactionStateByMessageId.get(messageId);
  if (!state) {
    state = {
      inFlightCount: 0,
      latestAuthoritativeMessage: null,
      latestAuthoritativeSeq: 0,
      latestCommittedEmojiSeq: new Map(),
      latestCommittedSelfAckSeq: 0,
      latestCommittedSelfAckWasReactionOnly: false,
    };
    inFlightReactionStateByMessageId.set(messageId, state);
  }
  state.inFlightCount += 1;
  let released = false;
  return {
    isActive() {
      return !released;
    },
    mutationSeq,
    release() {
      if (released) return;
      released = true;
      const current = inFlightReactionStateByMessageId.get(messageId);
      if (!current) return;
      current.inFlightCount -= 1;
      if (current.inFlightCount <= 0) {
        inFlightReactionStateByMessageId.delete(messageId);
      }
    },
  };
}

export type ChatReactionSettlementDecision =
  | { fields: ChatMessageMutationField[]; kind: "applyResponse" }
  | {
      authoritativeFields: ChatMessageMutationField[];
      authoritativeMessage: ChatMessage;
      confirmedByNewerRead: boolean;
      kind: "authoritativeTakeover";
      needsServerConfirm: boolean;
    }
  | { kind: "ignore" };

export function resolveChatReactionSettlement({
  actorUserId,
  affectsSelfAck,
  emojiName,
  isRollback,
  messageId,
  mutationSeq,
  reacting,
  responseMessage,
}: {
  actorUserId?: string;
  affectsSelfAck?: boolean;
  emojiName: string;
  isRollback?: boolean;
  messageId: string;
  mutationSeq: number;
  reacting: boolean;
  responseMessage: ChatMessage;
}): ChatReactionSettlementDecision {
  const state = inFlightReactionStateByMessageId.get(messageId);
  if (!state) return { kind: "ignore" };
  const latestEmojiSeq = state.latestCommittedEmojiSeq.get(emojiName) ?? 0;
  if (mutationSeq < state.latestAuthoritativeSeq) {
    if (!state.latestAuthoritativeMessage) return { kind: "ignore" };
    const authReacted = Boolean(
      state.latestAuthoritativeMessage.reactions.find((reaction) => reaction.emojiName === emojiName)?.reactedByCurrentUser,
    );
    const responseSelfReacted = Boolean(
      responseMessage.reactions.find((reaction) => reaction.emojiName === emojiName)?.reactedByCurrentUser,
    );
    const authoritativeFields: ChatMessageMutationField[] = [];
    if (state.latestAuthoritativeSeq > latestEmojiSeq) {
      authoritativeFields.push("selfReaction");
    }
    if (affectsSelfAck && actorUserId && state.latestAuthoritativeSeq >= state.latestCommittedSelfAckSeq) {
      authoritativeFields.push("selfAcknowledgement");
    }
    return {
      authoritativeFields,
      authoritativeMessage: state.latestAuthoritativeMessage,
      confirmedByNewerRead: authReacted === reacting,
      kind: "authoritativeTakeover",
      needsServerConfirm: !isRollback && state.latestAuthoritativeSeq > latestEmojiSeq && authReacted !== responseSelfReacted,
    };
  }
  if (mutationSeq < latestEmojiSeq) {
    return { kind: "ignore" };
  }
  state.latestCommittedEmojiSeq.set(emojiName, mutationSeq);
  if (!affectsSelfAck || !actorUserId) {
    return { fields: ["selfReaction"], kind: "applyResponse" };
  }
  const latestAckSeq = state.latestCommittedSelfAckSeq;
  const responseSelfReacted = Boolean(
    responseMessage.reactions.find((reaction) => reaction.emojiName === emojiName)?.reactedByCurrentUser,
  );
  const responseSelfAcked = Boolean(responseMessage.acknowledgement?.currentUserAcknowledged);
  if (mutationSeq >= latestAckSeq) {
    state.latestCommittedSelfAckSeq = mutationSeq;
    state.latestCommittedSelfAckWasReactionOnly =
      responseSelfAcked &&
      responseMessage.reactions.some(
        (reaction) => reaction.reactedByCurrentUser || reaction.userIds.includes(actorUserId),
      );
    return { fields: ["selfReaction", "selfAcknowledgement"], kind: "applyResponse" };
  }
  if (responseSelfReacted) {
    return { fields: ["selfReaction", "selfAcknowledgement"], kind: "applyResponse" };
  }
  if (!responseSelfAcked && state.latestCommittedSelfAckWasReactionOnly) {
    state.latestCommittedSelfAckWasReactionOnly = false;
    return { fields: ["selfReaction", "selfAcknowledgement"], kind: "applyResponse" };
  }
  return { fields: ["selfReaction"], kind: "applyResponse" };
}

export function resolveChatReactionUnmountRevert({
  actorUserId,
  emojiName,
  messageId,
  mutationSeq,
  optimisticChangedSelfAck,
  preClickMessage,
}: {
  actorUserId?: string;
  emojiName: string;
  messageId: string;
  mutationSeq: number;
  optimisticChangedSelfAck: boolean;
  preClickMessage: ChatMessage;
}): { fields: ChatMessageMutationField[]; message: ChatMessage } | null {
  const state = inFlightReactionStateByMessageId.get(messageId);
  if (!state) return null;
  const latestEmojiSeq = state.latestCommittedEmojiSeq.get(emojiName) ?? 0;
  if (mutationSeq < state.latestAuthoritativeSeq) {
    if (!state.latestAuthoritativeMessage || state.latestAuthoritativeSeq <= latestEmojiSeq) return null;
    const fields: ChatMessageMutationField[] = ["selfReaction"];
    if (
      actorUserId &&
      state.latestAuthoritativeMessage.acknowledgement?.recipientUserIds.includes(actorUserId) &&
      state.latestAuthoritativeSeq >= state.latestCommittedSelfAckSeq
    ) {
      fields.push("selfAcknowledgement");
    }
    return { fields, message: state.latestAuthoritativeMessage };
  }
  if (mutationSeq < latestEmojiSeq) return null;
  return {
    fields:
      optimisticChangedSelfAck && mutationSeq >= state.latestCommittedSelfAckSeq
        ? ["selfReaction", "selfAcknowledgement"]
        : ["selfReaction"],
    message: preClickMessage,
  };
}

export function observeChatAuthoritativeMessages(
  authoritativeMessages: ChatMessage[],
  requestSeq?: number,
) {
  if (requestSeq === undefined || authoritativeMessages.length === 0) return;
  const hasOlderInFlight = minInFlightSyncSeq() < requestSeq;
  for (const message of authoritativeMessages) {
    if (chatMessagePendingSend(message)) continue;
    if (message.deletedAt || message.editedAt) {
      recordMonotonicContent(message, requestSeq);
    }
    const reactionState = inFlightReactionStateByMessageId.get(message.id);
    if (reactionState) {
      if (requestSeq > reactionState.latestAuthoritativeSeq) {
        reactionState.latestAuthoritativeSeq = requestSeq;
        reactionState.latestAuthoritativeMessage = message;
      }
      if (requestSeq > reactionState.latestCommittedSelfAckSeq) {
        const authSelfAcked = Boolean(message.acknowledgement?.currentUserAcknowledged);
        const authHasSelfReaction = message.reactions.some((reaction) => reaction.reactedByCurrentUser);
        reactionState.latestCommittedSelfAckSeq = requestSeq;
        reactionState.latestCommittedSelfAckWasReactionOnly = authSelfAcked && authHasSelfReaction;
      }
    }
    if (!hasOlderInFlight) continue;
    const existingAuth = trackedAuthoritativeByMessageId.get(message.id);
    if (!existingAuth || existingAuth.seq < requestSeq) {
      trackedAuthoritativeByMessageId.set(message.id, { message, seq: requestSeq });
    }
    const fieldMap = trackedFieldsByMessageId.get(message.id);
    if (fieldMap) {
      for (const [key, entry] of fieldMap) {
        if (entry.seq < requestSeq) fieldMap.delete(key);
      }
      if (fieldMap.size === 0) trackedFieldsByMessageId.delete(message.id);
    }
  }
}

export function collectChatMessageProtectedFields(
  incomingMessages: ChatMessage[],
  requestSeq?: number,
  options: {
    actorUserId?: string;
    channelId?: string;
  } = {},
): {
  actorUserId?: string;
  isStaleRequest?: boolean;
  protectedFieldsByMessageId?: Map<string, ChatMessageProtectedFieldSources>;
} {
  if (requestSeq === undefined) return { actorUserId: options.actorUserId };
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
    const authoritative = trackedAuthoritativeByMessageId.get(message.id);
    const hasNewerAuthoritative = Boolean(authoritative && authoritative.seq > requestSeq);
    if (hasNewerAuthoritative && authoritative) {
      for (const field of allChatMessageMutationFields) {
        if (field === "content") continue;
        setFieldEntry(field, { field, source: authoritative.message });
      }
    }
    const sourceSeq = hasNewerAuthoritative && authoritative ? authoritative.seq : requestSeq;
    const fieldSeqs = trackedFieldsByMessageId.get(message.id);
    if (fieldSeqs) {
      const ordered = Array.from(fieldSeqs.entries())
        .filter(([, entry]) => entry.seq > sourceSeq)
        .sort(([, left], [, right]) => left.seq - right.seq);
      for (const [key, entry] of ordered) {
        setFieldEntry(key, { emojiName: entry.emojiName, field: entry.field, source: entry.message });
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
