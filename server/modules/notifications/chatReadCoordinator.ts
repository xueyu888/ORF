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
} from "../chat";
import type { Outcome } from "../../repositories/chatRepositoryModel";
import {
  markNotificationReceiptsReadByEventIds,
  markNotificationReceiptsUnreadByEventIds,
} from "./receiptsRepository";

type ReadChangeReceipt = {
  channelId: string;
  lastReadOrderKey: string | null;
  readStateVersion: string | null;
  teamId: string;
  userId: string;
};

type ChatChannelReadStateResult = {
  channel: ChatChannel;
  lastReadOrderKey?: string | null;
  readStateVersion: string | null;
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
  publishRealtimeReadModelInvalidation(
    input.teamId,
    {
      actorUserId: input.actorUserId,
      models: ["notifications"],
      reason: "notification.changed",
    },
    input.actorUserId,
  );
}

export async function markChatChannelRead(
  channelId: string,
  actor: ChatActor,
  options: { includeThreads?: boolean; messageId?: string | null } = {},
): Promise<Outcome<ChatChannelReadStateResult>> {
  const txResult = await withPgTransaction<
    | { earlyOutcome: Outcome<ChatChannelReadStateResult> }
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
      readThroughMessageId: chatRead.readThroughMessageId,
      teamId: chatRead.teamId,
    });
    const notificationReadCount = await markNotificationReceiptsReadByEventIds(client, {
      eventIds,
      readAt: chatRead.readAt,
      teamId: chatRead.teamId,
      userId: chatRead.userId,
    });
    return {
      changed: {
        channelId: chatRead.channelId,
        lastReadOrderKey: chatRead.lastReadOrderKey,
        readStateVersion: chatRead.readStateVersion,
        teamId: chatRead.teamId,
        userId: chatRead.userId,
      },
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
  return {
    status: "ok",
    channel: updated,
    lastReadOrderKey: txResult.changed.lastReadOrderKey,
    readStateVersion: txResult.changed.readStateVersion,
  };
}

export async function setChatChannelUnread(
  input: { channelId: string; messageId?: string | null },
  actor: ChatActor,
): Promise<Outcome<ChatChannelReadStateResult>> {
  const txResult = await withPgTransaction<
    | { earlyOutcome: Outcome<ChatChannelReadStateResult> }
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
      changed: {
        channelId: chatUnread.channelId,
        lastReadOrderKey: chatUnread.lastReadOrderKey,
        readStateVersion: chatUnread.readStateVersion,
        teamId: chatUnread.teamId,
        userId: chatUnread.userId,
      },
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
  return {
    status: "ok",
    channel: updated,
    lastReadOrderKey: txResult.changed?.lastReadOrderKey ?? null,
    readStateVersion: txResult.changed?.readStateVersion ?? null,
  };
}
