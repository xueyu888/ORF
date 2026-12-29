import type { ChatSyncEventType } from "../../../domain/chatSync";
import type { ChatRealtimeEventType } from "../../../types/realtime";

export type ChatRealtimeReconciliationScope = {
  bootstrap: boolean;
  feed: boolean;
  thread: boolean;
};

const noReconciliation: ChatRealtimeReconciliationScope = {
  bootstrap: false,
  feed: false,
  thread: false,
};

export function chatRealtimeReconciliationScope(
  eventType: ChatRealtimeEventType | ChatSyncEventType,
): ChatRealtimeReconciliationScope {
  if (eventType === "typing") return noReconciliation;
  if (eventType === "member.changed" || eventType === "channel.member.changed") {
    return { bootstrap: true, feed: true, thread: false };
  }
  if (eventType === "read.changed" || eventType === "channel.read.changed" || eventType === "thread.read.changed") {
    return { bootstrap: true, feed: false, thread: false };
  }
  if (eventType === "message.created" || eventType === "message.deleted") {
    return { bootstrap: true, feed: true, thread: true };
  }
  if (
    eventType === "message.updated" ||
    eventType === "reaction.changed" ||
    eventType === "message.pin.changed" ||
    eventType === "message.save.changed"
  ) {
    return { bootstrap: false, feed: true, thread: true };
  }
  if (eventType === "thread.follow.changed") {
    return { bootstrap: true, feed: false, thread: true };
  }
  return { bootstrap: true, feed: false, thread: false };
}
