import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireUserScopeContext } from "../auth/accessPolicy";
import { subscribeRealtimeEvents } from "../realtime/realtimeEventBus";
import { registerRealtimeConnectionCloser } from "../realtime/realtimeConnectionRegistry";
import { runtimeScopeStorageId } from "../repositories/runtimeScope";
import {
  REALTIME_HEARTBEAT_EVENT,
  REALTIME_HEARTBEAT_INTERVAL_MS,
  REALTIME_RETRY_MS,
  type RealtimeEvent,
} from "@orf/contracts/types/realtime";

export { REALTIME_HEARTBEAT_EVENT, REALTIME_HEARTBEAT_INTERVAL_MS, REALTIME_RETRY_MS };

const realtimeQuerySchema = z.object({
  clientId: z.string().trim().min(1).max(128).optional(),
});

export function formatSseEventChunk(event: RealtimeEvent) {
  return `id: ${event.id}\nevent: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function formatSseHeartbeatChunk(now = new Date()) {
  return `event: ${REALTIME_HEARTBEAT_EVENT}\ndata: ${JSON.stringify({ ts: now.toISOString() })}\n\n`;
}

type SseRequestLike = {
  off?: (event: "close" | "error", listener: () => void) => unknown;
  on: (event: "close" | "error", listener: () => void) => unknown;
  socket?: { setNoDelay?: (noDelay?: boolean) => unknown } | null;
};

type SseReplyLike = {
  destroy?: () => unknown;
  destroyed: boolean;
  end: () => unknown;
  off?: (event: "close" | "drain" | "error", listener: () => void) => unknown;
  on: (event: "close" | "error", listener: () => void) => unknown;
  once: (event: "drain", listener: () => void) => unknown;
  writableEnded: boolean;
  write: (chunk: string) => boolean;
  writeHead: (statusCode: number, headers: Record<string, string>) => unknown;
};

const noopSseError = () => undefined;

export function attachRealtimeSseStream(input: {
  clearIntervalFn?: typeof clearInterval;
  clientId?: string;
  now?: () => Date;
  rawReply: SseReplyLike;
  rawRequest: SseRequestLike;
  registerCloser?: typeof registerRealtimeConnectionCloser;
  setIntervalFn?: typeof setInterval;
  subscribe?: typeof subscribeRealtimeEvents;
  teamId: string;
  userId: string;
}) {
  const {
    clearIntervalFn = clearInterval,
    now = () => new Date(),
    rawReply,
    rawRequest,
    registerCloser = registerRealtimeConnectionCloser,
    setIntervalFn = setInterval,
    subscribe = subscribeRealtimeEvents,
  } = input;

  rawRequest.socket?.setNoDelay?.(true);
  rawReply.writeHead(200, {
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "Content-Type": "text/event-stream; charset=utf-8",
    "X-Accel-Buffering": "no",
  });

  let closed = false;
  let backpressured = false;
  let backpressuredSinceHeartbeat = false;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  let unregisterConnection: (() => boolean) | null = null;

  const onDrain = () => {
    if (closed) return;
    backpressured = false;
    backpressuredSinceHeartbeat = false;
  };

  const cleanup = (options?: { destroy?: boolean }) => {
    if (closed) return;
    const shouldDestroy = Boolean(options?.destroy || backpressured);
    closed = true;
    backpressured = false;
    backpressuredSinceHeartbeat = false;
    rawRequest.off?.("close", onClose);
    rawRequest.off?.("error", onError);
    rawReply.off?.("close", onClose);
    rawReply.off?.("error", onError);
    rawReply.off?.("drain", onDrain);
    if (!rawReply.destroyed) {
      // Keep a safe no-op error listener during teardown so async EPIPE/ECONNRESET
      // emitted while ending or destroying the socket cannot become unhandled errors.
      rawReply.on("error", noopSseError);
      rawRequest.on("error", noopSseError);
    }
    if (heartbeat) {
      clearIntervalFn(heartbeat);
      heartbeat = null;
    }
    const unsub = unsubscribe;
    unsubscribe = null;
    unsub?.();
    const unreg = unregisterConnection;
    unregisterConnection = null;
    unreg?.();
    if (!rawReply.destroyed) {
      try {
        if (shouldDestroy && typeof rawReply.destroy === "function") {
          rawReply.destroy();
        } else if (!rawReply.writableEnded) {
          rawReply.end();
        }
      } catch {
        // Socket is already closing or broken.
      }
    }
  };

  const onClose = () => cleanup();
  const onError = () => cleanup({ destroy: true });

  const writeFrame = (frame: string, kind: "event" | "heartbeat") => {
    if (closed || rawReply.destroyed || rawReply.writableEnded) {
      cleanup();
      return false;
    }
    if (backpressured) {
      if (kind === "heartbeat") {
        if (backpressuredSinceHeartbeat) {
          cleanup({ destroy: true });
          return false;
        }
        backpressuredSinceHeartbeat = true;
        return true;
      }
      // Do not silently drop business events behind a stalled buffer; destroy so
      // the client reconnects and reconciles missed state via /api/chat/sync.
      cleanup({ destroy: true });
      return false;
    }
    try {
      const acceptedWithoutBackpressure = rawReply.write(frame);
      if (closed) return false;
      if (!acceptedWithoutBackpressure) {
        backpressured = true;
        backpressuredSinceHeartbeat = false;
        rawReply.once("drain", onDrain);
      }
      return true;
    } catch {
      cleanup({ destroy: true });
      return false;
    }
  };

  rawRequest.on("close", onClose);
  rawRequest.on("error", onError);
  rawReply.on("close", onClose);
  rawReply.on("error", onError);

  if (!writeFrame(`retry: ${REALTIME_RETRY_MS}\n\n${formatSseHeartbeatChunk(now())}`, "heartbeat")) {
    return onClose;
  }

  const sub = subscribe({
    clientId: input.clientId,
    teamId: input.teamId,
    userId: input.userId,
    send: (event) => writeFrame(formatSseEventChunk(event), "event"),
  });
  if (closed) {
    sub();
    return onClose;
  }
  unsubscribe = sub;

  const unreg = registerCloser(onClose);
  if (closed) {
    unreg();
    return onClose;
  }
  unregisterConnection = unreg;

  heartbeat = setIntervalFn(() => {
    writeFrame(formatSseHeartbeatChunk(now()), "heartbeat");
  }, REALTIME_HEARTBEAT_INTERVAL_MS);

  return onClose;
}

export function registerRealtimeRoutes(app: FastifyInstance) {
  app.get("/api/events", async (request, reply) => {
    const context = await requireUserScopeContext(request, reply);
    if (!context) {
      return reply;
    }
    const query = realtimeQuerySchema.parse(request.query);

    reply.hijack();
    attachRealtimeSseStream({
      clientId: query.clientId,
      rawReply: reply.raw,
      rawRequest: request.raw,
      teamId: runtimeScopeStorageId(context.scope),
      userId: context.user.id,
    });
  });
}
