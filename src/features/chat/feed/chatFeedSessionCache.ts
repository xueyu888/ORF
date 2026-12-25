import type { ChatFeedSnapshot } from "./chatModels";
import type { ChatMessage } from "../../../types/orf";

let feedSnapshots = new Map<string, ChatFeedSnapshot>();
let prefetchRequests = new Map<string, Promise<boolean>>();
let threadPendingReplies = new Map<string, ChatMessage[]>();
const sessionResetHandlers = new Set<() => void>();

export function chatFeedSessionSnapshots() {
  return feedSnapshots;
}

export function chatFeedSessionPrefetchRequests() {
  return prefetchRequests;
}

export function chatThreadSessionPendingReplies() {
  return threadPendingReplies;
}

export function registerChatSessionResetHandler(handler: () => void) {
  sessionResetHandlers.add(handler);
  return () => {
    sessionResetHandlers.delete(handler);
  };
}

export function clearChatFeedSessionCache() {
  feedSnapshots = new Map<string, ChatFeedSnapshot>();
  prefetchRequests = new Map<string, Promise<boolean>>();
  threadPendingReplies = new Map<string, ChatMessage[]>();
  for (const handler of sessionResetHandlers) {
    handler();
  }
}
