import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import {
  ApiError,
  apiJson,
  getChatBootstrap,
  getChatUsers,
  getConfirmedUserPreferences,
  getUserPreferences,
  invalidateUserPreferencesCache,
  saveUserPreferences,
  subscribeUserPreferences,
  updateCommentMessage,
  type ChatBootstrapResponse,
  type UserPreferences,
} from "../src/state/apiClient";
import { normalizeFilterPreferenceKey, normalizeUserFilterPreferences } from "../src/domain/settings/filterPreferences";
import {
  defaultDisplayControls,
  defaultUserDisplayPreferences,
  mergeUserDisplayPreferences,
  normalizeUserDisplayPreferences,
  userDisplayPreferencesPatchSchema,
} from "../src/domain/settings/personalPreferences";
import { readCachedDisplayPreferences } from "../src/features/display/displayCache";
import { invalidateActiveAuthSession } from "../src/state/authSessionGuard";
import { clearUserScopedStorage, writeJsonStorage } from "../src/utils/clientStorage";
import { activeDirectoryMembers } from "../src/domain/userDisplayProfile";
import { subscribeRealtimeEvents } from "../server/realtime/realtimeEventBus";
import { readModelInvalidationKey, recordReadModelInvalidation } from "../src/features/realtime/readModelInvalidations";
import { confirmApiAuthenticationExpiredSession } from "../src/state/orfProviderAuth";
import type { AuthSession } from "../src/state/apiClient";
import type { OrfReadModelInvalidation } from "../src/types/realtime";
import type { OrfUser } from "../src/types/orf";
import {
  clearReadModelCache,
  invalidateReadModel,
  loadReadModel,
  readModelSnapshot,
  setReadModelSnapshot,
} from "../src/state/readModelCache";
import {
  cacheConfirmedAppearanceMode,
  readCachedAppearanceMode,
  readCachedUserAppearanceMode,
} from "../src/features/appearance/appearanceMode";
import { readPersonalPreferencesWithRetry } from "../src/utils/personalPreferences";
import {
  chatFeedSessionSnapshots,
  clearChatFeedSessionCache,
} from "../src/features/chat/chatFeedSessionCache";

function userPreferences(userId: string, overrides: Partial<UserPreferences> = {}): UserPreferences {
  return {
    backgrounds: {},
    appearanceMode: "light",
    defaultLandingPath: "/inbox",
    display: defaultUserDisplayPreferences,
    filterPreferences: {},
    notificationDisplay: {
      toastEnabled: true,
    },
    sidebarCollapsed: false,
    sidebarWidth: 260,
    userId,
    ...overrides,
  };
}

function chatBootstrap(overrides: Partial<ChatBootstrapResponse> = {}): ChatBootstrapResponse {
  return {
    teamId: "team-1",
    channels: [],
    permissions: {
      canCreatePrivateChannel: false,
      canCreatePublicChannel: false,
      canManageAnyChannel: false,
      canManageAnyMembers: false,
      canRead: true,
      canWrite: true,
    },
    settings: {
      attachmentMaxBytes: 10,
      infrastructureMaxBytes: 10,
    },
    users: [],
    ...overrides,
  };
}

test("apiJson hides HTML gateway error pages behind a readable service message", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    invalidateUserPreferencesCache();
  });
  globalThis.fetch = (async () =>
    new Response("<html><head><title>502 Bad Gateway</title></head><body>nginx</body></html>", {
      headers: { "content-type": "text/html" },
      status: 502,
    })) as typeof fetch;

  await assert.rejects(
    apiJson("/api/work-logs/options"),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 502);
      assert.equal(error.message, "服务暂时不可用，请稍后重试");
      return true;
    },
  );
});

test("评论编辑按锁定的原文拒绝过期保存，代码示例不触发附件增删", async (t) => {
  const { default: Fastify } = await import("fastify");
  const { registerCommentRoutes } = await import("../server/routes/commentRoutes");
  const { registerCommentTargetAdapter } = await import("../server/modules/comments");
  const { pool } = await import("../server/db/client");
  const original = "    ![旧示例](orf-attachment:legacy)";
  const saved = "    ![新示例](orf-attachment:sample)";
  let storedBody = original;
  const writes: string[] = [];
  t.mock.method(pool, "query", async ({ text }: { text: string }) => {
    if (text.includes('from "team_members"')) return { rows: [["team"]] };
    if (text.includes('from "comment_threads"')) {
      return { rows: [["thread", "team", "feedback", "issue", "问题", "open", "author", "2026-01-01", "2026-01-02"]] };
    }
    if (text.includes('from "comment_messages"')) return { rows: [] };
    assert.fail(text);
  });
  t.mock.method(pool, "connect", async () => ({
    release() {},
    async query({ text }: { text: string }, params: string[]) {
      if (text.includes('from "comment_messages"')) {
        assert.match(text, /for update$/i);
        return { rows: [["author", storedBody]] };
      }
      if (text.startsWith('select "id" from "comment_attachments"')) return { rows: [["legacy"]] };
      if (text.startsWith('update "comment_messages"')) {
        storedBody = params[0];
        writes.push(storedBody);
      } else if (!text.startsWith('update "comment_threads"')) {
        assert.match(text, /^(begin|commit|rollback)$/i);
      }
      return { rows: [] };
    },
  }));
  registerCommentTargetAdapter({
    type: "feedback", protocolVersion: 1, invalidationModel: "feedback",
    resolve: async (targetId) => ({ targetId, targetType: "feedback", title: "问题", storageScopeId: "team" }),
    canRead: async () => "allowed", canComment: async () => "allowed",
    href: () => "/feedback/issue", lockForComment: async () => true,
  });
  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRequest", async (request) => {
    Object.assign(request, { orfUser: { id: "author", role: "admin", status: "active" } });
  });
  registerCommentRoutes(app);
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(init.method, "PATCH");
    const result = await app.inject({
      url, method: init.method, payload: String(init.body), headers: { "content-type": "application/json" },
    });
    assert.ok(result.statusCode < 500, result.body);
    return new Response(result.body, { status: result.statusCode, headers: { "content-type": "application/json" } });
  });

  assert.ok((await updateCommentMessage("thread", "message", saved, original)).ok);
  await assert.rejects(updateCommentMessage("thread", "message", "另一份草稿", original), { status: 409 });
  assert.deepEqual(writes, [saved]);
  assert.ok((await updateCommentMessage("thread", "message", "未传入基准的旧入口")).ok);
});

test("user filter preferences normalize keys and list values", () => {
  assert.equal(normalizeFilterPreferenceKey(" issues.list "), "issues.list");
  assert.equal(normalizeFilterPreferenceKey("bad key"), null);

  assert.deepEqual(
    normalizeUserFilterPreferences({
      "bad key": { values: { status: ["triage"] }, version: 1 },
      "issues.list": { values: { empty: " ", status: ["triage", "triage", " closed "] }, version: 1 },
    }),
    {
      "issues.list": {
        values: {
          status: ["triage", "closed"],
        },
        version: 1,
      },
    },
  );
});

test("getUserPreferences reuses the same user request and cache without crossing users", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  const requestCaches: Array<RequestCache | undefined> = [];
  const responses = [
    userPreferences("user-a", { defaultLandingPath: "/my-issues" }),
    userPreferences("user-b", { defaultLandingPath: "/chat" }),
  ];

  t.after(() => {
    globalThis.fetch = originalFetch;
    invalidateUserPreferencesCache();
  });
  invalidateUserPreferencesCache();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push(String(input));
    requestCaches.push(init?.cache);
    const data = responses.shift();
    if (!data) {
      throw new Error("unexpected preferences request");
    }
    return new Response(JSON.stringify({ code: 0, data, message: "ok" }), {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  }) as typeof fetch;

  const [first, second] = await Promise.all([
    getUserPreferences({ userId: "user-a" }),
    getUserPreferences({ userId: "user-a" }),
  ]);
  assert.equal(first.defaultLandingPath, "/my-issues");
  assert.equal(second.defaultLandingPath, "/my-issues");
  assert.equal(requests.length, 1);

  const cached = await getUserPreferences({ userId: "user-a" });
  assert.equal(cached.defaultLandingPath, "/my-issues");
  assert.equal(requests.length, 1);

  const otherUser = await getUserPreferences({ userId: "user-b" });
  assert.equal(otherUser.defaultLandingPath, "/chat");
  assert.equal(requests.length, 2);
  assert.deepEqual(requestCaches, ["no-store", "no-store"]);
});

function mockLocalStorage(t: TestContext) {
  const originalWindow = globalThis.window;
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        get length() { return values.size; },
        key: (index: number) => [...values.keys()][index] ?? null,
        getItem: (key: string) => values.get(key) ?? null,
        removeItem: (key: string) => values.delete(key),
        setItem: (key: string, value: string) => values.set(key, value),
      },
    },
  });
  t.after(() => {
    Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  });
}

test("confirmed appearance cache stays user-scoped and never invents another user's choice", (t) => {
  mockLocalStorage(t);
  assert.equal(readCachedAppearanceMode(), "light");
  assert.equal(readCachedUserAppearanceMode("user-a"), null);
  cacheConfirmedAppearanceMode("user-a", "dark");
  assert.equal(readCachedAppearanceMode(), "dark");
  assert.equal(readCachedUserAppearanceMode("user-a"), "dark");
  assert.equal(readCachedUserAppearanceMode("user-b"), null);
});

test("display reads recover each field independently and writes reject malformed colors", () => {
  assert.deepEqual(normalizeUserDisplayPreferences(defaultDisplayControls), {
    ...defaultDisplayControls,
    theme: { preset: "linear", accentColor: null, baseTint: null },
    wallpaperEnabled: true,
  });
  assert.deepEqual(normalizeUserDisplayPreferences({
    contentFontSize: 19,
    density: "compact",
    interfaceFontSize: 200,
    theme: { preset: "ocean", accentColor: "#abc", baseTint: "#ABCdef" },
    wallpaperEnabled: false,
  }), {
    ...defaultDisplayControls,
    contentFontSize: 19,
    density: "compact",
    theme: { preset: "ocean", accentColor: null, baseTint: "#ABCdef" },
    wallpaperEnabled: false,
  });
  for (const theme of [{ accentColor: "#abc" }, { baseTint: "ffffff" }, { preset: "invalid" }]) {
    assert.equal(userDisplayPreferencesPatchSchema.safeParse({ theme }).success, false);
  }
});

test("nested display patches preserve other fields and a controls reset keeps theme and wallpaper", () => {
  const original = mergeUserDisplayPreferences(defaultUserDisplayPreferences, {
    contentFontSize: 20,
    theme: { preset: "custom", accentColor: "#aAbBcC", baseTint: "#556677" },
    wallpaperEnabled: false,
  });
  const updated = mergeUserDisplayPreferences(original, { theme: { baseTint: null }, workbenchZoomLevel: 1 });
  assert.deepEqual(updated, { ...original, theme: { ...original.theme, baseTint: null }, workbenchZoomLevel: 1 });
  assert.equal(original.theme.baseTint, "#556677");
  assert.deepEqual(mergeUserDisplayPreferences(updated, defaultDisplayControls), {
    ...defaultDisplayControls,
    theme: updated.theme,
    wallpaperEnabled: false,
  });
});

function mockPreferenceSession(t: TestContext) {
  mockLocalStorage(t);
  invalidateUserPreferencesCache();
  invalidateActiveAuthSession("user-a");
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    invalidateActiveAuthSession();
    invalidateUserPreferencesCache();
  });
}

test("a late preferences GET returns the confirmed PUT and cannot replace the display cache", async (t) => {
  mockPreferenceSession(t);
  const display = mergeUserDisplayPreferences(defaultUserDisplayPreferences, {
    theme: { preset: "forest" },
    wallpaperEnabled: false,
  });
  let finishRead!: (response: Response) => void;
  globalThis.fetch = async (_, init) => init?.method === "PUT"
    ? Response.json({ data: userPreferences("user-a", { display }) })
    : new Promise<Response>((resolve) => { finishRead = resolve; });
  const snapshots: Array<UserPreferences | undefined> = [];
  t.after(subscribeUserPreferences("user-a", () => snapshots.push(getConfirmedUserPreferences("user-a"))));
  const pending = getUserPreferences({ userId: "user-a" });
  const saved = await saveUserPreferences({ display: { theme: { preset: "forest" }, wallpaperEnabled: false } });
  finishRead(Response.json({ data: userPreferences("user-a") }));
  assert.equal(await pending, saved);
  assert.deepEqual(snapshots, [saved]);
  assert.deepEqual(readCachedDisplayPreferences("user-a"), display);
  assert.equal(readCachedDisplayPreferences(null), null);
  assert.equal(readCachedDisplayPreferences("user-b"), null);
  writeJsonStorage("userDisplayPreferences", { ...display, theme: {} }, { suffix: "user-b" });
  assert.equal(readCachedDisplayPreferences("user-b"), null);
  clearUserScopedStorage({ userId: "user-a" });
  assert.equal(readCachedDisplayPreferences("user-a"), null);
});

test("preference PUTs run in order, keep the last confirmation on failure and continue saving", async (t) => {
  mockPreferenceSession(t);
  const sent: unknown[] = [];
  let finishWrite!: (response: Response) => void;
  globalThis.fetch = async (_, init) => {
    sent.push(JSON.parse(String(init?.body)));
    return new Promise<Response>((resolve) => { finishWrite = resolve; });
  };
  const themePatch = { display: { theme: { preset: "violet" } } } as const;
  const zoomPatch = { display: { workbenchZoomLevel: 1 } };
  const first = saveUserPreferences(themePatch);
  const second = saveUserPreferences(zoomPatch);
  const third = saveUserPreferences({ display: { wallpaperEnabled: false } });
  await Promise.resolve();
  assert.deepEqual(sent, [themePatch]);
  finishWrite(Response.json({ data: { ...userPreferences("user-a"), ...themePatch } }));
  const confirmed = await first;
  assert.deepEqual(confirmed.display, mergeUserDisplayPreferences(defaultUserDisplayPreferences, themePatch.display));
  assert.deepEqual(sent, [themePatch, zoomPatch]);
  finishWrite(Response.json({ error: "write failed" }, { status: 500 }));
  await assert.rejects(second, /write failed/);
  assert.equal(getConfirmedUserPreferences("user-a"), confirmed);
  assert.deepEqual(readCachedDisplayPreferences("user-a"), confirmed.display);
  assert.deepEqual(sent[2], { display: { wallpaperEnabled: false } });
  finishWrite(Response.json({ data: { ...confirmed, display: { ...confirmed.display, wallpaperEnabled: false } } }));
  assert.equal((await third).display.wallpaperEnabled, false);
});

test("switching accounts drops in-flight and queued writes without delaying the new session", async (t) => {
  mockPreferenceSession(t);
  let finishPrevious!: (response: Response) => void;
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1
    ? new Promise<Response>((resolve) => { finishPrevious = resolve; })
    : Response.json({ data: userPreferences("user-b") });
  const pending = saveUserPreferences({ display: { wallpaperEnabled: false } });
  const queued = saveUserPreferences({ display: { theme: { preset: "amber" } } });
  await Promise.resolve();
  invalidateActiveAuthSession("user-b");
  const saved = await saveUserPreferences({ display: { wallpaperEnabled: true } });
  finishPrevious(Response.json({ data: userPreferences("user-a") }));
  await Promise.all([pending, queued].map((request) => assert.rejects(request, { status: 409 })));
  assert.equal(calls, 2);
  assert.equal(getConfirmedUserPreferences("user-a"), undefined);
  assert.equal(readCachedDisplayPreferences("user-a"), null);
  assert.equal(getConfirmedUserPreferences("user-b"), saved);
  assert.deepEqual(readCachedDisplayPreferences("user-b"), saved.display);
});

test("a mismatched owner or an earlier login cannot publish personal settings", async (t) => {
  mockPreferenceSession(t);
  globalThis.fetch = async () => Response.json({ data: userPreferences("user-b") });
  await assert.rejects(getUserPreferences(), { name: "UserPreferencesSessionMismatchError" });
  await assert.rejects(saveUserPreferences({ display: { density: "compact" } }), { name: "UserPreferencesSessionMismatchError" });
  let finishRead!: (response: Response) => void;
  globalThis.fetch = async () => new Promise<Response>((resolve) => { finishRead = resolve; });
  const previousLogin = getUserPreferences();
  invalidateActiveAuthSession();
  invalidateActiveAuthSession("user-a");
  finishRead(Response.json({ data: userPreferences("user-a") }));
  await assert.rejects(previousLogin, { status: 409 });
  for (const id of ["user-a", "user-b"]) {
    assert.equal(getConfirmedUserPreferences(id), undefined);
    assert.equal(readCachedDisplayPreferences(id), null);
  }
});

test("personal preference reads retry transient failures and return the confirmed response", async () => {
  const attempts: number[] = [];
  const preferences = userPreferences("user-a", { appearanceMode: "dark" });
  const result = await readPersonalPreferencesWithRetry(async (attempt) => {
    attempts.push(attempt);
    if (attempt < 2) throw new Error("temporary preference read failure");
    return preferences;
  }, undefined, [0, 0]);

  assert.equal(result.appearanceMode, "dark");
  assert.deepEqual(attempts, [0, 1, 2]);
});

test("personal preference reads do not retry authorization or contract failures", async () => {
  const attempts: number[] = [];
  const failure = Object.assign(new Error("preference user mismatch"), { status: 409 });
  await assert.rejects(
    readPersonalPreferencesWithRetry(async (attempt) => {
      attempts.push(attempt);
      throw failure;
    }, undefined, [0, 0]),
    failure,
  );
  assert.deepEqual(attempts, [0]);
});

test("saveUserPreferences replaces the cached preferences fact", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests: Array<{ body: string | null; method: string; url: string }> = [];
  const initial = userPreferences("user-a", { defaultLandingPath: "/my-issues" });
  const saved = userPreferences("user-a", { appearanceMode: "dark", defaultLandingPath: "/issues" });

  t.after(() => {
    globalThis.fetch = originalFetch;
    invalidateUserPreferencesCache();
  });
  invalidateUserPreferencesCache();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      body: typeof init?.body === "string" ? init.body : null,
      method: init?.method ?? "GET",
      url: String(input),
    });
    const data = init?.method === "PUT" ? saved : initial;
    return new Response(JSON.stringify({ code: 0, data, message: "ok" }), {
      headers: { "content-type": "application/json" },
      status: 200,
    });
  }) as typeof fetch;

  assert.equal((await getUserPreferences({ userId: "user-a" })).defaultLandingPath, "/my-issues");
  const updated = await saveUserPreferences({ appearanceMode: "dark", defaultLandingPath: "/issues" });
  assert.equal(updated.defaultLandingPath, "/issues");
  assert.equal(updated.appearanceMode, "dark");
  assert.equal((await getUserPreferences({ userId: "user-a" })).appearanceMode, "dark");
  assert.deepEqual(requests.map((request) => request.method), ["GET", "PUT"]);
  assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), {
    appearanceMode: "dark",
    defaultLandingPath: "/issues",
  });
});

test("chat bootstrap and chat users reuse in-flight requests without caching settled data", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  let bootstrapResolve: ((response: Response) => void) | null = null;

  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (url === "/api/chat/bootstrap" && !bootstrapResolve) {
      return new Promise<Response>((resolve) => {
        bootstrapResolve = resolve;
      });
    }
    if (url === "/api/chat/bootstrap") {
      return new Response(JSON.stringify(chatBootstrap({ settings: { attachmentMaxBytes: 30, infrastructureMaxBytes: 30 } })), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }
    if (url === "/api/chat/users") {
      return new Response(JSON.stringify({ users: [] }), {
        headers: { "content-type": "application/json" },
        status: 200,
      });
    }
    throw new Error(`unexpected request ${url}`);
  }) as typeof fetch;

  const [firstBootstrap, secondBootstrap] = [getChatBootstrap(), getChatBootstrap()];
  assert.equal(requests.filter((url) => url === "/api/chat/bootstrap").length, 1);
  bootstrapResolve?.(new Response(JSON.stringify(chatBootstrap({ settings: { attachmentMaxBytes: 20, infrastructureMaxBytes: 20 } })), {
    headers: { "content-type": "application/json" },
    status: 200,
  }));
  assert.equal((await firstBootstrap).settings.attachmentMaxBytes, 20);
  assert.equal((await secondBootstrap).settings.attachmentMaxBytes, 20);

  assert.equal((await getChatBootstrap()).settings.attachmentMaxBytes, 30);
  assert.equal(requests.filter((url) => url === "/api/chat/bootstrap").length, 2);

  await Promise.all([getChatUsers(), getChatUsers()]);
  assert.equal(requests.filter((url) => url === "/api/chat/users").length, 1);
});

test("read model cache keeps settled projections, deduplicates refreshes and preserves stale data during invalidation", async () => {
  clearReadModelCache();
  let calls = 0;
  const loader = async () => ({ revision: ++calls });

  const [first, second] = await Promise.all([
    loadReadModel("example", loader),
    loadReadModel("example", loader),
  ]);
  assert.equal(first.revision, 1);
  assert.equal(second.revision, 1);
  assert.equal(calls, 1);
  assert.equal((await loadReadModel("example", loader)).revision, 1);

  invalidateReadModel("example");
  assert.equal(readModelSnapshot<{ revision: number }>("example")?.revision, 1);
  assert.equal((await loadReadModel("example", loader)).revision, 2);
  assert.equal(calls, 2);
  clearReadModelCache();
});

test("clearing read model cache prevents an older user request from repopulating the next session", async () => {
  clearReadModelCache();
  let resolveRequest!: (value: { owner: string }) => void;
  const pending = loadReadModel("session-scoped", () => new Promise((resolve) => {
    resolveRequest = resolve;
  }));

  clearReadModelCache();
  resolveRequest({ owner: "previous-user" });

  assert.deepEqual(await pending, { owner: "previous-user" });
  assert.equal(readModelSnapshot("session-scoped"), undefined);
});

test("a mutation snapshot cannot be overwritten by an older in-flight read", async () => {
  clearReadModelCache();
  let resolveRequest!: (value: { revision: number }) => void;
  const pending = loadReadModel("mutation-race", () => new Promise((resolve) => {
    resolveRequest = resolve;
  }));

  setReadModelSnapshot("mutation-race", { revision: 2 });
  resolveRequest({ revision: 1 });

  assert.deepEqual(await pending, { revision: 1 });
  assert.deepEqual(readModelSnapshot("mutation-race"), { revision: 2 });
  clearReadModelCache();
});

test("a forced refresh during an in-flight read queues one fresh request", async () => {
  clearReadModelCache();
  const resolvers: Array<(value: { revision: number }) => void> = [];
  let calls = 0;
  const loader = () => {
    calls += 1;
    return new Promise<{ revision: number }>((resolve) => resolvers.push(resolve));
  };

  const initial = loadReadModel("invalidation-race", loader);
  const forced = loadReadModel("invalidation-race", loader, { force: true });
  const duplicateForced = loadReadModel("invalidation-race", loader, { force: true });
  assert.equal(forced, duplicateForced);
  assert.equal(calls, 1);

  resolvers[0]({ revision: 1 });
  await initial;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  resolvers[1]({ revision: 2 });

  assert.deepEqual(await forced, { revision: 2 });
  assert.deepEqual(readModelSnapshot("invalidation-race"), { revision: 2 });
  clearReadModelCache();
});

test("clearing chat feed cache replaces its maps so late writes cannot cross user sessions", () => {
  clearChatFeedSessionCache();
  const previousSession = chatFeedSessionSnapshots();
  clearChatFeedSessionCache();

  previousSession.set("channel-a", {
    exhaustedBefore: false,
    hasLoadedLatest: true,
    loadingBefore: false,
    messages: [],
    window: null,
  });

  assert.equal(chatFeedSessionSnapshots().size, 0);
});

test("readModelInvalidationKey can separate presence updates from structural user changes", () => {
  const invalidations: OrfReadModelInvalidation[] = [
    {
      createdAt: "2026-07-04T01:00:00.000Z",
      id: "presence",
      models: ["users"],
      reason: "user.presence.changed",
      target: { id: "user-a", type: "user" },
    },
    {
      createdAt: "2026-07-04T01:01:00.000Z",
      id: "profile",
      models: ["users"],
      reason: "user.changed",
      target: { id: "user-a", type: "user" },
    },
  ];

  assert.equal(
    readModelInvalidationKey(invalidations, "users", { includeReasons: ["user.presence.changed"] }),
    "presence:user.presence.changed:user:user-a:2026-07-04T01:00:00.000Z",
  );
  assert.equal(
    readModelInvalidationKey(invalidations, "users", { excludeReasons: ["user.presence.changed"] }),
    "profile:user.changed:user:user-a:2026-07-04T01:01:00.000Z",
  );
});

test("unrelated directory and work log events cannot evict feedback or self refresh keys", () => {
  const issue: OrfReadModelInvalidation = {
    createdAt: "2026-07-04T01:00:00.000Z", id: "feedback", models: ["feedback", "projects"], reason: "feedback.changed",
  };
  const self: OrfReadModelInvalidation = {
    ...issue, id: "profile", models: ["users"], reason: "user.changed", target: { type: "user", id: "self" },
  };
  let events = [self, issue];
  for (let i = 0; i < 100; i++) {
    events = recordReadModelInvalidation(events, {
      ...self, id: "profile-" + i, target: { type: "user", id: "other" },
    }, "self");
    events = recordReadModelInvalidation(events, {
      ...issue, id: "comment-" + i, models: ["workLogs"], reason: "comment.changed",
    }, "self");
  }
  assert.equal(events.length, 4);
  assert.equal(readModelInvalidationKey(events, "feedback"), readModelInvalidationKey([issue], "feedback"));
  assert.equal(readModelInvalidationKey(events, "users", { targetId: "self" }), readModelInvalidationKey([self], "users"));
  const next = recordReadModelInvalidation(events, { ...issue, id: "next", models: ["feedback"] }, "self");
  assert.equal(readModelInvalidationKey(next, "projects"), readModelInvalidationKey([issue], "projects"));
  assert.notEqual(readModelInvalidationKey(next, "feedback"), readModelInvalidationKey(events, "feedback"));
});

function createAuthStateRecorder() {
  const users: Array<OrfUser | null> = [];
  const connectionErrors: Array<string | null> = [];
  return {
    users,
    connectionErrors,
    setAuthConnectionError: (message: string | null) => { connectionErrors.push(message); },
    setCurrentUser: (user: OrfUser | null) => { users.push(user); },
  };
}

const activeUser: OrfUser = {
  email: "active@example.com",
  id: "user-active",
  lastOnlineAt: null,
  name: "Active User",
  role: "member",
  status: "active",
};

test("active directory members expose login linkage without management or presence fields", () => {
  assert.deepEqual(activeDirectoryMembers([
    { ...activeUser, authLinked: true, avatarUrl: "/avatar" },
    { ...activeUser, id: "bot", authLinked: false },
    { ...activeUser, id: "inactive", status: "disabled" },
  ]), [
    { id: activeUser.id, name: activeUser.name, avatarUrl: "/avatar", authLinked: true },
    { id: "bot", name: activeUser.name, avatarUrl: undefined, authLinked: false },
  ]);
});

test("opening and closing a live connection only changes presence", () => {
  const teamId = "directory-test";
  const events: OrfReadModelInvalidation[] = [];
  const stop = subscribeRealtimeEvents({ teamId, userId: "observer", send(event) {
    if (event.kind === "orf.read-model.invalidated" && event.invalidation.target?.id === "author") {
      events.push(event.invalidation);
    }
  } });
  try {
    const disconnect = subscribeRealtimeEvents({ teamId, userId: "author", send: () => true });
    disconnect();
    assert.equal(events.length, 2);
    for (const event of events) {
      assert.equal(event.reason, "user.presence.changed");
      assert.deepEqual(event.models, ["users"]);
    }
  } finally {
    stop();
  }
});

test("authentication expiry confirmation keeps the session when auth dependency is unavailable", async () => {
  const recorder = createAuthStateRecorder();

  const result = await confirmApiAuthenticationExpiredSession({
    loadSession: async () => {
      throw new ApiError(503, "/api/auth/session", "数据服务暂时不可用，请稍后重试。");
    },
    setAuthConnectionError: recorder.setAuthConnectionError,
    setCurrentUser: recorder.setCurrentUser,
  });

  assert.equal(result, "unavailable");
  assert.deepEqual(recorder.users, []);
  assert.equal(recorder.connectionErrors.at(-1), "数据服务暂时不可用，请稍后重试。");
});

test("authentication expiry confirmation clears the user only after session endpoint confirms no session", async () => {
  const recorder = createAuthStateRecorder();

  const result = await confirmApiAuthenticationExpiredSession({
    loadSession: async (): Promise<AuthSession> => ({ authenticated: false, user: null }),
    setAuthConnectionError: recorder.setAuthConnectionError,
    setCurrentUser: recorder.setCurrentUser,
  });

  assert.equal(result, "expired");
  assert.deepEqual(recorder.users, [null]);
});

test("authentication expiry confirmation restores the authenticated user when the session is still valid", async () => {
  const recorder = createAuthStateRecorder();

  const result = await confirmApiAuthenticationExpiredSession({
    loadSession: async (): Promise<AuthSession> => ({ authenticated: true, user: activeUser }),
    setAuthConnectionError: recorder.setAuthConnectionError,
    setCurrentUser: recorder.setCurrentUser,
  });

  assert.equal(result, "authenticated");
  assert.deepEqual(recorder.users, [activeUser]);
  assert.equal(recorder.connectionErrors.at(-1), null);
});
