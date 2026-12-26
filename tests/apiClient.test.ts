import assert from "node:assert/strict";
import test from "node:test";
import {
  ApiError,
  apiJson,
  getChatBootstrap,
  getChatUsers,
  getUserPreferences,
  invalidateUserPreferencesCache,
  saveUserPreferences,
  type ChatBootstrapResponse,
  type UserPreferences,
} from "../src/state/apiClient";
import { activeDirectoryMembers } from "../src/domain/userDisplayProfile";
import { subscribeRealtimeEvents } from "../server/realtime/realtimeEventBus";
import { readModelInvalidationKey, recordReadModelInvalidation } from "../src/features/realtime/readModelInvalidations";
import { confirmApiAuthenticationExpiredSession } from "../src/state/orfProviderAuth";
import { loadEmptyOrfStateSnapshot } from "../src/state/orfStateSnapshot";
import type { AuthSession } from "../src/state/apiClient";
import type { OrfReadModelInvalidation } from "../src/types/realtime";
import type { OrfState, OrfUser } from "../src/types/orf";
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
    defaultLandingPath: "/bounties",
    display: {
      contentFontSize: 14,
      contrast: "default",
      density: "default",
      interfaceFontSize: 14,
      workbenchZoomLevel: 0,
    },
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
    apiJson("/api/work-logs/objectives"),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 502);
      assert.equal(error.message, "服务暂时不可用，请稍后重试");
      return true;
    },
  );
});

test("getUserPreferences reuses the same user request and cache without crossing users", async (t) => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  const requestCaches: Array<RequestCache | undefined> = [];
  const responses = [
    userPreferences("user-a", { defaultLandingPath: "/tasks" }),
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
  assert.equal(first.defaultLandingPath, "/tasks");
  assert.equal(second.defaultLandingPath, "/tasks");
  assert.equal(requests.length, 1);

  const cached = await getUserPreferences({ userId: "user-a" });
  assert.equal(cached.defaultLandingPath, "/tasks");
  assert.equal(requests.length, 1);

  const otherUser = await getUserPreferences({ userId: "user-b" });
  assert.equal(otherUser.defaultLandingPath, "/chat");
  assert.equal(requests.length, 2);
  assert.deepEqual(requestCaches, ["no-store", "no-store"]);
});

test("confirmed appearance cache stays user-scoped and never invents another user's choice", (t) => {
  const originalWindow = globalThis.window;
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      },
    },
  });
  t.after(() => {
    Object.defineProperty(globalThis, "window", { configurable: true, value: originalWindow });
  });

  assert.equal(readCachedAppearanceMode(), "light");
  assert.equal(readCachedUserAppearanceMode("user-a"), null);
  cacheConfirmedAppearanceMode("user-a", "dark");
  assert.equal(readCachedAppearanceMode(), "dark");
  assert.equal(readCachedUserAppearanceMode("user-a"), "dark");
  assert.equal(readCachedUserAppearanceMode("user-b"), null);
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
  const initial = userPreferences("user-a", { defaultLandingPath: "/tasks" });
  const saved = userPreferences("user-a", { appearanceMode: "dark", defaultLandingPath: "/reports" });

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

  assert.equal((await getUserPreferences({ userId: "user-a" })).defaultLandingPath, "/tasks");
  const updated = await saveUserPreferences({ appearanceMode: "dark", defaultLandingPath: "/reports" });
  assert.equal(updated.defaultLandingPath, "/reports");
  assert.equal(updated.appearanceMode, "dark");
  assert.equal((await getUserPreferences({ userId: "user-a" })).appearanceMode, "dark");
  assert.deepEqual(requests.map((request) => request.method), ["GET", "PUT"]);
  assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), {
    appearanceMode: "dark",
    defaultLandingPath: "/reports",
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

test("unrelated directory and work log events cannot evict objective or self refresh keys", () => {
  const task: OrfReadModelInvalidation = {
    createdAt: "2026-07-04T01:00:00.000Z", id: "objective", models: ["taskManagement", "bountyHall"], reason: "objective.changed",
  };
  const self: OrfReadModelInvalidation = {
    ...task, id: "profile", models: ["users"], reason: "user.changed", target: { type: "user", id: "self" },
  };
  let events = [self, task];
  for (let i = 0; i < 100; i++) {
    events = recordReadModelInvalidation(events, {
      ...self, id: "profile-" + i, target: { type: "user", id: "other" },
    }, "self");
    events = recordReadModelInvalidation(events, {
      ...task, id: "comment-" + i, models: ["workLogs"], reason: "comment.changed",
    }, "self");
  }
  assert.equal(events.length, 4);
  assert.equal(readModelInvalidationKey(events, "taskManagement"), readModelInvalidationKey([task], "taskManagement"));
  assert.equal(readModelInvalidationKey(events, "users", { targetId: "self" }), readModelInvalidationKey([self], "users"));
  const next = recordReadModelInvalidation(events, { ...task, id: "next", models: ["taskManagement"] }, "self");
  assert.equal(readModelInvalidationKey(next, "bountyHall"), readModelInvalidationKey([task], "bountyHall"));
  assert.notEqual(readModelInvalidationKey(next, "taskManagement"), readModelInvalidationKey(events, "taskManagement"));
});

function createAuthStateRecorder() {
  let state = loadEmptyOrfStateSnapshot();
  const authUserIds: Array<string | null> = [];
  const connectionErrors: Array<string | null> = [];

  return {
    authUserIds,
    connectionErrors,
    get state() {
      return state;
    },
    setAuthConnectionError(value: string | null | ((current: string | null) => string | null)) {
      const next = typeof value === "function" ? value(connectionErrors.at(-1) ?? null) : value;
      connectionErrors.push(next);
    },
    setAuthUserId(value: string | null | ((current: string | null) => string | null)) {
      const next = typeof value === "function" ? value(authUserIds.at(-1) ?? null) : value;
      authUserIds.push(next);
    },
    setState(value: OrfState | ((current: OrfState) => OrfState)) {
      state = typeof value === "function" ? value(state) : value;
    },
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
    setAuthUserId: recorder.setAuthUserId,
    setState: recorder.setState,
  });

  assert.equal(result, "unavailable");
  assert.deepEqual(recorder.authUserIds, []);
  assert.equal(recorder.connectionErrors.at(-1), "数据服务暂时不可用，请稍后重试。");
});

test("authentication expiry confirmation clears the user only after session endpoint confirms no session", async () => {
  const recorder = createAuthStateRecorder();

  const result = await confirmApiAuthenticationExpiredSession({
    loadSession: async (): Promise<AuthSession> => ({ authenticated: false, user: null }),
    setAuthConnectionError: recorder.setAuthConnectionError,
    setAuthUserId: recorder.setAuthUserId,
    setState: recorder.setState,
  });

  assert.equal(result, "expired");
  assert.deepEqual(recorder.authUserIds, [null]);
});

test("authentication expiry confirmation restores the authenticated user when the session is still valid", async () => {
  const recorder = createAuthStateRecorder();

  const result = await confirmApiAuthenticationExpiredSession({
    loadSession: async (): Promise<AuthSession> => ({ authenticated: true, user: activeUser }),
    setAuthConnectionError: recorder.setAuthConnectionError,
    setAuthUserId: recorder.setAuthUserId,
    setState: recorder.setState,
  });

  assert.equal(result, "authenticated");
  assert.deepEqual(recorder.authUserIds, [activeUser.id]);
  assert.equal(recorder.state.currentUserId, activeUser.id);
  assert.equal(recorder.state.users.find((user) => user.id === activeUser.id)?.email, activeUser.email);
});
