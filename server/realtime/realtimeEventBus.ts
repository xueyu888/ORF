import type { AppNotification } from "@orf/contracts/types/orf";
import type {
  ChatRealtimeEvent,
  ClientUpdateAvailable,
  OrfReadModelInvalidation,
  RealtimeEvent,
  SystemBroadcast,
} from "@orf/contracts/types/realtime";
import type { WorkLogReminderState } from "@orf/contracts/types/orf";
import { connectRealtimePresence, disconnectRealtimePresence } from "./presenceRegistry";

type RealtimeSubscriber = {
  clientId?: string | null;
  id: string;
  teamId: string;
  userId: string;
  send: (event: RealtimeEvent) => unknown;
};

const subscribersByUser = new Map<string, Map<string, RealtimeSubscriber>>();
const subscribersByTeam = new Map<string, Map<string, RealtimeSubscriber>>();

const nowIso = () => new Date().toISOString();
const makeEventId = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2)}`;

function subscriberKey(teamId: string, userId: string) {
  return `${teamId}:${userId}`;
}

function removeSubscriber(subscriber: RealtimeSubscriber) {
  const key = subscriberKey(subscriber.teamId, subscriber.userId);
  const userSubscribers = subscribersByUser.get(subscriberKey(subscriber.teamId, subscriber.userId));
  userSubscribers?.delete(subscriber.id);
  if (userSubscribers?.size === 0) {
    subscribersByUser.delete(key);
  }

  const teamSubscribers = subscribersByTeam.get(subscriber.teamId);
  teamSubscribers?.delete(subscriber.id);
  if (teamSubscribers?.size === 0) {
    subscribersByTeam.delete(subscriber.teamId);
  }

  return disconnectRealtimePresence(subscriber.id);
}

export function publishPresenceInvalidation(teamId: string, userId: string) {
  publishRealtimeReadModelInvalidation(teamId, {
    actorUserId: userId,
    models: ["users"],
    reason: "user.presence.changed",
    target: { id: userId, type: "user" },
  });
}

function deliverRealtimeEvent(subscriber: RealtimeSubscriber, event: RealtimeEvent) {
  try {
    if (subscriber.send(event) !== false) return true;
  } catch {
    // The shared cleanup below removes connections that are no longer writable.
  }
  if (removeSubscriber(subscriber)) {
    publishPresenceInvalidation(subscriber.teamId, subscriber.userId);
  }
  return false;
}

export type RealtimePublishResult = {
  failureCount: number;
  successCount: number;
  targetCount: number;
};

const emptyRealtimePublishResult = (): RealtimePublishResult => ({ failureCount: 0, successCount: 0, targetCount: 0 });

export function subscribeRealtimeEvents(input: {
  clientId?: string | null;
  id?: string;
  teamId: string;
  userId: string;
  send: (event: RealtimeEvent) => unknown;
}) {
  const key = subscriberKey(input.teamId, input.userId);
  const subscriber: RealtimeSubscriber = {
    clientId: input.clientId,
    id: input.id ?? makeEventId("realtime-subscriber"),
    teamId: input.teamId,
    userId: input.userId,
    send: input.send,
  };
  const userSubscribers = subscribersByUser.get(key) ?? new Map<string, RealtimeSubscriber>();
  userSubscribers.set(subscriber.id, subscriber);
  subscribersByUser.set(key, userSubscribers);
  const teamSubscribers = subscribersByTeam.get(subscriber.teamId) ?? new Map<string, RealtimeSubscriber>();
  teamSubscribers.set(subscriber.id, subscriber);
  subscribersByTeam.set(subscriber.teamId, teamSubscribers);

  if (connectRealtimePresence({
    clientId: subscriber.clientId,
    sessionId: subscriber.id,
    teamId: subscriber.teamId,
    userId: subscriber.userId,
  })) {
    publishPresenceInvalidation(subscriber.teamId, subscriber.userId);
  }

  return () => {
    if (removeSubscriber(subscriber)) {
      publishPresenceInvalidation(subscriber.teamId, subscriber.userId);
    }
  };
}

export function publishRealtimeNotification(teamId: string, notification: AppNotification) {
  publishRealtimeEventToUser(teamId, notification.recipientUserId, {
    id: makeEventId("notification-event"),
    kind: "notification.created",
    createdAt: nowIso(),
    notification,
  });
}

export function publishRealtimeSystemBroadcast(teamId: string, broadcast: SystemBroadcast) {
  publishRealtimeEventToTeam(teamId, {
    id: makeEventId("system-broadcast-event"),
    kind: "system.broadcast",
    createdAt: nowIso(),
    broadcast,
  });
}

export function publishRealtimeSystemBroadcastToUsers(teamId: string, userIds: string[], broadcast: SystemBroadcast) {
  const event: RealtimeEvent = {
    id: makeEventId("system-broadcast-event"),
    kind: "system.broadcast",
    createdAt: nowIso(),
    broadcast,
  };
  for (const userId of Array.from(new Set(userIds.map((id) => id.trim()).filter(Boolean)))) {
    publishRealtimeEventToUser(teamId, userId, event);
  }
}

export function publishRealtimeClientUpdateAvailable(teamId: string, update: ClientUpdateAvailable) {
  publishRealtimeEventToTeam(teamId, {
    id: makeEventId("client-update-event"),
    kind: "client.update.available",
    createdAt: nowIso(),
    update,
  });
}

export function publishRealtimeWorkLogReminderRequired(teamId: string, userId: string, reminder: WorkLogReminderState) {
  publishRealtimeEventToUser(teamId, userId, {
    id: makeEventId("worklog-reminder-required-event"),
    kind: "worklog.reminder.required",
    createdAt: nowIso(),
    reminder,
  });
}

export function publishRealtimeWorkLogReminderResolved(teamId: string, userId: string, reminder: WorkLogReminderState) {
  publishRealtimeEventToUser(teamId, userId, {
    id: makeEventId("worklog-reminder-resolved-event"),
    kind: "worklog.reminder.resolved",
    createdAt: nowIso(),
    reminder,
  });
}

export function publishRealtimeReadModelInvalidation(
  teamId: string,
  invalidation: Omit<OrfReadModelInvalidation, "createdAt" | "id"> & Partial<Pick<OrfReadModelInvalidation, "createdAt" | "id">>,
  targetUserId?: string,
) {
  const createdAt = invalidation.createdAt ?? nowIso();
  const id = invalidation.id ?? makeEventId("orf-read-model-invalidation");
  const event: RealtimeEvent = {
    id,
    kind: "orf.read-model.invalidated",
    createdAt,
    invalidation: {
      ...invalidation,
      id,
      createdAt,
    },
  };
  if (targetUserId !== undefined) publishRealtimeEventToUser(teamId, targetUserId, event);
  else publishRealtimeEventToTeam(teamId, event);
}

export function publishRealtimeChatEvent(teamId: string, recipientUserIds: string[], event: Omit<ChatRealtimeEvent, "createdAt" | "id" | "kind"> & Partial<Pick<ChatRealtimeEvent, "createdAt" | "id">>) {
  const createdAt = event.createdAt ?? nowIso();
  const id = event.id ?? makeEventId("chat-event");
  const payload: ChatRealtimeEvent = {
    ...event,
    id,
    kind: "chat.event",
    createdAt,
  };
  const result = emptyRealtimePublishResult();
  for (const userId of Array.from(new Set(recipientUserIds))) {
    const userResult = publishRealtimeEventToUser(teamId, userId, payload);
    result.targetCount += userResult.targetCount;
    result.successCount += userResult.successCount;
    result.failureCount += userResult.failureCount;
  }
  return result;
}

export function publishRealtimeEventToUser(teamId: string, userId: string, event: RealtimeEvent) {
  const subscribers = subscribersByUser.get(subscriberKey(teamId, userId));
  if (!subscribers) return emptyRealtimePublishResult();

  const result = emptyRealtimePublishResult();
  for (const subscriber of Array.from(subscribers.values())) {
    result.targetCount += 1;
    if (deliverRealtimeEvent(subscriber, event)) result.successCount += 1;
    else result.failureCount += 1;
  }
  return result;
}

export function publishRealtimeEventToTeam(teamId: string, event: RealtimeEvent) {
  const subscribers = subscribersByTeam.get(teamId);
  if (!subscribers) return emptyRealtimePublishResult();

  const result = emptyRealtimePublishResult();
  for (const subscriber of Array.from(subscribers.values())) {
    result.targetCount += 1;
    if (deliverRealtimeEvent(subscriber, event)) result.successCount += 1;
    else result.failureCount += 1;
  }
  return result;
}

export function realtimeSubscriberCount() {
  return Array.from(subscribersByTeam.values()).reduce((sum, subscribers) => sum + subscribers.size, 0);
}

export function realtimeOnlineTeamIds() {
  return Array.from(subscribersByTeam.keys());
}

export function realtimeConnectedUserIds(teamId: string) {
  const subscribers = subscribersByTeam.get(teamId);
  if (!subscribers) return new Set<string>();
  return new Set(Array.from(subscribers.values()).map((subscriber) => subscriber.userId));
}
