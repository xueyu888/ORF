import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import Fastify, { type FastifyReply } from "fastify";
import {
  byteRangeContentLength,
  byteRangeContentRangeHeader,
  byteRangeRequestHeader,
  byteRangeUnsatisfiedContentRangeHeader,
  parseByteRangeHeader,
  resolveByteRangeSelection,
} from "../server/http/byteRange";
import {
  sendByteRangeNotSatisfiable,
  sendRangedContent,
} from "../server/http/rangedContentResponse";

test("byte range parser accepts a single bounded range", () => {
  assert.deepEqual(parseByteRangeHeader("bytes=10-19"), {
    status: "ok",
    request: { kind: "bounded", start: 10, end: 19 },
  });
});

test("byte range parser accepts open ended and suffix ranges", () => {
  assert.deepEqual(parseByteRangeHeader("bytes=10-"), {
    status: "ok",
    request: { kind: "bounded", start: 10, end: null },
  });
  assert.deepEqual(parseByteRangeHeader("bytes=-25"), {
    status: "ok",
    request: { kind: "suffix", suffixLength: 25 },
  });
});

test("byte range parser rejects invalid and multipart ranges", () => {
  assert.deepEqual(parseByteRangeHeader(undefined), { status: "none" });
  assert.deepEqual(parseByteRangeHeader("bytes=20-10"), { status: "invalid" });
  assert.deepEqual(parseByteRangeHeader("items=0-1"), { status: "invalid" });
  assert.deepEqual(parseByteRangeHeader("bytes=0-1,4-5"), { status: "invalid" });
  assert.deepEqual(parseByteRangeHeader(["bytes=0-1", "bytes=2-3"]), { status: "invalid" });
});

test("byte range resolver clamps satisfiable ranges to content length", () => {
  const resolved = resolveByteRangeSelection(parseByteRangeHeader("bytes=95-200"), 100);
  assert.deepEqual(resolved, {
    status: "satisfiable",
    range: { start: 95, end: 99, totalLength: 100 },
  });
  if (resolved.status !== "satisfiable") throw new Error("expected satisfiable range");
  assert.equal(byteRangeContentLength(resolved.range), 5);
  assert.equal(byteRangeContentRangeHeader(resolved.range), "bytes 95-99/100");
  assert.equal(byteRangeRequestHeader(resolved.range), "bytes=95-99");
});

test("byte range resolver supports suffix ranges larger than the object", () => {
  assert.deepEqual(resolveByteRangeSelection(parseByteRangeHeader("bytes=-150"), 100), {
    status: "satisfiable",
    range: { start: 0, end: 99, totalLength: 100 },
  });
});

test("byte range resolver marks invalid and out of bounds ranges unsatisfiable", () => {
  assert.deepEqual(resolveByteRangeSelection(parseByteRangeHeader("bytes=100-200"), 100), {
    status: "unsatisfiable",
    totalLength: 100,
  });
  assert.deepEqual(resolveByteRangeSelection(parseByteRangeHeader("bytes=abc"), 100), {
    status: "unsatisfiable",
    totalLength: 100,
  });
  assert.equal(byteRangeUnsatisfiedContentRangeHeader(100), "bytes */100");
});

test("ranged content response emits partial content headers", () => {
  const reply = new MockReply();
  const body = Readable.from(["0123456789"]);
  sendRangedContent(reply as unknown as FastifyReply, {
    body,
    cacheControl: "private, max-age=60",
    contentType: "video/mp4",
    range: { start: 10, end: 19, totalLength: 100 },
    totalContentLength: 100,
  });

  assert.equal(reply.statusCode, 206);
  assert.equal(reply.headers.get("Accept-Ranges"), "bytes");
  assert.equal(reply.headers.get("Cache-Control"), "private, max-age=60");
  assert.equal(reply.headers.get("Content-Length"), 10);
  assert.equal(reply.headers.get("Content-Range"), "bytes 10-19/100");
  assert.equal(reply.headers.get("Content-Type"), "video/mp4");
  assert.equal(reply.body, body);
});

test("ranged content response emits unsatisfiable range headers", () => {
  const reply = new MockReply();
  sendByteRangeNotSatisfiable(reply as unknown as FastifyReply, 100);

  assert.equal(reply.statusCode, 416);
  assert.equal(reply.headers.get("Accept-Ranges"), "bytes");
  assert.equal(reply.headers.get("Content-Range"), "bytes */100");
});

test("聊天附件先鉴权再处理 Range，草稿只允许仍可读频道的上传者访问，绑定后沿用消息缓存", async (t) => {
  const { registerChatRoutes } = await import("../server/routes/chatRoutes");
  const { pool } = await import("../server/db/client");
  const { objectStorage } = await import("../server/storage/objectStorage");
  const attachment = {
    channel_id: "room", created_by: "owner", message_id: null as string | null,
    file_name: "note.txt", file_size: 6, mime_type: "text/plain", object_key: "note",
  };
  const members = new Set(["owner", "other"]);
  t.mock.method(pool, "query", async (query: string | { text: string }, params: string[]) => {
    const sql = typeof query === "string" ? query : query.text;
    if (sql.includes('from "team_members"')) return { rows: [["team"]] };
    if (sql.includes("FROM chat_attachments")) {
      assert.match(sql, /a\.message_id IS NOT NULL OR a\.expires_at > CURRENT_TIMESTAMP/);
      return { rows: [attachment] };
    }
    assert.match(sql, /FROM chat_channels/);
    return { rows: members.has(params[1]) ? [{ id: "room" }] : [] };
  });
  const read = t.mock.method(objectStorage, "getObject", async (_key, { byteRange }) => ({
    body: Readable.from(["abcdef".slice(byteRange.start, byteRange.end + 1)]),
  }));
  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRequest", async (request) => {
    Object.assign(request, { orfUser: { id: request.headers["x-user"], role: "admin", status: "active" } });
  });
  registerChatRoutes(app);
  const get = (user: string, range = "bytes=1-3") => app.inject({
    method: "GET", url: "/api/chat/attachments/a1/content", headers: { "x-user": user, range },
  });

  const draft = await get("owner");
  assert.equal(draft.statusCode, 206);
  assert.equal(draft.headers["cache-control"], "private, no-store");
  assert.equal(draft.headers["content-range"], "bytes 1-3/6");
  assert.equal(draft.body, "bcd");
  assert.equal((await get("other")).statusCode, 403);
  assert.equal((await get("other", "bytes=10-")).statusCode, 403);
  assert.equal((await get("owner", "bytes=10-")).statusCode, 416);
  members.delete("owner");
  assert.equal((await get("owner")).statusCode, 403);
  assert.equal(read.mock.callCount(), 1);

  attachment.message_id = "sent";
  for (const user of ["other", "owner"]) {
    const sent = await get(user);
    assert.equal(sent.statusCode, 206);
    assert.equal(sent.headers["cache-control"], "private, max-age=60");
  }
  assert.equal((await get("outsider")).statusCode, 403);
});

class MockReply {
  readonly headers = new Map<string, unknown>();
  statusCode = 200;
  body: unknown;

  code(statusCode: number) {
    this.statusCode = statusCode;
    return this;
  }

  header(name: string, value: unknown) {
    this.headers.set(name, value);
    return this;
  }

  send(body?: unknown) {
    this.body = body;
    return this;
  }
}
