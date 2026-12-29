import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import test from "node:test";
import Fastify from "fastify";
import type { PoolClient } from "pg";
import {
  CHAT_SYNC_PROTOCOL_VERSION,
  chatSyncEventTypes,
  chatSyncMetadataKeysByEventType,
  parseStoredChatSyncCursor,
  type ChatSyncResponse,
  type StoredChatSyncCursor,
} from "../src/domain/chatSync";
import {
  resolveChatSyncCheckpoint,
  resolveChatSyncRecovery,
} from "../src/features/chat/chatSyncRecovery";
import {
  clearTabChatSyncCursors,
  readChatSyncCursor,
  writeChatSyncCursor,
} from "../src/features/chat/chatSyncCursor";
import { sanitizeChatSyncMetadata } from "../server/chat/chatSyncEventModel";
import {
  CHAT_SYNC_EVENT_MAX_PER_TEAM,
  CHAT_SYNC_EVENT_RETENTION_DAYS,
} from "../server/chat/chatSyncEventRetentionScheduler";
import { maxChatSyncCursor, resolveChatSyncBoundsFallback } from "../server/chat/chatSyncRepository";
import { publishChatMessageMutationRealtime } from "../server/chat/chatMessageRealtime";
import { closeChatPoll, replaceChatPollVote } from "../server/chat/chatPollRepository";
import { isBlockedWebLinkAddress } from "../server/chat/chatWebLinkTitleService";
import {
  afterReadWatermarkSql,
  atOrBeforeReadWatermarkSql,
  effectiveAnchorLastReadAtSql,
  effectiveLastReadAtSql,
  manualUnreadMainTargetCandidateSql,
  readWatermarkAdvancesSql,
  readWatermarkCoversSql,
} from "../server/chat/chatUnreadSql";
import { validateChatSyncEventSchema } from "../server/db/schemaGuard";
import { formatContentDispositionHeader } from "../server/http/rangedContentResponse";
import {
  CHAT_ATTACHMENT_CONTENT_SECURITY_POLICY,
  chatAttachmentContentDisposition,
} from "../server/modules/chat/attachments";
import {
  buildChatMessageBeforePagination,
  buildChatMessagePageCursor,
  getChatThread,
} from "../server/modules/chat/messages";
import {
  advanceChatChannelReadState,
  setChatChannelUnreadState,
} from "../server/modules/chat/readState";
import { listSavedChatMessages } from "../server/modules/chat/searchAndBookmarks";
import { hasReadableChannel, type ChatActor } from "../server/modules/chat/shared";
import { markChatChannelRead } from "../server/modules/notifications/chatReadCoordinator";
import { chatThreadReadThroughAt, toChannelMember } from "../server/repositories/chatRepositoryModel";
import { subscribeRealtimeEvents } from "../server/realtime/realtimeEventBus";
import {
  REALTIME_HEARTBEAT_EVENT,
  REALTIME_HEARTBEAT_INTERVAL_MS,
  REALTIME_RETRY_MS,
  attachRealtimeSseStream,
  formatSseEventChunk,
  formatSseHeartbeatChunk,
} from "../server/routes/realtimeRoutes";

const fingerprintA = "a".repeat(64);
const fingerprintB = "b".repeat(64);

function response(overrides: Partial<ChatSyncResponse> = {}): ChatSyncResponse {
  return {
    events: [],
    fallbackReason: null,
    hasMore: false,
    mode: "incremental",
    nextCursor: "10",
    permissionFingerprint: fingerprintA,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
    teamId: "team-1",
    ...overrides,
  };
}

test("chat sync metadata strips message bodies, attachment data and unknown future fields", () => {
  assert.deepEqual(sanitizeChatSyncMetadata("message.created", {
    attachmentBody: "secret attachment",
    body: "secret message",
    content: "secret content",
    parentMessageId: "parent-1",
    rootMessageId: "root-1",
    version: "2026-07-11T10:00:00.000Z",
  }), {
    parentMessageId: "parent-1",
    rootMessageId: "root-1",
    version: "2026-07-11T10:00:00.000Z",
  });
});

test("stored chat sync cursors require a team, installation-scoped permission fingerprint and decimal cursor", () => {
  const valid: StoredChatSyncCursor = {
    cursor: "123",
    permissionFingerprint: fingerprintA,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
    teamId: "team-1",
  };
  assert.deepEqual(parseStoredChatSyncCursor(valid), valid);
  assert.equal(parseStoredChatSyncCursor({ ...valid, cursor: "12.3" }), null);
  assert.equal(parseStoredChatSyncCursor({ ...valid, cursor: "9223372036854775808" }), null);
  assert.equal(parseStoredChatSyncCursor({ ...valid, permissionFingerprint: "short" }), null);
  assert.equal(parseStoredChatSyncCursor({ ...valid, protocolVersion: 2 }), null);
});

test("chat sync recovery drains every incremental page before returning one durable checkpoint", async () => {
  const requests: Array<string | undefined> = [];
  const checkpoint = await resolveChatSyncCheckpoint({
    storedCursor: {
      cursor: "10",
      permissionFingerprint: fingerprintA,
      protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
      teamId: "team-1",
    },
    fetchPage: async (request) => {
      requests.push(request.cursor);
      return requests.length === 1
        ? response({ hasMore: true, nextCursor: "20" })
        : response({ nextCursor: "30" });
    },
  });
  assert.deepEqual(requests, ["10", "20"]);
  assert.deepEqual(checkpoint, {
    cursor: "30",
    permissionFingerprint: fingerprintA,
    teamId: "team-1",
  });
});

test("a cursor from another team is discarded and retried through full reconciliation", async () => {
  const requests: Array<{ cursor?: string; permissionFingerprint?: string }> = [];
  const checkpoint = await resolveChatSyncCheckpoint({
    storedCursor: {
      cursor: "99",
      permissionFingerprint: fingerprintB,
      protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
      teamId: "old-team",
    },
    fetchPage: async (request) => {
      requests.push(request);
      return requests.length === 1
        ? response({ nextCursor: "100", permissionFingerprint: fingerprintA, teamId: "team-1" })
        : response({ fallbackReason: "cursor_missing", mode: "full", nextCursor: "101" });
    },
  });
  assert.equal(requests[0]?.cursor, "99");
  assert.equal(requests[0]?.permissionFingerprint, fingerprintB);
  assert.equal(requests[1]?.cursor, undefined);
  assert.equal(requests[1]?.permissionFingerprint, undefined);
  assert.equal(checkpoint.cursor, "101");
  assert.equal(checkpoint.teamId, "team-1");
});

test("retention and schema contracts enforce the approved 30-day and one-million-per-team boundary", () => {
  assert.equal(CHAT_SYNC_EVENT_RETENTION_DAYS, 30);
  assert.equal(CHAT_SYNC_EVENT_MAX_PER_TEAM, 1_000_000);
  assert.deepEqual(validateChatSyncEventSchema({
    columns: [
      "seq", "team_id", "protocol_version", "event_type", "object_type", "object_id",
      "channel_id", "actor_user_id", "occurred_at", "metadata_json",
    ].map((columnName) => ({ columnName, isNullable: columnName === "actor_user_id" ? "YES" : "NO", tableName: "chat_sync_events" })),
    constraints: [{ constraintName: "chat_sync_events_metadata_keys_check", definition: "CHECK (...)" }],
  }), []);
});

test("chat sync migration stores one logical event shape without recipient rows or duplicated content columns", async () => {
  const migration = await readFile(new URL("../drizzle/0086_chat_sync_events.sql", import.meta.url), "utf8");
  const tableDefinition = migration.slice(0, migration.indexOf("--> statement-breakpoint"));
  assert.match(tableDefinition, /"team_id" text NOT NULL/);
  assert.match(tableDefinition, /"seq" bigserial PRIMARY KEY NOT NULL/);
  assert.match(tableDefinition, /"metadata_json" jsonb/);
  assert.doesNotMatch(tableDefinition, /recipient_user_id|message_body|attachment_body|"body"|"content"/i);
  assert.match(migration, /AFTER INSERT OR UPDATE OR DELETE ON chat_messages/);
  assert.match(migration, /'message\.created'/);
  const guardMigration = await readFile(new URL("../drizzle/0087_chat_sync_metadata_guard.sql", import.meta.url), "utf8");
  assert.match(guardMigration, /chat_sync_events_metadata_keys_check/);
  assert.match(guardMigration, /pg_column_size\("metadata_json"\) <= 4096/);
  assert.match(guardMigration, /"metadata_json" - ARRAY\['parentMessageId', 'rootMessageId', 'version'\]/);
  for (const eventType of chatSyncEventTypes) {
    assert.ok(migration.includes(`'${eventType}'`), `migration is missing ${eventType}`);
    for (const metadataKey of chatSyncMetadataKeysByEventType[eventType]) {
      assert.ok(guardMigration.includes(`'${metadataKey}'`), `metadata guard is missing ${eventType}.${metadataKey}`);
    }
  }
});

test("chat sync cursor comparison and bounds fallback stay numerically monotonic across digit boundaries", () => {
  assert.equal(maxChatSyncCursor("9", "10"), "10");
  assert.equal(maxChatSyncCursor("10", "9"), "10");
  assert.equal(maxChatSyncCursor("99", "100"), "100");
  assert.equal(maxChatSyncCursor(null, "10"), "10");

  assert.equal(resolveChatSyncBoundsFallback({
    bounds: { latestSeq: "10", oldestSeq: "1" },
    cursor: "9",
    expectedPermissionFingerprint: fingerprintA,
    permissionFingerprint: fingerprintA,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
  }), null);
  assert.equal(resolveChatSyncBoundsFallback({
    bounds: { latestSeq: null, oldestSeq: null },
    cursor: "0",
    expectedPermissionFingerprint: fingerprintA,
    permissionFingerprint: fingerprintA,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
  }), null);
  assert.deepEqual(resolveChatSyncBoundsFallback({
    bounds: { latestSeq: null, oldestSeq: null },
    cursor: "42",
    expectedPermissionFingerprint: fingerprintA,
    permissionFingerprint: fingerprintA,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
  }), { nextCursor: "0", reason: "cursor_gap" });
  assert.deepEqual(resolveChatSyncBoundsFallback({
    bounds: { latestSeq: "99", oldestSeq: "1" },
    cursor: "100",
    expectedPermissionFingerprint: fingerprintA,
    permissionFingerprint: fingerprintA,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
  }), { nextCursor: "99", reason: "cursor_gap" });
  assert.deepEqual(resolveChatSyncBoundsFallback({
    bounds: { latestSeq: "100", oldestSeq: "10" },
    cursor: "9",
    expectedPermissionFingerprint: fingerprintA,
    permissionFingerprint: fingerprintA,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
  }), { nextCursor: "100", reason: "cursor_expired" });
  assert.deepEqual(resolveChatSyncBoundsFallback({
    bounds: { latestSeq: "10", oldestSeq: "1" },
    cursor: "9",
    expectedPermissionFingerprint: fingerprintA,
    permissionFingerprint: fingerprintB,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
  }), { nextCursor: "10", reason: "permission_changed" });
  assert.deepEqual(resolveChatSyncBoundsFallback({
    bounds: { latestSeq: null, oldestSeq: null },
    cursor: "42",
    expectedPermissionFingerprint: fingerprintA,
    permissionFingerprint: fingerprintB,
    protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
  }), { nextCursor: "0", reason: "permission_changed" });
});

test("chat sync repository sorts by bigint table column rather than shadowed text alias", async () => {
  const source = await readFile(new URL("../server/chat/chatSyncRepository.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /ORDER BY\s+seq\s+ASC/i);
  assert.equal((source.match(/ORDER BY event\.seq ASC/g) ?? []).length, 2);
  assert.match(source, /OFFSET \$3\s+LIMIT 1/);
  assert.match(source, /maxChatSyncCursor\(bounds\.latest_seq, nextCursor\)/);
});

test("realtime SSE emits explicit named heartbeat events and cleans up dead streams", async () => {
  assert.equal(REALTIME_HEARTBEAT_EVENT, "heartbeat");
  assert.equal(REALTIME_HEARTBEAT_INTERVAL_MS, 25_000);
  assert.equal(REALTIME_RETRY_MS, 3_000);
  const fixedDate = new Date("2026-12-29T03:30:00.000Z");
  assert.equal(
    formatSseHeartbeatChunk(fixedDate),
    'event: heartbeat\ndata: {"ts":"2026-12-29T03:30:00.000Z"}\n\n',
  );
  const received: Array<{ id: string; kind: string; eventType?: string; messageId?: string; rootMessageId?: string | null }> = [];
  const unsubA = subscribeRealtimeEvents({
    teamId: "team-sse-test",
    userId: "user-a",
    send: (event) => {
      if (event.kind === "chat.event") received.push(event);
    },
  });
  const unsubB = subscribeRealtimeEvents({
    teamId: "team-sse-test",
    userId: "user-b",
    send: (event) => {
      if (event.kind === "chat.event") received.push(event);
    },
  });
  try {
    publishChatMessageMutationRealtime({
      actorUserId: "user-a",
      channelId: "channel-1",
      eventType: "message.deleted",
      messageId: "msg-1",
      recipientUserIds: ["user-a", "user-b", "user-a"],
      rootMessageId: null,
      teamId: "team-sse-test",
    });
    assert.equal(received.length, 2);
    assert.equal(received[0]?.id, received[1]?.id);
    assert.equal(received[0]?.eventType, "message.deleted");
    assert.equal(received[0]?.messageId, "msg-1");
    assert.equal(received[0]?.rootMessageId, null);
    const chunk = formatSseEventChunk(received[0] as never);
    assert.match(chunk, /^id: .+\nevent: chat\.event\ndata: \{.*"eventType":"message\.deleted".*\}\n\n$/);
  } finally {
    unsubA();
    unsubB();
  }

  const routeSource = await readFile(new URL("../server/routes/realtimeRoutes.ts", import.meta.url), "utf8");
  assert.doesNotMatch(routeSource, /:\s*heartbeat/);
  assert.match(routeSource, /"X-Accel-Buffering":\s*"no"/);
  assert.match(routeSource, /"Cache-Control":\s*"no-cache, no-transform"/);
  assert.match(routeSource, /retry: \$\{REALTIME_RETRY_MS\}\\n\\n\$\{formatSseHeartbeatChunk\(now\(\)\)\}/);
  assert.match(routeSource, /setIntervalFn\(\(\) => \{\s+writeFrame\(formatSseHeartbeatChunk\(now\(\)\), "heartbeat"\);/);
});

function createMockSseSocket(options: { destroyThrows?: boolean; endThrows?: boolean; writeImpl?: (chunk: string) => boolean } = {}) {
  const listeners = new Map<string, Set<() => void>>();
  const onceListeners = new Set<() => void>();
  const writes: string[] = [];
  let noDelaySet = false;
  let ended = false;
  let destroyed = false;
  const on = (event: string, listener: () => void) => {
    const set = listeners.get(event) ?? new Set();
    set.add(listener);
    listeners.set(event, set);
  };
  const off = (event: string, listener: () => void) => {
    listeners.get(event)?.delete(listener);
    onceListeners.delete(listener);
  };
  const emit = (event: string) => {
    const current = Array.from(listeners.get(event) ?? []);
    if (event === "error" && current.length === 0) {
      throw new Error("Unhandled 'error' event");
    }
    for (const listener of current) {
      if (onceListeners.has(listener)) off(event, listener);
      listener();
    }
  };
  const rawRequest = {
    off,
    on,
    socket: {
      setNoDelay: (value?: boolean) => {
        noDelaySet = Boolean(value);
      },
    },
  };
  const rawReply = {
    destroy: () => {
      destroyed = true;
      rawReply.destroyed = true;
      if (options.destroyThrows) throw new Error("socket already destroyed");
    },
    destroyed: false,
    end: () => {
      ended = true;
      rawReply.writableEnded = true;
      if (options.endThrows) throw new Error("socket already closed");
    },
    off,
    on,
    once: (event: "drain", listener: () => void) => {
      onceListeners.add(listener);
      on(event, listener);
    },
    writableEnded: false,
    write: (chunk: string) => {
      writes.push(chunk);
      return options.writeImpl ? options.writeImpl(chunk) : true;
    },
    writeHead: () => undefined,
  };
  return {
    destroyed: () => destroyed,
    drainListenerCount: () => listeners.get("drain")?.size ?? 0,
    emit,
    ended: () => ended,
    errorListenerCount: () => listeners.get("error")?.size ?? 0,
    noDelaySet: () => noDelaySet,
    rawReply,
    rawRequest,
    writes,
  };
}

test("attachRealtimeSseStream prevents re-entrant subscribe leak and distinguishes backpressure from dead streams", () => {
  // 1. Re-entrant synchronous presence write failure during subscribe() must destroy socket without leaking timers or closers.
  {
    let writeCount = 0;
    const mock = createMockSseSocket({
      destroyThrows: true,
      writeImpl: () => {
        writeCount += 1;
        if (writeCount === 2) throw new Error("EPIPE during synchronous presence broadcast");
        return true;
      },
    });
    let unsubCalled = 0;
    let closerRegistered = 0;
    let timersStarted = 0;
    attachRealtimeSseStream({
      rawReply: mock.rawReply,
      rawRequest: mock.rawRequest,
      registerCloser: () => {
        closerRegistered += 1;
        return () => true;
      },
      setIntervalFn: ((() => {
        timersStarted += 1;
        return 1 as unknown as ReturnType<typeof setInterval>;
      }) as unknown) as typeof setInterval,
      subscribe: ({ send }) => {
        const result = send({
          createdAt: "2026-12-29T03:30:00.000Z",
          id: "presence-1",
          invalidation: {
            actorUserId: "user-1",
            createdAt: "2026-12-29T03:30:00.000Z",
            id: "presence-1",
            models: ["users"],
            reason: "user.presence.changed",
          },
          kind: "orf.read-model.invalidated",
        });
        assert.equal(result, false);
        return () => {
          unsubCalled += 1;
        };
      },
      teamId: "team-1",
      userId: "user-1",
    });
    assert.equal(mock.noDelaySet(), true);
    assert.equal(mock.destroyed(), true);
    assert.equal(mock.ended(), false);
    assert.equal(unsubCalled, 1);
    assert.equal(closerRegistered, 0);
    assert.equal(timersStarted, 0);
    assert.equal(mock.drainListenerCount(), 0);
    assert.ok(mock.errorListenerCount() >= 1);
    assert.doesNotThrow(() => mock.emit("error"));
  }

  // 2. Normal backpressure keeps subscriber alive until drain, skips one heartbeat, and destroys socket if stalled or event arrives while backpressured.
  {
    let nextWriteResult = true;
    const mock = createMockSseSocket({ writeImpl: () => nextWriteResult });
    let capturedSend: ((event: unknown) => unknown) | null = null;
    let capturedHeartbeat: (() => void) | null = null;
    let unsubCalled = 0;
    let unregCalled = 0;
    let clearedTimers = 0;

    attachRealtimeSseStream({
      clearIntervalFn: (() => {
        clearedTimers += 1;
      }) as typeof clearInterval,
      rawReply: mock.rawReply,
      rawRequest: mock.rawRequest,
      registerCloser: () => () => {
        unregCalled += 1;
        return true;
      },
      setIntervalFn: (((fn: () => void) => {
        capturedHeartbeat = fn;
        return 42 as unknown as ReturnType<typeof setInterval>;
      }) as unknown) as typeof setInterval,
      subscribe: ({ send }) => {
        capturedSend = send;
        return () => {
          unsubCalled += 1;
        };
      },
      teamId: "team-1",
      userId: "user-1",
    });

    const sampleEvent = {
      channelId: "ch-1",
      createdAt: "2026-12-29T03:30:01.000Z",
      eventType: "message.created",
      id: "ev-1",
      kind: "chat.event",
      messageId: "m-1",
    };

    // Event 1 triggers buffered backpressure (write returns false), MUST return true to realtimeEventBus!
    nextWriteResult = false;
    assert.equal(capturedSend!(sampleEvent), true);
    assert.equal(mock.drainListenerCount(), 1);
    const writesAfterBackpressure = mock.writes.length;

    // 1st heartbeat while backpressured is skipped without closing stream.
    capturedHeartbeat!();
    assert.equal(mock.writes.length, writesAfterBackpressure);
    assert.equal(unsubCalled, 0);

    // Drain clears backpressure and resumes normal delivery.
    mock.emit("drain");
    nextWriteResult = true;
    capturedHeartbeat!();
    assert.equal(mock.writes.length, writesAfterBackpressure + 1);
    assert.equal(unsubCalled, 0);

    // Next backpressure followed by a 2nd business event BEFORE drain actively destroys socket so client resyncs without leaking FD.
    nextWriteResult = false;
    assert.equal(capturedSend!(sampleEvent), true);
    assert.equal(capturedSend!({ ...sampleEvent, id: "ev-2" }), false);
    assert.equal(unsubCalled, 1);
    assert.equal(unregCalled, 1);
    assert.equal(clearedTimers, 1);
    assert.equal(mock.drainListenerCount(), 0);
    assert.equal(mock.destroyed(), true);
    assert.equal(mock.ended(), false);
    assert.doesNotThrow(() => mock.emit("error"));
  }

  // 3. Backpressure persisting across two heartbeat ticks destroys the stalled socket cleanly.
  {
    let nextWriteResult = true;
    const mock = createMockSseSocket({ writeImpl: () => nextWriteResult });
    let capturedSend: ((event: unknown) => unknown) | null = null;
    let capturedHeartbeat: (() => void) | null = null;
    let unsubCalled = 0;

    attachRealtimeSseStream({
      clearIntervalFn: (() => undefined) as typeof clearInterval,
      rawReply: mock.rawReply,
      rawRequest: mock.rawRequest,
      registerCloser: () => () => true,
      setIntervalFn: (((fn: () => void) => {
        capturedHeartbeat = fn;
        return 43 as unknown as ReturnType<typeof setInterval>;
      }) as unknown) as typeof setInterval,
      subscribe: ({ send }) => {
        capturedSend = send;
        return () => {
          unsubCalled += 1;
        };
      },
      teamId: "team-1",
      userId: "user-1",
    });

    nextWriteResult = false;
    assert.equal(capturedSend!({
      channelId: "ch-1",
      createdAt: "2026-12-29T03:30:01.000Z",
      eventType: "message.created",
      id: "ev-3",
      kind: "chat.event",
      messageId: "m-3",
    }), true);
    capturedHeartbeat!();
    assert.equal(unsubCalled, 0);
    capturedHeartbeat!();
    assert.equal(unsubCalled, 1);
    assert.equal(mock.destroyed(), true);
    assert.equal(mock.ended(), false);
    assert.equal(mock.drainListenerCount(), 0);
    assert.doesNotThrow(() => mock.emit("error"));
  }

  // 4. Graceful non-stalled teardown calls end() and keeps a safe error listener during async teardown.
  {
    const mock = createMockSseSocket();
    let unsubCalled = 0;
    const close = attachRealtimeSseStream({
      clearIntervalFn: (() => undefined) as typeof clearInterval,
      rawReply: mock.rawReply,
      rawRequest: mock.rawRequest,
      registerCloser: () => () => true,
      setIntervalFn: ((() => 44 as unknown as ReturnType<typeof setInterval>) as unknown) as typeof setInterval,
      subscribe: () => () => {
        unsubCalled += 1;
      },
      teamId: "team-1",
      userId: "user-1",
    });
    close();
    assert.equal(unsubCalled, 1);
    assert.equal(mock.ended(), true);
    assert.equal(mock.destroyed(), false);
    assert.doesNotThrow(() => mock.emit("error"));
  }

  // 5. Socket error triggers destroy() instead of hanging on end() and keeps error listener safe.
  {
    const mock = createMockSseSocket();
    let unsubCalled = 0;
    attachRealtimeSseStream({
      clearIntervalFn: (() => undefined) as typeof clearInterval,
      rawReply: mock.rawReply,
      rawRequest: mock.rawRequest,
      registerCloser: () => () => true,
      setIntervalFn: ((() => 45 as unknown as ReturnType<typeof setInterval>) as unknown) as typeof setInterval,
      subscribe: () => () => {
        unsubCalled += 1;
      },
      teamId: "team-1",
      userId: "user-1",
    });
    mock.emit("error");
    assert.equal(unsubCalled, 1);
    assert.equal(mock.destroyed(), true);
    assert.equal(mock.ended(), false);
    assert.doesNotThrow(() => mock.emit("error"));
  }
});

test("chat message pagination uses lossless (created_at, id) keyset order, microsecond nextBefore, and atomic delete/unread-target consistency", async () => {
  assert.deepEqual(buildChatMessageBeforePagination({}, 7), { clause: "", params: [] });
  assert.deepEqual(
    buildChatMessageBeforePagination({ before: "2026-12-29T10:07:00.000Z" }, 7),
    { clause: "AND m.created_at < $7::timestamptz", params: ["2026-12-29T10:07:00.000Z"] },
  );
  // Resolved PG anchor overrides truncated ms `before` with exact microsecond orderKey.
  assert.deepEqual(
    buildChatMessageBeforePagination({
      anchor: { createdAt: "2026-12-29T10:07:00.000789Z", id: "msg-a" },
      before: "2026-12-29T10:07:00.000Z",
      beforeId: "msg-a",
    }, 7),
    {
      anchorFound: true,
      clause: "AND (m.created_at, m.id) < ($7::timestamptz, $8)",
      params: ["2026-12-29T10:07:00.000789Z", "msg-a"],
    },
  );
  // Missing/invisible anchor with `before` falls back to `(before, beforeId)` rather than returning fake empty history.
  assert.deepEqual(
    buildChatMessageBeforePagination({
      anchor: null,
      before: "2026-12-29T10:07:00.000789Z",
      beforeId: "msg-missing",
    }, 7),
    {
      anchorFound: false,
      clause: "AND (m.created_at, m.id) < ($7::timestamptz, $8)",
      params: ["2026-12-29T10:07:00.000789Z", "msg-missing"],
    },
  );
  // Missing anchor without `before` returns a distinct cursor-miss indicator.
  assert.deepEqual(
    buildChatMessageBeforePagination({ anchor: null, beforeId: "msg-missing" }, 7),
    { anchorFound: false, clause: "", missingAnchorOnly: true, params: [] },
  );

  // Microsecond `nextBefore` cursor preserves exact PG sub-ms orderKey.
  assert.deepEqual(
    buildChatMessagePageCursor(true, {
      created_at: new Date("2026-12-29T10:07:00.000Z"),
      id: "msg-a",
      order_key: "2026-12-29T10:07:00.000789Z",
    }),
    { createdAt: "2026-12-29T10:07:00.000789Z", messageId: "msg-a" },
  );
  assert.equal(
    buildChatMessagePageCursor(false, {
      created_at: new Date("2026-12-29T10:07:00.000Z"),
      id: "msg-a",
      order_key: "2026-12-29T10:07:00.000789Z",
    }),
    null,
  );

  // Lossless member lastReadOrderKey and thread read-through microsecond preservation.
  const member = toChannelMember({
    channel_id: "ch-1",
    favorite: false,
    joined_at: "2026-12-29T09:00:00.000Z",
    last_read_at: new Date("2026-12-29T10:07:00.000Z"),
    last_read_message_id: "msg-a",
    last_read_order_key: "2026-12-29T10:07:00.000789Z",
    last_viewed_at: "2026-12-29T10:08:00.000Z",
    manually_unread: false,
    muted: false,
    role: "member",
    user_id: "user-1",
  });
  assert.equal(member.lastReadOrderKey, "2026-12-29T10:07:00.000789Z");
  assert.equal(
    chatThreadReadThroughAt([
      { createdAt: "2026-12-29T10:07:00.000Z", orderKey: "2026-12-29T10:07:00.000100Z" },
      { createdAt: "2026-12-29T10:07:00.000Z", orderKey: "2026-12-29T10:07:00.000789Z" },
    ]),
    "2026-12-29T10:07:00.000789Z",
  );

  // Shared tuple watermark SQL predicates cover both `(created_at, id)` and null-id legacy compatibility.
  const afterSql = afterReadWatermarkSql({
    lastReadAtSql: "cm.last_read_at",
    lastReadMessageIdSql: "cm.last_read_message_id",
    messageSql: "m",
  });
  assert.match(afterSql, /\(m\.created_at, m\.id\) > \(cm\.last_read_at, cm\.last_read_message_id\)/);
  assert.match(afterSql, /cm\.last_read_message_id IS NULL\s+AND m\.created_at > cm\.last_read_at/);
  const atOrBeforeSql = atOrBeforeReadWatermarkSql({
    messageSql: "m",
    readThroughAtSql: "$3::timestamptz",
    readThroughMessageIdSql: "$7::text",
  });
  assert.match(atOrBeforeSql, /\(m\.created_at, m\.id\) <= \(\$3::timestamptz, \$7::text\)/);
  assert.match(atOrBeforeSql, /\$7::text IS NULL\s+AND m\.created_at <= \$3::timestamptz/);

  const [
    messagesSource,
    readStateSource,
    sharedSource,
    chatRoutesSource,
    readCoordinatorSource,
    projectionSource,
  ] = await Promise.all([
    readFile(new URL("../server/modules/chat/messages.ts", import.meta.url), "utf8"),
    readFile(new URL("../server/modules/chat/readState.ts", import.meta.url), "utf8"),
    readFile(new URL("../server/modules/chat/shared.ts", import.meta.url), "utf8"),
    readFile(new URL("../server/routes/chatRoutes.ts", import.meta.url), "utf8"),
    readFile(new URL("../server/modules/notifications/chatReadCoordinator.ts", import.meta.url), "utf8"),
    readFile(new URL("../server/chat/notificationChatProjectionRepository.ts", import.meta.url), "utf8"),
  ]);
  assert.match(sharedSource, /to_char\(\$\{columnSql\} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS\.US"Z"'\)/);
  assert.match(messagesSource, /ORDER BY m\.created_at DESC, m\.id DESC\s+LIMIT \$3\s+\) ordered_messages\s+ORDER BY created_at ASC, id ASC/);
  assert.match(messagesSource, /resolveVisibleRootMessageAnchor[\s\S]*?AND m\.root_message_id IS NULL\s+AND \$\{visibleChatMessageSql/);
  assert.equal((messagesSource.match(/nextBefore: buildChatMessagePageCursor\(/g) ?? []).length, 2);
  assert.match(messagesSource, /WHERE m\.team_id = \$1\s+AND m\.channel_id = \$2\s+AND \(m\.id = \$3 OR m\.root_message_id = \$3\)\s+AND \$\{visibleChatMessageSql\("m", "\$4", "\$5", "\$6"\)\}\s+ORDER BY m\.created_at ASC, m\.id ASC/);
  assert.match(messagesSource, /SET body = \$3, updated_at = \$4, edited_at = \$4[\s\S]*?AND deleted_at IS NULL\s+RETURNING id/);
  assert.match(messagesSource, /SET deleted_at = \$3, deleted_by = \$4, updated_at = \$3[\s\S]*?AND deleted_at IS NULL\s+RETURNING id/);
  assert.match(readStateSource, /if \(!targetMessageId && manuallyUnread\) \{[\s\S]*?manualUnreadMainTargetCandidateSql\(/);
  assert.match(readStateSource, /SET last_viewed_at = GREATEST\(f\.last_viewed_at, \$3::timestamptz\)/);
  assert.match(readStateSource, /last_viewed_at = GREATEST\(chat_thread_follows\.last_viewed_at, EXCLUDED\.last_viewed_at\)/);
  assert.match(readStateSource, /AND \(m\.created_at, m\.id\) < \(\$3::timestamptz, \$4\)/);
  assert.match(readStateSource, /RETURNING last_viewed_at, \$\{pgUtcOrderKeySql\("last_read_at"\)\} AS last_read_order_key/);
  assert.match(sharedSource, /ORDER BY channel_id, created_at DESC, id DESC/);
  assert.match(chatRoutesSource, /beforeId:\s*z\.string\(\)\.trim\(\)\.min\(1\)\.optional\(\)/);
  assert.match(chatRoutesSource, /lastReadOrderKey:/);
  assert.match(chatRoutesSource, /lastReadMessageId:/);
  assert.match(chatRoutesSource, /if \(outcome\.status === "notFound"\) \{\s+reply\.header\("Cache-Control", "private, no-store"\);/);
  assert.match(readCoordinatorSource, /readThroughMessageId: chatRead\.readThroughMessageId/);
  assert.match(readCoordinatorSource, /lastReadOrderKey: txResult\.changed\.lastReadOrderKey/);
  assert.match(projectionSource, /atOrBeforeReadWatermarkSql/);
});

test("resolveChatSyncRecovery derives structured invalidations without triggering feed/thread reads on read events", async () => {
  const result = await resolveChatSyncRecovery({
    storedCursor: {
      cursor: "10",
      permissionFingerprint: fingerprintA,
      protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
      teamId: "team-1",
    },
    fetchPage: async (request) => (
      request.cursor === "10"
        ? response({
            events: [
              {
                actorUserId: "u-1",
                channelId: "ch-read-only",
                eventType: "channel.read.changed",
                metadata: { manuallyUnread: false },
                objectId: "ch-read-only",
                objectType: "channel",
                occurredAt: "2026-12-29T10:00:00.000Z",
                seq: "11",
              },
              {
                actorUserId: "u-1",
                channelId: "ch-read-only",
                eventType: "thread.read.changed",
                metadata: { lastViewedAt: "2026-12-29T10:00:00.000Z" },
                objectId: "root-read",
                objectType: "thread",
                occurredAt: "2026-12-29T10:00:01.000Z",
                seq: "12",
              },
              {
                actorUserId: "u-2",
                channelId: "ch-reply",
                eventType: "message.created",
                metadata: { rootMessageId: "root-1" },
                objectId: "reply-1",
                objectType: "message",
                occurredAt: "2026-12-29T10:00:02.000Z",
                seq: "13",
              },
            ],
            hasMore: true,
            nextCursor: "13",
          })
        : response({
            events: [
              {
                actorUserId: "u-2",
                channelId: "ch-react",
                eventType: "reaction.changed",
                metadata: { emojiName: "thumbsup", reacting: true },
                objectId: "msg-9",
                objectType: "message",
                occurredAt: "2026-12-29T10:00:03.000Z",
                seq: "14",
              },
              {
                actorUserId: "u-2",
                channelId: "ch-archived",
                eventType: "channel.archived",
                metadata: { version: "2026-12-29T10:00:04.000Z" },
                objectId: "ch-archived",
                objectType: "channel",
                occurredAt: "2026-12-29T10:00:04.000Z",
                seq: "15",
              },
            ],
            hasMore: false,
            nextCursor: "15",
          })
    ),
  });

  assert.equal(result.mode, "incremental");
  assert.equal(result.checkpoint.cursor, "15");
  assert.equal(result.changes.bootstrap, true);
  assert.ok(result.changes.channels);
  // Read events MUST NEVER trigger feed or thread fetches.
  assert.equal(result.changes.channels.has("ch-read-only"), false);
  // Targeted reply preserves exact rootMessageId.
  const replyInv = result.changes.channels.get("ch-reply");
  assert.equal(replyInv?.feed, true);
  assert.equal(replyInv?.thread, true);
  assert.deepEqual(Array.from(replyInv?.threadRootMessageIds ?? []), ["root-1"]);
  // Reaction without rootMessageId marks channel-wide thread invalidation (null root set).
  const reactInv = result.changes.channels.get("ch-react");
  assert.equal(reactInv?.feed, true);
  assert.equal(reactInv?.thread, true);
  assert.equal(reactInv?.threadRootMessageIds, null);
  // Archived channel is flagged for eviction.
  assert.equal(result.changes.channels.get("ch-archived")?.evict, true);

  // Non-advancing incremental page fails closed to prevent infinite sync loops.
  await assert.rejects(
    resolveChatSyncRecovery({
      storedCursor: {
        cursor: "20",
        permissionFingerprint: fingerprintA,
        protocolVersion: CHAT_SYNC_PROTOCOL_VERSION,
        teamId: "team-1",
      },
      fetchPage: async () => response({ hasMore: true, mode: "incremental", nextCursor: "20" }),
    }),
    /游标未前进/,
  );
});

test("per-tab chat sync cursor keeps tab isolation, monotonic incremental writeback, and authoritative full reset", () => {
  const backing = new Map<string, string>();
  const fakeStorage = {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => { backing.set(key, value); },
    removeItem: (key: string) => { backing.delete(key); },
    clear: () => { backing.clear(); },
    key: (index: number) => Array.from(backing.keys())[index] ?? null,
    get length() { return backing.size; },
  };
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: fakeStorage });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { localStorage: fakeStorage } });
  try {
    clearTabChatSyncCursors();
    writeChatSyncCursor("user-tab", {
      cursor: "50",
      mode: "incremental",
      permissionFingerprint: fingerprintA,
      teamId: "team-1",
    });
    assert.equal(readChatSyncCursor("user-tab")?.cursor, "50");

    // Simulate another tab advancing localStorage to 80 while this tab still sits at 50 in memory.
    const storageKey = Array.from(backing.keys()).find((key) => key.includes("user-tab"))!;
    const raw = JSON.parse(backing.get(storageKey)!) as StoredChatSyncCursor;
    backing.set(storageKey, JSON.stringify({ ...raw, cursor: "80" }));
    assert.equal(readChatSyncCursor("user-tab")?.cursor, "50");

    // Incremental write at 60 updates this tab's memory without rolling back localStorage from 80.
    writeChatSyncCursor("user-tab", {
      cursor: "60",
      mode: "incremental",
      permissionFingerprint: fingerprintA,
      teamId: "team-1",
    });
    assert.equal(readChatSyncCursor("user-tab")?.cursor, "60");
    assert.equal((JSON.parse(backing.get(storageKey)!) as StoredChatSyncCursor).cursor, "80");

    // Full sync reset authoritatively overwrites localStorage even when nextCursor is "0".
    writeChatSyncCursor("user-tab", {
      cursor: "0",
      mode: "full",
      permissionFingerprint: fingerprintA,
      teamId: "team-1",
    });
    assert.equal(readChatSyncCursor("user-tab")?.cursor, "0");
    assert.equal((JSON.parse(backing.get(storageKey)!) as StoredChatSyncCursor).cursor, "0");
  } finally {
    clearTabChatSyncCursors();
    if (previousStorage) {
      Object.defineProperty(globalThis, "localStorage", previousStorage);
    } else {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      delete (globalThis as { window?: unknown }).window;
    }
  }
});

test("legacy (T, null) read watermarks cannot be narrowed, truncated anchor timestamps recover microseconds, and summary/target share manual-unread rules", async () => {
  const advancesSql = readWatermarkAdvancesSql({
    currentLastReadAtSql: "current_at",
    currentLastReadMessageIdSql: "current_id",
    incomingLastReadAtSql: "incoming_at",
    incomingLastReadMessageIdSql: "incoming_id",
  });
  const coversSql = readWatermarkCoversSql({
    currentLastReadAtSql: "current_at",
    currentLastReadMessageIdSql: "current_id",
    incomingLastReadAtSql: "incoming_at",
    incomingLastReadMessageIdSql: "incoming_id",
  });

  // Evaluate the exact SQL semantics across legacy (T, null) and bounded (T, id) watermarks.
  const evalWatermark = (
    current: { at: string | null; id: string | null },
    incoming: { at: string; id: string | null },
  ) => {
    const advances =
      current.at === null
      || current.at < incoming.at
      || (current.at === incoming.at && current.id !== null && (incoming.id === null || current.id < incoming.id));
    const covers =
      current.at === null
      || current.at < incoming.at
      || (current.at === incoming.at && (incoming.id === null || (current.id !== null && current.id <= incoming.id)));
    return { advances, covers };
  };
  assert.match(advancesSql, /current_id IS NOT NULL\s+AND \(\s+incoming_id IS NULL\s+OR current_id < incoming_id/);
  assert.doesNotMatch(advancesSql, /current_id IS NULL OR current_id </);
  assert.match(coversSql, /incoming_id IS NULL\s+OR \(\s+current_id IS NOT NULL\s+AND current_id <= incoming_id/);

  // Legacy (T, null) covers all messages at T: a late bounded (T, A) receipt MUST NOT narrow it.
  assert.deepEqual(
    evalWatermark({ at: "2026-12-29T10:07:00.000000Z", id: null }, { at: "2026-12-29T10:07:00.000000Z", id: "msg-a" }),
    { advances: false, covers: false },
  );
  // Same-T timestamp-only covers legacy (T, null) cleanly; strictly later T advances it.
  assert.deepEqual(
    evalWatermark({ at: "2026-12-29T10:07:00.000000Z", id: null }, { at: "2026-12-29T10:07:00.000000Z", id: null }),
    { advances: false, covers: true },
  );
  assert.deepEqual(
    evalWatermark({ at: "2026-12-29T10:07:00.000000Z", id: null }, { at: "2026-12-29T10:07:00.000001Z", id: "msg-a" }),
    { advances: true, covers: true },
  );
  // Bounded (T, A) advances to (T, B) and widens to (T, null), but never regresses to (T, 0).
  assert.deepEqual(
    evalWatermark({ at: "2026-12-29T10:07:00.000000Z", id: "msg-a" }, { at: "2026-12-29T10:07:00.000000Z", id: "msg-b" }),
    { advances: true, covers: true },
  );
  assert.deepEqual(
    evalWatermark({ at: "2026-12-29T10:07:00.000000Z", id: "msg-a" }, { at: "2026-12-29T10:07:00.000000Z", id: null }),
    { advances: true, covers: true },
  );
  assert.deepEqual(
    evalWatermark({ at: "2026-12-29T10:07:00.000000Z", id: "msg-b" }, { at: "2026-12-29T10:07:00.000000Z", id: "msg-a" }),
    { advances: false, covers: false },
  );

  // Truncated legacy anchor precision recovery preserves wall-clock full-read watermarks.
  const effectiveJoinSql = effectiveLastReadAtSql("m", "read_anchor");
  const effectiveSubquerySql = effectiveAnchorLastReadAtSql({
    channelIdSql: "$2",
    lastReadAtSql: "$3::timestamptz",
    lastReadMessageIdSql: "$4::text",
  });
  assert.match(effectiveJoinSql, /date_trunc\('milliseconds', read_anchor\.created_at\) = m\.last_read_at\s+AND read_anchor\.created_at > m\.last_read_at/);
  assert.match(effectiveSubquerySql, /date_trunc\('milliseconds', read_anchor\.created_at\) = \$3::timestamptz\s+AND read_anchor\.created_at > \$3::timestamptz/);

  const manualCandidateSql = manualUnreadMainTargetCandidateSql({
    actorNamePatternParam: "$6",
    channelIdSql: "$2",
    lastReadAtSql: "$3::timestamptz",
    lastReadMessageIdSql: "$4::text",
    teamIdParam: "$1",
    userIdParam: "$5",
    viewerEmailsParam: "$7",
  });
  assert.match(manualCandidateSql, /0 AS candidate_rank,\s+row_number\(\) OVER \(ORDER BY m\.created_at ASC, m\.id ASC\)/);
  assert.match(manualCandidateSql, /1 AS candidate_rank,\s+row_number\(\) OVER \(ORDER BY m\.created_at DESC, m\.id DESC\)/);
  assert.match(manualCandidateSql, /NULLIF\(m\.system_metadata->>'notificationEventId', ''\) IS NULL/);

  const [unreadSqlSource, sharedSource, readStateSource] = await Promise.all([
    readFile(new URL("../server/chat/chatUnreadSql.ts", import.meta.url), "utf8"),
    readFile(new URL("../server/modules/chat/shared.ts", import.meta.url), "utf8"),
    readFile(new URL("../server/modules/chat/readState.ts", import.meta.url), "utf8"),
  ]);
  assert.match(unreadSqlSource, /LEFT JOIN chat_messages read_anchor\s+ON read_anchor\.id = cm\.last_read_message_id/);
  assert.match(unreadSqlSource, /lastReadAtSql: effectiveLastReadAtSql\("cm", "read_anchor"\)/);
  assert.equal((sharedSource.match(/LEFT JOIN chat_messages read_anchor/g) ?? []).length, 2);
  assert.equal((readStateSource.match(/manualUnreadMainTargetCandidateSql\(/g) ?? []).length, 2);
  assert.match(readStateSource, /NULLIF\(m\.system_metadata->>'notificationEventId', ''\) IS NULL\s+AND m\.author_user_id <> \$5::uuid\s+AND \$\{afterReadWatermarkSql/);
  assert.match(readStateSource, /readWatermarkAdvancesSql\(/);
  assert.match(readStateSource, /readWatermarkCoversSql\(/);
  assert.match(readStateSource, /effectiveAnchorLastReadAtSql\(/);
});

const testChatActor = (overrides: Partial<ChatActor> = {}): ChatActor => ({
  canCreatePrivateChannel: false,
  canCreatePublicChannel: false,
  canManageAnyChannel: false,
  canManageAnyMembers: false,
  canRead: true,
  canWrite: true,
  id: "11111111-1111-4111-8111-111111111111",
  name: "Alice",
  role: "member",
  scope: { id: "team-1" },
  ...overrides,
});

test("P0-1: listSavedChatMessages scopes chat_message_saves strictly to actor user_id", async (t) => {
  const { pool } = await import("../server/db/client");
  const executedQueries: Array<{ params: unknown[]; sql: string }> = [];
  t.mock.method(pool, "query", async (query: string | { text: string }, params: unknown[] = []) => {
    const sql = typeof query === "string" ? query : query.text;
    executedQueries.push({ params, sql });
    return { rows: [] };
  });

  const actor = testChatActor();
  const outcome = await listSavedChatMessages(actor);
  assert.equal(outcome.status, "ok");

  const savesQuery = executedQueries.find((entry) => entry.sql.includes("FROM chat_message_saves s"));
  assert.ok(savesQuery, "expected listSavedChatMessages to query chat_message_saves");
  assert.match(savesQuery.sql, /AND s\.user_id = \$2::uuid/);
  assert.equal(savesQuery.params[1], actor.id);
});

test("P0-2: chat attachment content route enforces nosniff, sandbox CSP, and inline allowlist for safe raster images only", async (t) => {
  // Unit assertions on disposition & RFC 5987 header formatting.
  for (const safeMime of ["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "IMAGE/PNG; charset=utf-8"]) {
    assert.equal(chatAttachmentContentDisposition(safeMime), "inline", `expected ${safeMime} inline`);
  }
  for (const unsafeMime of ["image/svg+xml", "text/html", "application/xhtml+xml", "application/javascript", "text/xml", "application/pdf", "text/plain"]) {
    assert.equal(chatAttachmentContentDisposition(unsafeMime), "attachment", `expected ${unsafeMime} attachment`);
  }
  assert.equal(
    formatContentDispositionHeader("attachment", 'poc";\r\n测试(1).html'),
    'attachment; filename="poc______(1).html"; filename*=UTF-8\'\'poc%22%3B__%E6%B5%8B%E8%AF%95%281%29.html',
  );

  const { registerChatRoutes } = await import("../server/routes/chatRoutes");
  const { pool } = await import("../server/db/client");
  const { objectStorage } = await import("../server/storage/objectStorage");

  let activeAttachment = {
    channel_archived_at: null as string | null,
    channel_id: "ch-1",
    created_by: "user-1",
    deleted_at: null as string | null,
    file_name: "poc.html",
    file_size: 16,
    id: "att-1",
    message_id: "msg-1",
    mime_type: "text/html",
    object_key: "chat/att-1",
    team_id: "team-1",
  };
  t.mock.method(pool, "query", async (query: string | { text: string }) => {
    const sql = typeof query === "string" ? query : query.text;
    if (sql.includes('from "team_members"')) return { rows: [["team-1"]] };
    if (sql.includes("FROM chat_attachments")) return { rows: [activeAttachment] };
    if (sql.includes("FROM chat_channels")) return { rows: [{ id: "ch-1" }] };
    return { rows: [] };
  });
  t.mock.method(objectStorage, "getObject", async () => ({
    body: Readable.from(["<script>x</script>"]),
    contentLength: activeAttachment.file_size,
    contentType: activeAttachment.mime_type,
  }));

  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRequest", async (request) => {
    Object.assign(request, { orfUser: { id: "user-1", role: "admin", status: "active" } });
  });
  registerChatRoutes(app);

  // Active XSS MIME types (HTML, SVG) MUST be served as attachment + sandbox CSP + nosniff.
  for (const sample of [
    { file_name: 'evil"test.html', mime_type: "text/html" },
    { file_name: "vector.svg", mime_type: "image/svg+xml" },
  ]) {
    activeAttachment = { ...activeAttachment, ...sample };
    const res = await app.inject({ method: "GET", url: "/api/chat/attachments/att-1/content" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["content-security-policy"], CHAT_ATTACHMENT_CONTENT_SECURITY_POLICY);
    assert.match(String(res.headers["content-disposition"] ?? ""), /^attachment;\s+filename="/);
  }

  // Safe raster images (PNG, JPEG, WebP, GIF, AVIF) remain inline for <img> rendering with nosniff + sandbox CSP.
  for (const sample of [
    { file_name: "photo.png", mime_type: "image/png" },
    { file_name: "photo.jpg", mime_type: "image/jpeg" },
    { file_name: "photo.webp", mime_type: "image/webp" },
    { file_name: "anim.gif", mime_type: "image/gif" },
    { file_name: "modern.avif", mime_type: "image/avif" },
  ]) {
    activeAttachment = { ...activeAttachment, ...sample };
    const res = await app.inject({ method: "GET", url: "/api/chat/attachments/att-1/content" });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], sample.mime_type);
    assert.equal(res.headers["x-content-type-options"], "nosniff");
    assert.equal(res.headers["content-security-policy"], CHAT_ATTACHMENT_CONTENT_SECURITY_POLICY);
    assert.match(String(res.headers["content-disposition"] ?? ""), /^inline;\s+filename="/);
  }
});

test("P0-3 & P1-3: read/unread transactions execute hasReadableChannel on tx client without touching pool and enforce visibleChatMessageSql", async (t) => {
  const { pool } = await import("../server/db/client");
  let poolQueries = 0;
  t.mock.method(pool, "query", async () => {
    poolQueries += 1;
    throw new Error("pool.query must NEVER be called inside a transaction");
  });

  const actor = testChatActor();
  const txQueries: Array<{ params: unknown[]; sql: string }> = [];
  const fakeClient = {
    query: async (sql: string, params: unknown[] = []) => {
      txQueries.push({ params, sql });
      if (sql.includes("WITH readable_channel AS")) return { rows: [{ id: "ch-1" }] };
      if (sql.includes("FROM chat_messages m") && sql.includes("ORDER BY m.created_at DESC")) {
        return { rows: [{ created_at: "2026-12-29T10:00:00.000Z", id: "msg-latest", order_key: "2026-12-29T10:00:00.000000Z" }] };
      }
      if (sql.includes("FROM chat_messages m") && sql.includes("AND m.id = $3")) {
        return { rows: [{ created_at: "2026-12-29T10:00:00.000Z", id: "msg-target", order_key: "2026-12-29T10:00:00.000000Z" }] };
      }
      if (sql.includes("UPDATE chat_channel_members")) {
        return {
          rows: [{
            last_read_message_id: "msg-target",
            last_read_order_key: "2026-12-29T10:00:00.000000Z",
            last_viewed_at: "2026-12-29T10:00:01.000Z",
          }],
        };
      }
      return { rows: [] };
    },
  } as unknown as PoolClient;

  // Direct hasReadableChannel with tx client uses tx client only.
  assert.equal(await hasReadableChannel(actor, "ch-1", fakeClient), true);
  assert.equal(poolQueries, 0);

  // advanceChatChannelReadState (specific messageId + latest root) never touches pool and filters via visibleChatMessageSql.
  txQueries.length = 0;
  const readById = await advanceChatChannelReadState(fakeClient, "ch-1", actor, { messageId: "msg-target" });
  assert.equal(readById.status, "ok");
  assert.equal(poolQueries, 0);
  const targetLookupById = txQueries.find((q) => q.sql.includes("AND m.id = $3"));
  assert.ok(targetLookupById);
  assert.match(targetLookupById.sql, /FROM notification_events isolated_event/);

  txQueries.length = 0;
  const readLatest = await advanceChatChannelReadState(fakeClient, "ch-1", actor, {});
  assert.equal(readLatest.status, "ok");
  assert.equal(poolQueries, 0);
  const targetLookupLatest = txQueries.find((q) => q.sql.includes("ORDER BY m.created_at DESC"));
  assert.ok(targetLookupLatest);
  assert.match(targetLookupLatest.sql, /FROM notification_events isolated_event/);

  // setChatChannelUnreadState also checks readability exclusively on tx client.
  txQueries.length = 0;
  const unreadOutcome = await setChatChannelUnreadState(fakeClient, { channelId: "ch-1" }, actor);
  assert.equal(unreadOutcome.status, "ok");
  assert.equal(poolQueries, 0);
  assert.ok(txQueries.some((q) => q.sql.includes("WITH readable_channel AS")));
});

test("archiving serializes with both vote replacement and poll closing on the channel row", async (t) => {
  const { pool } = await import("../server/db/client");
  const input = { actorUserId: "owner", channelId: "channel", messageId: "poll", optionIds: ["opt"], teamId: "team" };
  function latch() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  for (const mutate of [replaceChatPollVote, closeChatPoll]) {
    for (const archiveFirst of [false, true]) {
      await t.test(`${mutate.name} / ${archiveFirst ? "archive" : "poll"} first`, async (sub) => {
        const pollRequested = latch();
        const releaseFirst = latch();
        const events: string[] = [];
        // Only the two conflicting lock modes are involved. The transaction end releases the row.
        let rowFree = Promise.resolve();
        const lockChannel = async () => {
          const prior = rowFree;
          const lock = latch();
          rowFree = lock.promise;
          await prior;
          return lock.resolve;
        };
        const archive = async () => {
          const unlock = await lockChannel();
          if (archiveFirst) await releaseFirst.promise;
          events.push("archive");
          unlock();
        };
        let unlockPoll: (() => void) | undefined;
        const client = {
          async query(statement: string) {
            const sql = statement.trim();
            if (sql === "BEGIN") events.push(sql);
            if (sql.includes("FROM chat_polls poll")) {
              assert.match(sql, /INNER JOIN chat_channels c[\s\S]*c\.archived_at IS NULL[\s\S]*FOR UPDATE OF poll\s+FOR SHARE OF c$/);
              pollRequested.resolve();
              unlockPoll = await lockChannel();
              if (!archiveFirst) await releaseFirst.promise;
              if (events.includes("archive")) return { rows: [] };
              return { rows: [{ author_user_id: "owner", selection_mode: "single", visibility: "named" }] };
            }
            if (sql.includes("FROM chat_poll_options")) return { rows: [{ id: "opt" }] };
            if (sql.startsWith("INSERT INTO chat_poll_votes")) events.push("vote");
            if (sql.startsWith("UPDATE chat_polls SET closed_at")) events.push("close");
            if (sql === "COMMIT" || sql === "ROLLBACK") {
              events.push(sql);
              unlockPoll?.();
            }
            return { rows: [] };
          },
          release() {},
        } as unknown as PoolClient;
        sub.mock.method(pool, "connect", async () => client);
        const firstArchive = archiveFirst ? archive() : null;
        const mutation = mutate(input);
        await Promise.race([pollRequested.promise, mutation.then(() => assert.fail("missing poll lock"))]);
        const archiving = firstArchive ?? archive();
        assert.deepEqual(events, ["BEGIN"]);
        releaseFirst.resolve();
        const [result] = await Promise.all([mutation, archiving]);
        assert.equal(result.status, archiveFirst ? "notFound" : "ok");
        assert.deepEqual(events, archiveFirst
          ? ["BEGIN", "archive", "ROLLBACK"]
          : ["BEGIN", mutate === closeChatPoll ? "close" : "vote", "COMMIT", "archive"]);
      });
    }
  }
});

test("P1-3, P1-5, P1-6, P2-2 & P2-9: thread visibility/channel filter, archived poll rollback, IPv6 NAT64 SSRF block, scoped notification read invalidation, and reaction % decoding", async (t) => {
  // P1-6: IPv6 transition/NAT64/site-local SSRF blocklist blocks private/transition ranges and allows public IPs.
  for (const [address, family] of [
    ["64:ff9b::169.254.169.254", 6],
    ["64:ff9b::10.0.0.1", 6],
    ["64:ff9b:1::1", 6],
    ["::", 6],
    ["::1", 6],
    ["::7f00:1", 6],
    ["::127.0.0.1", 6],
    ["::ffff:127.0.0.1", 6],
    ["0:0:0:0:0:ffff:7f00:1", 6],
    ["::ffff:0:127.0.0.1", 6],
    ["fec0::1", 6],
    ["2002:7f00:0001::1", 6],
    ["2001:0:4136:e378:8000:63bf:3fff:fdd2", 6],
    ["169.254.169.254", 4],
    ["127.0.0.1", 4],
  ] as const) {
    assert.equal(isBlockedWebLinkAddress(address, family), true, `expected ${address} to be blocked`);
  }
  for (const [address, family] of [
    ["2606:4700:4700::1111", 6],
    ["2001:4860:4860::8888", 6],
    ["93.184.216.34", 4],
  ] as const) {
    assert.equal(isBlockedWebLinkAddress(address, family), false, `expected ${address} to be allowed`);
  }

  const { pool } = await import("../server/db/client");

  await t.test("P1-5: archived channel polls rollback inside lockMutablePoll without mutating votes or closed_at", async (sub) => {
    const pollSql: string[] = [];
    const fakeClient = {
      query: async (sql: string) => {
        pollSql.push(sql);
        return { rows: [] };
      },
      release: () => undefined,
    } as unknown as PoolClient;
    sub.mock.method(pool, "connect", async () => fakeClient);

    const voteOutcome = await replaceChatPollVote({
      actorUserId: "11111111-1111-4111-8111-111111111111",
      channelId: "ch-archived",
      messageId: "msg-poll",
      optionIds: ["opt-1"],
      teamId: "team-1",
    });
    assert.deepEqual(voteOutcome, { status: "notFound" });
    const lockQuery = pollSql.find((sql) => sql.includes("FOR UPDATE OF poll"));
    assert.ok(lockQuery);
    assert.match(lockQuery, /INNER JOIN chat_channels c[\s\S]*?c\.archived_at IS NULL/);
    assert.ok(pollSql.includes("ROLLBACK"));
    assert.ok(!pollSql.some((sql) => sql.includes("INSERT INTO chat_poll_votes") || sql.includes("COMMIT")));

    pollSql.length = 0;
    const closeOutcome = await closeChatPoll({
      actorUserId: "11111111-1111-4111-8111-111111111111",
      channelId: "ch-archived",
      messageId: "msg-poll",
      teamId: "team-1",
    });
    assert.deepEqual(closeOutcome, { status: "notFound" });
    assert.ok(pollSql.includes("ROLLBACK"));
    assert.ok(!pollSql.some((sql) => sql.includes("UPDATE chat_polls") || sql.includes("COMMIT")));
  });

  await t.test("P1-3: getChatThread filters replies by both m.channel_id and visibleChatMessageSql", async (sub) => {
    const threadQueries: Array<{ params: unknown[]; sql: string }> = [];
    sub.mock.method(pool, "query", async (query: string | { text: string }, params: unknown[] = []) => {
      const sql = typeof query === "string" ? query : query.text;
      threadQueries.push({ params, sql });
      if (sql.includes("WHERE m.team_id = $1") && sql.includes("AND m.id = $2")) {
        return {
          rows: [{
            author_avatar_object_key: null,
            author_avatar_updated_at: null,
            author_name: "Alice",
            author_user_id: "11111111-1111-4111-8111-111111111111",
            body: "root",
            channel_id: "ch-1",
            created_at: "2026-12-29T10:00:00.000Z",
            deleted_at: null,
            deleted_by: null,
            edited_at: null,
            id: "root-1",
            order_key: "2026-12-29T10:00:00.000000Z",
            parent_message_id: null,
            root_message_id: null,
            source: "user",
            system_metadata: null,
            updated_at: "2026-12-29T10:00:00.000Z",
          }],
        };
      }
      if (sql.includes("WITH visible_channels AS")) {
        return {
          rows: [{
            archived_at: null,
            archived_by: null,
            created_at: "2026-12-29T09:00:00.000Z",
            created_by: null,
            display_name: "General",
            header: "",
            id: "ch-1",
            integration_provider: null,
            name: "general",
            project_id: null,
            project_name: null,
            purpose: "",
            system_kind: null,
            system_recipient_user_id: null,
            team_id: "team-1",
            type: "public",
            updated_at: "2026-12-29T10:00:00.000Z",
          }],
        };
      }
      return { rows: [] };
    });

    await getChatThread("root-1", testChatActor());
    const repliesQuery = threadQueries.find((q) => q.sql.includes("m.id = $3 OR m.root_message_id = $3"));
    assert.ok(repliesQuery, "expected getChatThread to query root and replies");
    assert.match(repliesQuery.sql, /AND m\.channel_id = \$2/);
    assert.match(repliesQuery.sql, /FROM notification_events isolated_event/);
    assert.equal(repliesQuery.params[1], "ch-1");
  });

  await t.test("P2-2: markChatChannelRead scopes notification.changed realtime invalidation to actorUserId only", async (sub) => {
    const userA = "11111111-1111-4111-8111-111111111111";
    const userB = "22222222-2222-4222-8222-222222222222";
    const eventsForA: unknown[] = [];
    const eventsForB: unknown[] = [];
    const unsubA = subscribeRealtimeEvents({
      teamId: "team-read-scope",
      userId: userA,
      send: (event) => {
        if (event.kind === "orf.read-model.invalidated" && event.invalidation.reason === "notification.changed") {
          eventsForA.push(event);
        }
      },
    });
    const unsubB = subscribeRealtimeEvents({
      teamId: "team-read-scope",
      userId: userB,
      send: (event) => {
        if (event.kind === "orf.read-model.invalidated" && event.invalidation.reason === "notification.changed") {
          eventsForB.push(event);
        }
      },
    });
    try {
      const txClient = {
        query: async (sql: string) => {
          if (sql.includes("WITH readable_channel AS")) return { rows: [{ id: "ch-sys" }] };
          if (sql.includes("UPDATE chat_channel_members")) {
            return {
              rows: [{
                last_read_message_id: null,
                last_read_order_key: "2026-12-29T10:00:00.000000Z",
                last_viewed_at: "2026-12-29T10:00:00.000Z",
              }],
            };
          }
          if (sql.includes("AS event_id")) return { rows: [{ event_id: "evt-1" }] };
          if (sql.includes("UPDATE notification_receipts")) return { rows: [{ count: 1 }] };
          return { rows: [] };
        },
        release: () => undefined,
      } as unknown as PoolClient;
      sub.mock.method(pool, "connect", async () => txClient);
      sub.mock.method(pool, "query", async (query: string | { text: string }) => {
        const sql = typeof query === "string" ? query : query.text;
        if (sql.includes("WITH visible_channels AS")) {
          return {
            rows: [{
              archived_at: null,
              archived_by: null,
              created_at: "2026-12-29T09:00:00.000Z",
              created_by: null,
              display_name: "系统通知",
              header: "",
              id: "ch-sys",
              integration_provider: null,
              name: "system",
              project_id: null,
              project_name: null,
              purpose: "",
              system_kind: "personalNotification",
              system_recipient_user_id: userA,
              team_id: "team-read-scope",
              type: "direct",
              updated_at: "2026-12-29T10:00:00.000Z",
            }],
          };
        }
        return { rows: [] };
      });

      const outcome = await markChatChannelRead("ch-sys", testChatActor({
        id: userA,
        scope: { id: "team-read-scope" },
      }));
      assert.equal(outcome.status, "ok");
      assert.equal(eventsForA.length, 1);
      assert.equal(eventsForB.length, 0);
    } finally {
      unsubA();
      unsubB();
    }
  });

  await t.test("P2-9: DELETE .../reactions/:emojiName does not double-decode Fastify route params", async (sub) => {
    const { registerChatRoutes } = await import("../server/routes/chatRoutes");
    const deletedParams: unknown[][] = [];
    sub.mock.method(pool, "query", async (query: string | { text: string }, params: unknown[] = []) => {
      const sql = typeof query === "string" ? query : query.text;
      if (sql.includes('from "team_members"')) return { rows: [["team-1"]] };
      if (sql.includes("WITH readable_channel AS")) return { rows: [{ id: "ch-1" }] };
      if (sql.includes("DELETE FROM chat_message_reactions")) {
        deletedParams.push(params);
        return { rows: [] };
      }
      if (sql.includes("FROM chat_messages m") && sql.includes("AND m.id = $2")) {
        return {
          rows: [{
            author_avatar_object_key: null,
            author_avatar_updated_at: null,
            author_name: "Alice",
            author_user_id: "11111111-1111-4111-8111-111111111111",
            body: "hi",
            channel_id: "ch-1",
            created_at: "2026-12-29T10:00:00.000Z",
            deleted_at: null,
            deleted_by: null,
            edited_at: null,
            id: "msg-1",
            order_key: "2026-12-29T10:00:00.000000Z",
            parent_message_id: null,
            root_message_id: null,
            source: "user",
            system_metadata: null,
            updated_at: "2026-12-29T10:00:00.000Z",
          }],
        };
      }
      return { rows: [] };
    });

    const app = Fastify();
    sub.after(() => app.close());
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { orfUser: { id: "11111111-1111-4111-8111-111111111111", role: "admin", status: "active" } });
    });
    registerChatRoutes(app);

    const res = await app.inject({
      method: "DELETE",
      url: "/api/chat/channels/ch-1/messages/msg-1/reactions/100%25",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(deletedParams.length, 1);
    assert.equal(deletedParams[0]?.[2], "100%");
  });
});
