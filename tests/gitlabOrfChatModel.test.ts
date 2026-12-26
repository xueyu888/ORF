import assert from "node:assert/strict";
import test from "node:test";
import {
  chatChannelAllowsIntegrationProvider,
  chatChannelIntegrationProvider,
  validateChatIntegrationBinding,
} from "../src/domain/chatIntegrationProvider";
import {
  formatGitLabWebhookChatMessage,
  gitLabProjectPathMatchesGroup,
  normalizeGitLabOrfChatEventTypes,
  parseGitLabWebhookEvent,
  type GitLabOrfChatProject,
} from "../server/integrations/gitlab-orf-chat/model";
import {
  mergeRemoteDescriptionPreservingOrfAttachments,
  normalizeDescriptionForGitLab,
} from "@orf/feedback-module/contracts";
import {
  gitLabHookReconcilerConfigured,
  gitLabWebhookEndpointConfigured,
  readGitLabOrfChatConfig,
} from "../server/integrations/gitlab-orf-chat/config";
import { gitLabInstanceKey, hookMatchesTarget } from "../server/integrations/gitlab/api";
import {
  extractOrfNoteMarker,
  formatOutboundGitLabNoteBody,
  parseGitLabIssueWebhook,
  parseGitLabNoteWebhook,
  sanitizeGitLabQuickActions,
  stripOrfNoteEnvelope,
  verifyGitLabInstanceOrigin,
} from "../server/integrations/gitlab/webhookEvents";

const project: GitLabOrfChatProject = {
  id: "12345",
  path: "develop/platform/orf-api",
  url: "https://gitlab.example.com/develop/platform/orf-api",
};

test("GitLab subscription event types are normalized to known webhook events", () => {
  assert.deepEqual(normalizeGitLabOrfChatEventTypes(["push", "push", "unknown", "pipeline"]), ["push", "pipeline"]);
  assert.deepEqual(normalizeGitLabOrfChatEventTypes([]), ["push", "tag_push", "merge_request", "issue", "pipeline"]);
});

test("GitLab push webhook prefers event UUID for delivery key and formats commits", () => {
  const event = parseGitLabWebhookEvent({
    headers: {
      "x-gitlab-event": "Push Hook",
      "x-gitlab-event-uuid": "event-uuid-1",
    },
    payload: {
      object_kind: "push",
      ref: "refs/heads/main",
      before: "1111111111111111111111111111111111111111",
      after: "2222222222222222222222222222222222222222",
      total_commits_count: 2,
      user_username: "alice",
      user_url: "https://gitlab.example.com/alice",
      project: {
        id: 12345,
        path_with_namespace: project.path,
        web_url: project.url,
      },
      commits: [
        {
          id: "1111111111111111111111111111111111111111",
          message: "Implement native chat delivery\n\nbody",
          url: "https://gitlab.example.com/commit/1111",
          timestamp: "2026-06-19T01:00:00Z",
          author: { name: "Alice", username: "alice" },
        },
        {
          id: "2222222222222222222222222222222222222222",
          message: "Render newest commits first",
          url: "https://gitlab.example.com/commit/2222",
          timestamp: "2026-06-19T02:00:00Z",
          author: { name: "Bob", username: "bob" },
        },
      ],
    },
  });

  assert.ok(event);
  assert.equal(event.eventKey, "gitlab:12345:uuid:event-uuid-1");
  assert.equal(event.eventType, "push");

  const message = formatGitLabWebhookChatMessage(event);
  assert.match(message, /alice.*推送了 2 个提交到.*develop\/platform\/orf-api.*`main` 分支/);
  assert.match(message, /\[\*\*alice\*\*\]\(https:\/\/gitlab\.example\.com\/alice\)/);
  assert.match(message, /\[develop\/platform\/orf-api\]\(https:\/\/gitlab\.example\.com\/develop\/platform\/orf-api\)/);
  assert.match(message, /\[\`2222222\`\]\(https:\/\/gitlab\.example\.com\/commit\/2222\)/);
  assert.match(message, /\[Bob\]\(https:\/\/gitlab\.example\.com\/bob\)/);
  assert.ok(message.indexOf("Render newest commits first") < message.indexOf("Implement native chat delivery"));
  assert.doesNotMatch(message, /\*\*GitLab push\*\*/);
});

test("GitLab fallback event key is deterministic without event UUID", () => {
  const payload = {
    object_kind: "pipeline",
    user_username: "ci",
    project: {
      id: "12345",
      path_with_namespace: project.path,
      web_url: project.url,
    },
    object_attributes: {
      id: 99,
      ref: "main",
      sha: "abcdef1234567890",
      status: "success",
    },
  };

  const first = parseGitLabWebhookEvent({ payload });
  const second = parseGitLabWebhookEvent({ payload });

  assert.ok(first);
  assert.ok(second);
  assert.equal(first.eventKey, second.eventKey);
  assert.equal(first.eventType, "pipeline");
});

test("GitLab merge request webhook formats project and branch context", () => {
  const event = parseGitLabWebhookEvent({
    headers: { "x-gitlab-event": "Merge Request Hook" },
    payload: {
      object_kind: "merge_request",
      user: { username: "bob" },
      project: {
        id: 12345,
        path_with_namespace: project.path,
        web_url: project.url,
      },
      object_attributes: {
        iid: 7,
        title: "Ship ORF chat integration",
        action: "open",
        state: "opened",
        source_branch: "feature/gitlab-chat",
        target_branch: "main",
        url: "https://gitlab.example.com/develop/platform/orf-api/-/merge_requests/7",
      },
    },
  });

  assert.ok(event);
  const message = formatGitLabWebhookChatMessage(event);
  assert.match(message, /\*\*GitLab merge request\*\*/);
  assert.match(message, /bob open/);
  assert.match(message, /`feature\/gitlab-chat` -> `main`/);
});

test("GitLab group subscription matches projects inside the configured group only", () => {
  assert.equal(gitLabProjectPathMatchesGroup("develop/platform/orf-api", "develop"), true);
  assert.equal(gitLabProjectPathMatchesGroup("develop/platform/orf-api", "/Develop/Platform/"), true);
  assert.equal(gitLabProjectPathMatchesGroup("development/platform/orf-api", "develop"), false);
});

test("chat integration provider binding uses the explicit channel provider as the fact source", () => {
  assert.equal(
    chatChannelIntegrationProvider({ displayName: "GitHub", integrationProvider: "github", name: "github" }),
    "github",
  );
  assert.equal(
    chatChannelIntegrationProvider({ displayName: "GitHub", integrationProvider: null, name: "github" }),
    null,
  );
  assert.equal(
    chatChannelIntegrationProvider({ displayName: "GitLab", name: "git_lab" }),
    "gitlab",
  );
});

test("GitLab integration binding rejects GitHub dedicated channels and allows ordinary channels", () => {
  assert.equal(
    chatChannelAllowsIntegrationProvider({ displayName: "工程动态", integrationProvider: null, name: "engineering" }, "gitlab"),
    true,
  );
  assert.deepEqual(
    validateChatIntegrationBinding({ displayName: "GitHub", integrationProvider: "github", name: "github" }, "gitlab"),
    { status: "providerConflict", channelProvider: "github", requestedProvider: "gitlab" },
  );
});

test("GitLab webhook target requires note_events alongside issues_events", () => {
  const baseHook = {
    id: 1,
    url: "https://orf.example/webhooks/gitlab/orf-chat",
    push_events: true,
    tag_push_events: true,
    merge_requests_events: true,
    issues_events: true,
    note_events: true,
    pipeline_events: true,
    enable_ssl_verification: true,
    branch_filter_strategy: "all_branches",
    push_events_branch_filter: "",
  };
  assert.equal(hookMatchesTarget(baseHook), true);
  assert.equal(hookMatchesTarget({ ...baseHook, note_events: false }), false);
  assert.equal(hookMatchesTarget({ ...baseHook, note_events: undefined }), false);
});

test("GitLab Issue and Note webhook parsers validate instance origin and skip system notes", () => {
  const instanceKey = "https://gitlab.example.com";
  const issue = parseGitLabIssueWebhook({
    headers: { "x-gitlab-instance": instanceKey },
    payload: {
      object_kind: "issue",
      project: { id: 52, path_with_namespace: "develop/aio", web_url: `${instanceKey}/develop/aio` },
      user: { id: 10, username: "zhangsan", name: "张三", email: "zs@example.com" },
      assignees: [
        { id: 11, username: "lisi", name: "李四", email: "ls@example.com" },
        { id: 12, username: "wangwu", name: "王五", email: "[REDACTED]" },
      ],
      labels: [{ title: "Bug" }],
      object_attributes: {
        id: 9001,
        iid: 125,
        title: "知识库解析失败",
        description: "",
        state: "opened",
        action: "open",
        author_id: 10,
        url: `${instanceKey}/develop/aio/-/issues/125`,
        updated_at: "2026-12-26T15:00:00Z",
      },
    },
  }, instanceKey);

  assert.ok(issue);
  assert.equal(issue.issueIid, 125);
  assert.equal(issue.description, "");
  assert.deepEqual(issue.assignees.map((a) => a.id), [11, 12]);
  assert.equal(issue.assignees[1]?.email, "");
  assert.equal(parseGitLabIssueWebhook({
    headers: { "x-gitlab-instance": "https://evil.example" },
    payload: { object_kind: "issue", project: { id: 52, path_with_namespace: "develop/aio", web_url: "https://evil.example/develop/aio" }, object_attributes: { id: 1, iid: 1, state: "opened" } },
  }, instanceKey), null);

  const note = parseGitLabNoteWebhook({
    headers: { "x-gitlab-instance": instanceKey },
    payload: {
      object_kind: "note",
      project: { id: 52, path_with_namespace: "develop/aio", web_url: `${instanceKey}/develop/aio` },
      issue: { id: 9001, iid: 125 },
      user: { id: 11, username: "lisi", name: "李四" },
      object_attributes: {
        id: 777,
        noteable_type: "Issue",
        note: "已在本地复现",
        system: false,
        created_at: "2026-12-26T15:10:00Z",
      },
    },
  }, instanceKey);
  assert.ok(note);
  assert.equal(note.noteId, 777);
  assert.equal(note.issueIid, 125);

  const systemNote = parseGitLabNoteWebhook({
    headers: { "x-gitlab-instance": instanceKey },
    payload: {
      object_kind: "note",
      project: { id: 52, path_with_namespace: "develop/aio", web_url: `${instanceKey}/develop/aio` },
      issue: { id: 9001, iid: 125 },
      object_attributes: { id: 778, noteable_type: "Issue", note: "closed", system: true },
    },
  }, instanceKey);
  assert.equal(systemNote, null);
});

test("GitLab outbound note formatting sanitizes quick actions outside fences and round-trips marker", () => {
  const input = "/close\n正常正文\n```bash\n/bin/sh -c ok\n```\n  /assign @someone";
  const sanitized = sanitizeGitLabQuickActions(input);
  assert.match(sanitized, /^\\\/close\n正常正文\n```bash\n\/bin\/sh -c ok\n```\n  \\\/assign @someone$/);

  const formatted = formatOutboundGitLabNoteBody("李四", "已收到，正在排查", "550e8400-e29b-41d4-a716-446655440000");
  assert.equal(extractOrfNoteMarker(formatted), "550e8400-e29b-41d4-a716-446655440000");
  assert.equal(stripOrfNoteEnvelope(formatted), "已收到，正在排查");

  // R3-P1-05: quoted old marker in the middle of a new comment must NOT match; trailing marker takes precedence.
  const quoted = `> 引用旧评论\n> <!-- orf-note:old-note-id-1234 -->\n\n这是新回复`;
  assert.equal(extractOrfNoteMarker(quoted), null);
  const quotedWithNewTrailing = `> <!-- orf-note:old-note-id-1234 -->\n\n新评论\n\n<!-- orf-note:new-note-id-5678 -->`;
  assert.equal(extractOrfNoteMarker(quotedWithNewTrailing), "new-note-id-5678");
});

test("GitLab description normalization strips private ORF attachment tokens and preserves valid Markdown verbatim", () => {
  const local = "排查过程\n\n![screenshot.png](orf-attachment:att-123)\n\n补充日志\n[log.txt](orf-attachment:att-456)";
  assert.equal(normalizeDescriptionForGitLab(local), "排查过程\n\n补充日志");
  const merged = mergeRemoteDescriptionPreservingOrfAttachments(local, "GitLab 远端更新后的说明");
  assert.equal(
    merged,
    "GitLab 远端更新后的说明\n\n![screenshot.png](orf-attachment:att-123)\n\n[log.txt](orf-attachment:att-456)",
  );
  assert.equal(normalizeDescriptionForGitLab(merged), "GitLab 远端更新后的说明");

  // R2-P2-05: Markdown without ORF attachments must remain 100% verbatim (including trailing spaces & blank lines).
  const plainMarkdown = "first  \nsecond\n\n\n```ts\nconst x = 1;  \n```\nthird";
  assert.equal(normalizeDescriptionForGitLab(plainMarkdown), plainMarkdown);
});

test("GitLab instanceKey and origin verification strictly distinguish root, sibling, and nested sub-path deployments", () => {
  const rootKey = gitLabInstanceKey({ GITLAB_URL: "https://gitlab.example.com/" });
  const keyA = gitLabInstanceKey({ GITLAB_URL: "https://gitlab.example.com/a/" });
  const keyAB = gitLabInstanceKey({ GITLAB_URL: "https://gitlab.example.com/a/b/" });
  const keyB = gitLabInstanceKey({ GITLAB_URL: "https://gitlab.example.com/b" });
  assert.equal(rootKey, "https://gitlab.example.com");
  assert.equal(keyA, "https://gitlab.example.com/a");
  assert.equal(keyAB, "https://gitlab.example.com/a/b");
  assert.equal(keyB, "https://gitlab.example.com/b");

  // R3-P0-01 / R4-P0-01 / R5-01: exact base-path derivation from projectUrl minus path_with_namespace;
  // missing projectPath or projectUrl MUST be rejected (never fall back to loose prefix match).
  const originOnlyHeaders = { "x-gitlab-instance": "https://gitlab.example.com" };
  assert.equal(verifyGitLabInstanceOrigin(originOnlyHeaders, "https://gitlab.example.com/a/b/develop/app", keyAB, "develop/app"), true);
  assert.equal(verifyGitLabInstanceOrigin(originOnlyHeaders, "https://gitlab.example.com/a/b/develop/app", keyA, "develop/app"), false);
  assert.equal(verifyGitLabInstanceOrigin(originOnlyHeaders, "https://gitlab.example.com/a/b/develop/app", rootKey, "develop/app"), false);
  assert.equal(verifyGitLabInstanceOrigin(originOnlyHeaders, "https://gitlab.example.com/develop/app", rootKey, "develop/app"), true);
  assert.equal(verifyGitLabInstanceOrigin(originOnlyHeaders, "https://gitlab.example.com/develop/app", keyA, "develop/app"), false);
  assert.equal(verifyGitLabInstanceOrigin({ "x-gitlab-instance": "https://gitlab.example.com/b" }, "https://gitlab.example.com/a/develop/app", keyA, "develop/app"), false);
  assert.equal(verifyGitLabInstanceOrigin(originOnlyHeaders, "https://gitlab.example.com/a/develop/app", rootKey, ""), false);
  assert.equal(verifyGitLabInstanceOrigin(originOnlyHeaders, "https://gitlab.example.com/a/b/develop/app", keyA, ""), false);
  assert.equal(verifyGitLabInstanceOrigin(originOnlyHeaders, "", rootKey, "develop/app"), false);
});

test("GitLab webhook parser keeps authorKnown false when editor differs from author and parses closedAt", () => {
  const instanceKey = "https://gitlab.example.com";
  const parsed = parseGitLabIssueWebhook({
    headers: { "x-gitlab-instance": instanceKey },
    payload: {
      object_kind: "issue",
      project: { id: 52, path_with_namespace: "develop/aio", web_url: `${instanceKey}/develop/aio` },
      user: { id: 22, username: "lisi", name: "李四" },
      object_attributes: {
        id: 9001,
        iid: 125,
        title: "已编辑",
        description: "",
        state: "closed",
        action: "close",
        author_id: 10,
        updated_at: "2026-12-26T16:00:00Z",
        closed_at: "2026-12-26T15:30:00Z",
      },
    },
  }, instanceKey);

  assert.ok(parsed);
  assert.equal(parsed.authorKnown, false);
  assert.equal(parsed.author?.id, 10);
  assert.equal(parsed.author?.name, "");
  assert.equal(parsed.actor?.id, 22);
  assert.equal(parsed.closedAt, "2026-12-26T15:30:00Z");
  assert.equal(verifyGitLabInstanceOrigin({ "x-gitlab-instance": instanceKey }, `${instanceKey}/develop/aio`, instanceKey, "develop/aio"), true);
  assert.equal(verifyGitLabInstanceOrigin({ "x-gitlab-instance": "https://other.example" }, `${instanceKey}/develop/aio`, instanceKey, "develop/aio"), false);
});

test("GitLab webhook and hook reconciler work independently of chat channel delivery toggle", () => {
  const config = readGitLabOrfChatConfig({
    GITLAB_ORF_CHAT_ENABLED: "false",
    GITLAB_URL: "https://gitlab.example.com",
    GITLAB_ORF_CHAT_ACCESS_TOKEN: "glpat-test",
    GITLAB_ORF_CHAT_WEBHOOK_URL: "https://orf.example.com/webhooks/gitlab/orf-chat",
    GITLAB_ORF_CHAT_WEBHOOK_SECRET: "secret-123",
  });
  assert.equal(config.GITLAB_ORF_CHAT_ENABLED, false);
  assert.equal(gitLabWebhookEndpointConfigured(config), true);
  assert.equal(gitLabHookReconcilerConfigured(config), true);
});
