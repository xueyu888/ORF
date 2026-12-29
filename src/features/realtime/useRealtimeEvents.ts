import { useEffect, useReducer, useRef } from "react";
import type { AppNotification } from "../../types/orf";
import {
  REALTIME_HEARTBEAT_EVENT,
  REALTIME_HEARTBEAT_INTERVAL_MS,
  REALTIME_RETRY_MS,
  type ChatRealtimeEvent,
  type ClientUpdateAvailable,
  type OrfReadModelInvalidation,
  type RealtimeEvent,
  type WorkLogReminderRequiredRealtimeEvent,
  type WorkLogReminderResolvedRealtimeEvent,
} from "../../types/realtime";
import { getRealtimeClientId } from "./realtimeClientId";
import {
  initialRealtimeConnectionState,
  reduceRealtimeConnectionState,
  type RealtimeConnectionAction,
} from "./realtimeRecoveryModel";

export const REALTIME_SILENCE_TIMEOUT_MS = REALTIME_HEARTBEAT_INTERVAL_MS * 2 + 20_000;
export const REALTIME_RECONNECT_DELAYS_MS = [REALTIME_RETRY_MS, 6_000, 12_000, 30_000] as const;

type RealtimeTimer = ReturnType<typeof setTimeout>;
type RealtimeEventSource = Pick<EventSource, "addEventListener" | "close" | "readyState" | "removeEventListener">;
type RealtimeEventTarget = Pick<EventTarget, "addEventListener" | "removeEventListener">;

export type RealtimeStreamHandlers = {
  onChatEvent?: (event: ChatRealtimeEvent) => void;
  onClientUpdateAvailable?: (update: ClientUpdateAvailable) => void;
  onWorkLogReminderRequired?: (event: WorkLogReminderRequiredRealtimeEvent) => void;
  onWorkLogReminderResolved?: (event: WorkLogReminderResolvedRealtimeEvent) => void;
  onReadModelInvalidation: (invalidation: OrfReadModelInvalidation) => void;
  onNotification: (notification: AppNotification) => void;
};

type RealtimeEventOptions = RealtimeStreamHandlers & {
  enabled: boolean;
  sessionKey?: string | null;
};

export type ConnectRealtimeStreamOptions = {
  cancelSchedule?: (timer: RealtimeTimer) => void;
  closedReadyState?: number;
  createEventSource: (url: string) => RealtimeEventSource;
  dispatch: (action: RealtimeConnectionAction) => void;
  documentTarget?: (RealtimeEventTarget & { visibilityState?: DocumentVisibilityState }) | null;
  getHandlers: () => RealtimeStreamHandlers;
  isOnline?: () => boolean;
  jitter?: (delayMs: number) => number;
  now?: () => number;
  reconnectDelaysMs?: readonly number[];
  schedule?: (run: () => void, delayMs: number) => RealtimeTimer;
  silenceTimeoutMs?: number;
  url: string;
  windowTarget?: RealtimeEventTarget | null;
};

const eventTypes = [
  "notification.created",
  "chat.event",
  "client.update.available",
  "orf.read-model.invalidated",
  "worklog.reminder.required",
  "worklog.reminder.resolved",
] as const;

function applyDefaultJitter(delayMs: number) {
  const factor = 0.85 + Math.random() * 0.3;
  return Math.max(250, Math.round(delayMs * factor));
}

export function connectRealtimeStream(options: ConnectRealtimeStreamOptions) {
  const schedule = options.schedule ?? ((run, delayMs) => globalThis.setTimeout(run, delayMs));
  const cancelSchedule = options.cancelSchedule ?? ((timer) => globalThis.clearTimeout(timer));
  const now = options.now ?? (() => Date.now());
  const isOnline = options.isOnline ?? (() => (typeof navigator === "undefined" ? true : navigator.onLine !== false));
  const silenceTimeoutMs = options.silenceTimeoutMs ?? REALTIME_SILENCE_TIMEOUT_MS;
  const reconnectDelaysMs = options.reconnectDelaysMs ?? REALTIME_RECONNECT_DELAYS_MS;
  const jitter = options.jitter ?? applyDefaultJitter;
  const closedReadyState = options.closedReadyState ?? (typeof EventSource !== "undefined" ? EventSource.CLOSED : 2);

  let closed = false;
  let source: RealtimeEventSource | null = null;
  let detachSource: (() => void) | null = null;
  let watchdogTimer: RealtimeTimer | null = null;
  let reconnectTimer: RealtimeTimer | null = null;
  let reconnectAttempt = 0;
  let lastActivityAt = now();
  let sawOffline = false;

  const clearWatchdog = () => {
    if (watchdogTimer !== null) {
      cancelSchedule(watchdogTimer);
      watchdogTimer = null;
    }
  };

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      cancelSchedule(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const closeCurrentSource = () => {
    detachSource?.();
    detachSource = null;
    if (source) {
      source.close();
      source = null;
    }
  };

  const armWatchdog = (delayMs = silenceTimeoutMs) => {
    clearWatchdog();
    if (closed || !isOnline()) return;
    watchdogTimer = schedule(() => {
      watchdogTimer = null;
      if (closed || !isOnline()) return;
      options.dispatch({ type: "disconnected" });
      connect();
    }, Math.max(1, delayMs));
  };

  const scheduleReconnect = () => {
    if (closed || reconnectTimer !== null || !isOnline()) return;
    const baseDelay = reconnectDelaysMs[Math.min(reconnectAttempt, reconnectDelaysMs.length - 1)] ?? REALTIME_RETRY_MS;
    reconnectAttempt += 1;
    reconnectTimer = schedule(() => {
      reconnectTimer = null;
      if (closed || !isOnline()) return;
      connect();
    }, jitter(baseDelay));
  };

  const recordStreamActivity = () => {
    lastActivityAt = now();
    reconnectAttempt = 0;
    armWatchdog();
  };

  const handleDomainEvent = (event: MessageEvent<string>) => {
    if (closed) return;
    recordStreamActivity();
    const payload = parseRealtimeEvent(event.data);
    if (!payload) return;
    const handlers = options.getHandlers();
    if (payload.kind === "notification.created") handlers.onNotification(payload.notification);
    else if (payload.kind === "chat.event") handlers.onChatEvent?.(payload);
    else if (payload.kind === "client.update.available") handlers.onClientUpdateAvailable?.(payload.update);
    else if (payload.kind === "orf.read-model.invalidated") handlers.onReadModelInvalidation(payload.invalidation);
    else if (payload.kind === "worklog.reminder.required") handlers.onWorkLogReminderRequired?.(payload);
    else if (payload.kind === "worklog.reminder.resolved") handlers.onWorkLogReminderResolved?.(payload);
  };

  const handleHeartbeat = () => {
    if (closed) return;
    recordStreamActivity();
  };

  const connect = () => {
    if (closed) return;
    clearReconnect();
    clearWatchdog();
    closeCurrentSource();
    if (!isOnline()) {
      sawOffline = true;
      options.dispatch({ type: "disconnected" });
      return;
    }

    sawOffline = false;
    lastActivityAt = now();
    options.dispatch({ type: "connecting" });
    const nextSource = options.createEventSource(options.url);
    source = nextSource;

    const handleOpen = () => {
      if (closed || source !== nextSource) return;
      // Do not reset reconnectAttempt on open alone; wait for actual heartbeat or stream payload.
      lastActivityAt = now();
      armWatchdog();
      options.dispatch({ type: "connected" });
    };

    const handleError = () => {
      if (closed || source !== nextSource) return;
      options.dispatch({ type: "disconnected" });
      if (nextSource.readyState === closedReadyState) {
        clearWatchdog();
        closeCurrentSource();
        if (!isOnline()) {
          sawOffline = true;
          return;
        }
        scheduleReconnect();
      } else if (watchdogTimer === null) {
        armWatchdog();
      }
    };

    nextSource.addEventListener("open", handleOpen);
    nextSource.addEventListener("error", handleError);
    nextSource.addEventListener(REALTIME_HEARTBEAT_EVENT, handleHeartbeat);
    for (const type of eventTypes) {
      nextSource.addEventListener(type, handleDomainEvent as EventListener);
    }
    detachSource = () => {
      nextSource.removeEventListener("open", handleOpen);
      nextSource.removeEventListener("error", handleError);
      nextSource.removeEventListener(REALTIME_HEARTBEAT_EVENT, handleHeartbeat);
      for (const type of eventTypes) {
        nextSource.removeEventListener(type, handleDomainEvent as EventListener);
      }
    };
    armWatchdog();
  };

  const handleOffline = () => {
    if (closed) return;
    sawOffline = true;
    clearReconnect();
    clearWatchdog();
    closeCurrentSource();
    options.dispatch({ type: "disconnected" });
  };

  const handleOnline = () => {
    if (closed) return;
    const wasOffline = sawOffline;
    sawOffline = false;
    reconnectAttempt = 0;
    clearReconnect();
    if (wasOffline || !source || source.readyState === closedReadyState || now() - lastActivityAt >= silenceTimeoutMs) {
      connect();
    } else if (watchdogTimer === null) {
      armWatchdog();
    }
  };

  const handleForegroundCheck = () => {
    if (closed || !isOnline()) return;
    // Never cancel or bypass an active exponential backoff reconnect timer on focus/visibility.
    if (reconnectTimer !== null) return;
    if (!source || source.readyState === closedReadyState) {
      connect();
      return;
    }
    const elapsedMs = now() - lastActivityAt;
    if (elapsedMs >= silenceTimeoutMs) {
      options.dispatch({ type: "disconnected" });
      connect();
      return;
    }
    if (watchdogTimer === null) {
      armWatchdog(Math.max(1_000, silenceTimeoutMs - elapsedMs));
    }
  };

  const handleVisibilityChange = () => {
    if (options.documentTarget?.visibilityState === "visible") {
      handleForegroundCheck();
    }
  };

  options.windowTarget?.addEventListener("offline", handleOffline);
  options.windowTarget?.addEventListener("online", handleOnline);
  options.windowTarget?.addEventListener("focus", handleForegroundCheck);
  options.documentTarget?.addEventListener("visibilitychange", handleVisibilityChange);
  connect();

  return () => {
    closed = true;
    clearReconnect();
    clearWatchdog();
    closeCurrentSource();
    options.windowTarget?.removeEventListener("offline", handleOffline);
    options.windowTarget?.removeEventListener("online", handleOnline);
    options.windowTarget?.removeEventListener("focus", handleForegroundCheck);
    options.documentTarget?.removeEventListener("visibilitychange", handleVisibilityChange);
  };
}

export function useRealtimeEvents({
  enabled,
  sessionKey = null,
  onChatEvent,
  onClientUpdateAvailable,
  onWorkLogReminderRequired,
  onWorkLogReminderResolved,
  onNotification,
  onReadModelInvalidation,
}: RealtimeEventOptions) {
  const [connectionState, dispatchConnection] = useReducer(
    reduceRealtimeConnectionState,
    initialRealtimeConnectionState,
  );
  const handlersRef = useRef<RealtimeStreamHandlers>({
    onChatEvent,
    onClientUpdateAvailable,
    onNotification,
    onReadModelInvalidation,
    onWorkLogReminderRequired,
    onWorkLogReminderResolved,
  });
  handlersRef.current = {
    onChatEvent,
    onClientUpdateAvailable,
    onNotification,
    onReadModelInvalidation,
    onWorkLogReminderRequired,
    onWorkLogReminderResolved,
  };

  useEffect(() => {
    if (!enabled || typeof EventSource === "undefined") {
      dispatchConnection({ type: "disabled" });
      return undefined;
    }
    const query = new URLSearchParams({ clientId: getRealtimeClientId() });
    return connectRealtimeStream({
      createEventSource: (url) => new EventSource(url, { withCredentials: true }),
      dispatch: dispatchConnection,
      documentTarget: typeof document === "undefined" ? null : document,
      getHandlers: () => handlersRef.current,
      url: `/api/events?${query.toString()}`,
      windowTarget: typeof window === "undefined" ? null : window,
    });
  }, [enabled, sessionKey]);

  return connectionState;
}

function parseRealtimeEvent(raw: string): RealtimeEvent | null {
  try {
    return JSON.parse(raw) as RealtimeEvent;
  } catch {
    return null;
  }
}
