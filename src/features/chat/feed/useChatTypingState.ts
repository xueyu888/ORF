import { useCallback, useEffect, useRef, useState } from "react";
import { publishChatTypingRequest } from "../../../state/apiClient";

const typingPublishThrottleMs = 2500;
const typingExpirySweepMs = 1000;

export type ChatTypingState = {
  expiresAt: string;
  userId: string;
  userName: string;
};

type UseChatTypingStateInput = {
  activeChannelId?: string | null;
  currentUserId?: string;
};

export function useChatTypingState({ activeChannelId, currentUserId }: UseChatTypingStateInput) {
  const [typingByUser, setTypingByUser] = useState<Map<string, ChatTypingState>>(new Map());
  const lastTypingSentAtByChannelRef = useRef(new Map<string, number>());

  useEffect(() => {
    setTypingByUser((items) => (items.size === 0 ? items : new Map()));
  }, [activeChannelId]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      setTypingByUser((items) => {
        if (items.size === 0) return items;
        const now = Date.now();
        let hasExpired = false;
        for (const typing of items.values()) {
          if (new Date(typing.expiresAt).getTime() <= now) {
            hasExpired = true;
            break;
          }
        }
        if (!hasExpired) return items;
        const next = new Map<string, ChatTypingState>();
        for (const [userId, typing] of items) {
          if (new Date(typing.expiresAt).getTime() > now) next.set(userId, typing);
        }
        return next;
      });
    }, typingExpirySweepMs);
    return () => window.clearInterval(timer);
  }, []);

  const publishTyping = useCallback((channelId = activeChannelId ?? undefined) => {
    if (!channelId) return;
    const currentTime = Date.now();
    const lastTypingSentAt = lastTypingSentAtByChannelRef.current.get(channelId) ?? 0;
    if (currentTime - lastTypingSentAt < typingPublishThrottleMs) return;
    lastTypingSentAtByChannelRef.current.set(channelId, currentTime);
    void publishChatTypingRequest(channelId).catch(() => undefined);
  }, [activeChannelId]);

  const applyTypingEvent = useCallback(
    (channelId: string, typing?: ChatTypingState) => {
      if (!typing || channelId !== activeChannelId || typing.userId === currentUserId) return;
      setTypingByUser((items) => {
        const next = new Map(items);
        next.set(typing.userId, typing);
        return next;
      });
    },
    [activeChannelId, currentUserId],
  );

  return { applyTypingEvent, publishTyping, typingByUser };
}
