import { useEffect, useRef } from "react";
import { subscribeChatRealtimeEvents, type ChatViewEvent } from "../../realtime/chatRealtimeEventBus";

export function useChatRealtimeEvents(onEvent: (event: ChatViewEvent) => void) {
  const onEventRef = useRef(onEvent);
  onEventRef.current = onEvent;

  useEffect(() => subscribeChatRealtimeEvents((event) => onEventRef.current(event)), []);
}
