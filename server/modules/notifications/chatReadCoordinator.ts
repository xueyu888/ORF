import type { ChatChannel } from "@orf/contracts/types/orf";
import {
  findNotificationProjectionEventIdForMessage,
  listReadNotificationProjectionEventIds,
} from "../../chat/notificationChatProjectionRepository";
import { publishChatChannelRealtime } from "../../chat/chatChannelRealtime";
import { withPgTransaction } from "../../db/unitOfWork";
import { publishRealtimeReadModelInvalidation } from "../../realtime/realtimeEventBus";
import {
  advanceChatChannelReadState,
  getVisibleChatChannel,
  setChatChannelUnreadState,
  type ChatActor,
} from "../../repositories/chatRepository";
import type { Outcome } from "../../repositories/chatRepositoryModel";
import {
  markNotificationReceiptsReadByEventIds,
  markNotificationReceiptsUnreadByEventIds,
} from "./receiptsRepository";

type ReadChangeReceipt = {
  channelId: string;
  teamId: string;
  userId: string;
};

function publishChatReadChanged(input: { actorUserId: string; channelId: string; teamId: string }) {
  publishChatChannelRealtime({
    actorUserId: input.actorUserId,
    channelId: input.channelId,
    eventType: "read.changed",
    recipientUserIds: [input.actorUserId],
    teamId: input.teamId,
  });
}

function publishNotificationReadChanged(input: { actorUserId: string; teamId: string }) {
  publishRealtimeReadModelInvalidation(input.teamId, {
    actorUserId: input.actorUserId,
    models: ["notifications"],
    reason: "notification.changed",
  });
}

export async function markChatChannelRead(
  channelId: string,
  actor: ChatActor,
  options: { includeThreads?: boolean; messageId?: string | null } = {},
): Promise<Outcome<{ channel: ChatChannel }>> {
  const txResult = await withPgTransaction<
    | { earlyOutcome: Outcome<{ channel: ChatChannel }> }
    | { changed: ReadChangeReceipt; earlyOutcome: null; notificationReadCount: number }
  >(async (client, controls) => {
    const chatRead = await advanceChatChannelReadState(client, channelId, actor, options);
    if (chatRead.status !== "ok") {
      controls.rollback();
      return { earlyOutcome: chatRead };
    }
    const eventIds = await listReadNotificationProjectionEventIds(client, {
      actor,
      channelId: chatRead.channelId,
      readThroughAt: chatRead.readThroughAt,
      teamId: chatRead.teamId,
    });
    const notificationReadCount = await markNotificationReceiptsReadByEventIds(client, {
      eventIds,
      readAt: chatRead.readAt,
      teamId: chatRead.teamId,
      userId: chatRead.userId,
    });
    return {
      changed: { channelId: chatRead.channelId, teamId: chatRead.teamId, userId: chatRead.userId },
      earlyOutcome: null,
      notificationReadCount,
    };
  });
  if (txResult.earlyOutcome) return txResult.earlyOutcome;

  const updated = await getVisibleChatChannel(actor, channelId);
  if (!updated) return { status: "notFound" };
  publishChatReadChanged({
    actorUserId: txResult.changed.userId,
    channelId: txResult.changed.channelId,
    teamId: txResult.changed.teamId,
  });
  if (txResult.notificationReadCount > 0) {
    publishNotificationReadChanged({
      actorUserId: txResult.changed.userId,
      teamId: txResult.changed.teamId,
    });
  }
  return { status: "ok", channel: updated };
}

export async function setChatChannelUnread(
  input: { channelId: string; messageId?: string | null },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel }>> {
  const txResult = await withPgTransaction<
    | { earlyOutcome: Outcome<{ channel: ChatChannel }> }
    | { changed: ReadChangeReceipt | null; earlyOutcome: null; notificationUnreadCount: number }
  >(async (client, controls) => {
    const chatUnread = await setChatChannelUnreadState(client, input, actor);
    if (chatUnread.status !== "ok") {
      controls.rollback();
      return { earlyOutcome: chatUnread };
    }
    if (!chatUnread.targetMessageId) {
      return { changed: null, earlyOutcome: null, notificationUnreadCount: 0 };
    }
    const eventId = await findNotificationProjectionEventIdForMessage(client, {
      actor,
      channelId: chatUnread.channelId,
      messageId: chatUnread.targetMessageId,
      teamId: chatUnread.teamId,
    });
    const notificationUnreadCount = eventId
      ? await markNotificationReceiptsUnreadByEventIds(client, {
        eventIds: [eventId],
        teamId: chatUnread.teamId,
        userId: chatUnread.userId,
      })
      : 0;
    return {
      changed: { channelId: chatUnread.channelId, teamId: chatUnread.teamId, userId: chatUnread.userId },
      earlyOutcome: null,
      notificationUnreadCount,
    };
  });
  if (txResult.earlyOutcome) return txResult.earlyOutcome;

  const updated = await getVisibleChatChannel(actor, input.channelId);
  if (!updated) return { status: "notFound" };
  if (txResult.changed) {
    publishChatReadChanged({
      actorUserId: txResult.changed.userId,
      channelId: txResult.changed.channelId,
      teamId: txResult.changed.teamId,
    });
  }
  if (txResult.changed && txResult.notificationUnreadCount > 0) {
    publishNotificationReadChanged({
      actorUserId: txResult.changed.userId,
      teamId: txResult.changed.teamId,
    });
  }
  return { status: "ok", channel: updated };
}
