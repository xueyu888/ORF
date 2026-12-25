import type { ChatFeedSnapshot } from "./chatModels";

let feedSnapshots = new Map<string, ChatFeedSnapshot>();
let prefetchRequests = new Map<string, Promise<boolean>>();
const sessionResetHandlers = new Set<() => void>();

export function chatFeedSessionSnapshots() {
  return feedSnapshots;
}

export function chatFeedSessionPrefetchRequests() {
  return prefetchRequests;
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
  for (const handler of sessionResetHandlers) {
    handler();
  }
}
