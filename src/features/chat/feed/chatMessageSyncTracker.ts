import type { ChatMessage } from "../../../types/orf";
import { registerChatSessionResetHandler } from "./chatFeedSessionCache";
import {
  allChatMessageMutationFields,
  applyProtectedFieldEntries,
  chatMessagePendingSend,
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

type TrackedAuthoritativeEntry = {
  message: ChatMessage;
  seq: number;
};

type TrackedThreadFollowEntry = {
  following: boolean;
  seq: number;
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
  confirmedSelfAckSeq: number;
  confirmedSelfAckWasReactionOnly: boolean;
  inFlightCount: number;
  latestAuthoritativeMessage: ChatMessage | null;
  latestAuthoritativeSeq: number;
  pendingOptimistic: PendingOptimisticReaction[];
};

export type ChatMessageSyncView = "feed" | "panel" | "thread";

type AuthoritativeMessagesListener = (
  messages: readonly ChatMessage[],
  sourceView: ChatMessageSyncView,
  actorUserId?: string,
) => void;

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
const authoritativeMessagesListeners = new Set<AuthoritativeMessagesListener>();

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

export function subscribeChatAuthoritativeMessages(listener: AuthoritativeMessagesListener) {
  authoritativeMessagesListeners.add(listener);
  return () => {
    authoritativeMessagesListeners.delete(listener);
  };
}

export function broadcastChatAuthoritativeMessages(
  messages: readonly ChatMessage[],
  sourceView: ChatMessageSyncView,
  options: {
    actorUserId?: string;
    protectedFieldsByMessageId?: ReadonlyMap<string, ChatMessageProtectedFieldSources>;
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
    listener(resolved, sourceView, options.actorUserId);
  }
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

function projectPendingOptimisticReactions(
  confirmedMessage: ChatMessage,
  confirmedSelfAck: boolean | null,
  confirmedSelfAckWasReactionOnly: boolean,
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
  const hasPendingRemove = pendingOptimistic.some((pending) => !pending.reacting);
  const effectiveConfirmedAck =
    confirmedSelfAck === null
      ? baseAck.currentUserAcknowledged
      : confirmedSelfAck && (hasPendingRemove || !confirmedSelfAckWasReactionOnly);
  const selfAcknowledged = effectiveConfirmedAck || hasActiveSelfReaction;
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
    (pending) =>
      pending.mutationSeq >= state.latestAuthoritativeSeq &&
      pending.mutationSeq >= (state.confirmedEmojiSeq.get(pending.emojiName) ?? 0),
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
    const initialHasSelfReaction = Boolean(
      actorUserId &&
      message.reactions.some(
        (reaction) => reaction.reactedByCurrentUser || reaction.userIds.includes(actorUserId),
      ),
    );
    state = {
      actorUserId,
      confirmedEmojiSeq: new Map(),
      confirmedMessage: message,
      confirmedSelfAck: initialSelfAck,
      confirmedSelfAckSeq: 0,
      confirmedSelfAckWasReactionOnly: Boolean(initialSelfAck && initialHasSelfReaction),
      inFlightCount: 0,
      latestAuthoritativeMessage: null,
      latestAuthoritativeSeq: 0,
      pendingOptimistic: [],
    };
    inFlightReactionStateByMessageId.set(message.id, state);
  } else if (!state.actorUserId && actorUserId) {
    state.actorUserId = actorUserId;
  }
  state.inFlightCount += 1;
  state.pendingOptimistic.push({ emojiName, mutationSeq, reacting });
  const optimisticMessage = projectPendingOptimisticReactions(
    state.confirmedMessage,
    state.confirmedSelfAck,
    state.confirmedSelfAckWasReactionOnly,
    activePendingOptimisticReactions(state),
    actorUserId,
  );
  let released = false;
  return {
    isActive() {
      return !released;
    },
    mutationSeq,
    optimisticMessage,
    release() {
      if (released) return;
      released = true;
      const current = inFlightReactionStateByMessageId.get(message.id);
      if (!current) return;
      removePendingOptimisticReaction(current, mutationSeq);
      current.inFlightCount -= 1;
      if (current.inFlightCount <= 0) {
        inFlightReactionStateByMessageId.delete(message.id);
      }
    },
  };
}

export type ChatReactionSettlementDecision =
  | {
      confirmedMessage: ChatMessage;
      displayFields: ChatMessageMutationField[];
      displayMessage: ChatMessage;
      fields: ChatMessageMutationField[];
      hasPendingOverlay: boolean;
      kind: "applyResponse";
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
  const latestEmojiSeq = state.confirmedEmojiSeq.get(emojiName) ?? 0;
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
      state.confirmedSelfAckWasReactionOnly,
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
  if (affectsSelfAck && actorUserId && responseMessage.acknowledgement) {
    const responseSelfReacted = Boolean(
      responseMessage.reactions.find((reaction) => reaction.emojiName === emojiName)?.reactedByCurrentUser,
    );
    const rawServerAck = responseMessage.acknowledgement.currentUserAcknowledged;
    const rawHasSelfReaction = responseMessage.reactions.some(
      (reaction) => reaction.reactedByCurrentUser || reaction.userIds.includes(actorUserId),
    );
    if (mutationSeq >= state.confirmedSelfAckSeq) {
      state.confirmedSelfAckSeq = mutationSeq;
      state.confirmedSelfAck = rawServerAck;
      state.confirmedSelfAckWasReactionOnly = rawServerAck && rawHasSelfReaction;
      fields = ["selfReaction", "selfAcknowledgement"];
    } else if (responseSelfReacted) {
      fields = ["selfReaction", "selfAcknowledgement"];
    } else if (!rawServerAck && state.confirmedSelfAckWasReactionOnly) {
      state.confirmedSelfAck = false;
      state.confirmedSelfAckWasReactionOnly = false;
      fields = ["selfReaction", "selfAcknowledgement"];
    }
  }
  const activePending = activePendingOptimisticReactions(state);
  const hasPendingOverlay = activePending.length > 0;
  const projectedDisplay = projectPendingOptimisticReactions(
    state.confirmedMessage,
    state.confirmedSelfAck,
    state.confirmedSelfAckWasReactionOnly,
    activePending,
    actorUserId,
  );
  const displayFields: ChatMessageMutationField[] =
    affectsSelfAck && actorUserId && projectedDisplay.acknowledgement?.recipientUserIds.includes(actorUserId)
      ? ["selfReaction", "selfAcknowledgement"]
      : fields;
  return {
    confirmedMessage: responseMessage,
    displayFields,
    displayMessage: projectedDisplay,
    fields,
    hasPendingOverlay: hasPendingOverlay || displayFields.length !== fields.length,
    kind: "applyResponse",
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
  const latestEmojiSeq = state.confirmedEmojiSeq.get(emojiName) ?? 0;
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
    state.confirmedSelfAckWasReactionOnly,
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
      const emojiNames = new Set<string>();
      for (const reaction of reactionState.confirmedMessage.reactions) emojiNames.add(reaction.emojiName);
      for (const reaction of message.reactions) emojiNames.add(reaction.emojiName);
      let nextConfirmed = reactionState.confirmedMessage;
      if (requestSeq > reactionState.latestAuthoritativeSeq) {
        nextConfirmed = mergeConfirmedChatMessage(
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
          }
        }
        reactionState.latestAuthoritativeSeq = requestSeq;
        reactionState.latestAuthoritativeMessage = message;
      } else {
        for (const emoji of emojiNames) {
          if ((reactionState.confirmedEmojiSeq.get(emoji) ?? 0) < requestSeq) {
            nextConfirmed = mergeConfirmedChatMessage(
              nextConfirmed,
              message,
              ["selfReaction"],
              reactionState.actorUserId,
              emoji,
            );
          }
        }
      }
      for (const emoji of emojiNames) {
        if ((reactionState.confirmedEmojiSeq.get(emoji) ?? 0) < requestSeq) {
          reactionState.confirmedEmojiSeq.set(emoji, requestSeq);
        }
      }
      reactionState.confirmedMessage = nextConfirmed;
      if (requestSeq > reactionState.confirmedSelfAckSeq && message.acknowledgement) {
        const authSelfAcked = message.acknowledgement.currentUserAcknowledged;
        const authHasSelfReaction = message.reactions.some((reaction) => reaction.reactedByCurrentUser);
        reactionState.confirmedSelfAckSeq = requestSeq;
        reactionState.confirmedSelfAck = authSelfAcked;
        reactionState.confirmedSelfAckWasReactionOnly = authSelfAcked && authHasSelfReaction;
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
    const reactionState = inFlightReactionStateByMessageId.get(message.id);
    if (reactionState) {
      const newerPending = activePendingOptimisticReactions(reactionState).filter(
        (pending) => pending.mutationSeq > sourceSeq,
      );
      if (newerPending.length > 0) {
        const effectiveActorUserId = options.actorUserId ?? reactionState.actorUserId;
        const projected = projectPendingOptimisticReactions(
          reactionState.confirmedMessage,
          reactionState.confirmedSelfAck,
          reactionState.confirmedSelfAckWasReactionOnly,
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
