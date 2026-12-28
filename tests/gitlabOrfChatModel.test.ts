import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test from "node:test";
import {
  chatChannelAllowsIntegrationProvider,
  chatChannelIntegrationProvider,
  validateChatIntegrationBinding,
} from "../src/domain/chatIntegrationProvider";
import {
  formatGitLabWebhookChatMessage,
  gitLabIssueEvents,
  gitLabPipelineIssueEvent,
  gitLabProjectPathMatchesGroup,
  normalizeGitLabOrfChatEventTypes,
  parseGitLabWebhookEvent,
  type GitLabOrfChatProject,
} from "../server/integrations/gitlab-orf-chat/model";
import {
  closingFeedbackIssueIdsFromText,
  closingGitLabNativeIidsFromText,
  extractOrfAttachmentIds,
  gitLabNativeIidFromBranch,
  gitLabNativeIidsFromText,
  issueGitBranchName,
  mergeRemoteDescriptionPreservingOrfAttachments,
  normalizeDescriptionForGitLab,
} from "@orf/feedback-module/contracts";
import {
  deriveMrAutoTransition,
  feedbackIssueTimelineEntries,
  feedbackTimelineRows,
  filterFeedbackTimelineRows,
  resolveGitLabUploadMarkdown,
  rewriteGitLabRelativeUploads,
} from "@orf/feedback-module/testing";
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

test("host SQL cannot access private feedback tables, including GitLab sync and uploads", () => {
  const host = new URL("../server/", import.meta.url);
  const privateTable = /\b(?:from|join|insert\s+into|update|delete\s+from)\s+(?:"?\w+"?\.)?"?feedback(?:_\w+)?\b/i;
  for (const path of readdirSync(host, { recursive: true })) {
    if (path.endsWith(".ts")) assert.doesNotMatch(readFileSync(new URL(path, host), "utf8"), privateTable, path);
  }
});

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

test("GitLab sync resolves only live image and file references, including when code shows the same tokens", () => {
  const image = "![截图](orf-attachment:shot)";
  const file = "[日志](orf-attachment:log)";
  const examples = [
    "示例 `" + image + " " + file + "`",
    "```markdown\n" + file + "\n![样例](orf-attachment:example)\n```",
    "    " + image + "\n    [样例](orf-attachment:example-file)",
  ].join("\n\n");
  const local = [examples, "前" + image + "后", file, "结束"].join("\n\n");
  const uploadedImage = "![截图](/uploads/a/shot.png)";
  const uploadedFile = "[日志](/uploads/b/log.txt)";
  const uploads = new Map([["shot", uploadedImage], ["log", uploadedFile]]);

  assert.deepEqual(extractOrfAttachmentIds(examples), []);
  assert.deepEqual(extractOrfAttachmentIds(local + "\n" + image), ["shot", "log"]);
  assert.equal(normalizeDescriptionForGitLab(local), examples + "\n\n前后\n\n结束");
  assert.equal(
    normalizeDescriptionForGitLab(local, uploads),
    [examples, "前" + uploadedImage + "后", uploadedFile, "结束"].join("\n\n"),
  );
  assert.equal(
    mergeRemoteDescriptionPreservingOrfAttachments(local, "新正文 " + uploadedImage, uploads),
    "新正文 " + image + "\n\n" + file,
  );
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

test("GitLab confidential issue and note webhooks are strictly rejected", () => {
  const instanceKey = "https://git.example";
  const baseProject = { id: 12, path_with_namespace: "develop/aio", web_url: "https://git.example/develop/aio" };
  assert.equal(parseGitLabWebhookEvent({
    payload: { object_kind: "issue", project: baseProject, object_attributes: { confidential: true } },
  }), null);
  assert.equal(parseGitLabWebhookEvent({
    headers: { "x-gitlab-event": "Confidential Note Hook" },
    payload: { object_kind: "note", project: baseProject },
  }), null);
  assert.equal(
    parseGitLabIssueWebhook({
      headers: { "x-gitlab-event": "Confidential Issue Hook", "x-gitlab-instance": instanceKey },
      payload: {
        object_kind: "issue",
        project: baseProject,
        object_attributes: { id: 1, iid: 9, title: "Secret", state: "opened", confidential: false },
      },
    }, instanceKey),
    null,
  );
  assert.equal(
    parseGitLabIssueWebhook({
      headers: { "x-gitlab-event": "Issue Hook", "x-gitlab-instance": instanceKey },
      payload: {
        object_kind: "issue",
        project: baseProject,
        object_attributes: { id: 2, iid: 10, title: "Secret", state: "opened", confidential: true },
      },
    }, instanceKey),
    null,
  );
  assert.equal(
    parseGitLabNoteWebhook({
      headers: { "x-gitlab-event": "Note Hook", "x-gitlab-instance": instanceKey },
      payload: {
        object_kind: "note",
        project: baseProject,
        issue: { id: 2, iid: 10, confidential: true },
        object_attributes: { id: 30, noteable_type: "Issue", note: "Private note", system: false },
      },
    }, instanceKey),
    null,
  );
});

test("only the last closing MR may resolve an issue, without blocking a non-closing review", () => {
  const merge = {
    linkKind: "merge_request", currentStage: "in_progress", state: "merged",
    targetsDefaultBranch: true, hasClosingKeyword: true, hasOpenClosingMr: true,
  } as const;
  assert.equal(deriveMrAutoTransition(merge), null);
  assert.equal(deriveMrAutoTransition({ ...merge, hasOpenClosingMr: false })?.reason, "mr_merged_close");
  assert.equal(deriveMrAutoTransition({ ...merge, hasClosingKeyword: false })?.reason, "mr_merged_verify");
  assert.equal(deriveMrAutoTransition({ ...merge, currentStage: "closed", hasOpenClosingMr: false }), null);
});

test("Linear MR auto-transition state machine enforces open, merge-close, merge-verify, and no-op rules", () => {
  assert.deepEqual(
    deriveMrAutoTransition({
      currentStage: "triage",
      hasOpenClosingMr: false,
      linkKind: "merge_request",
      state: "opened",
      hasClosingKeyword: false,
      targetsDefaultBranch: true,
    }),
    { stage: "in_progress", resolution: null, reason: "mr_opened" },
  );
  assert.deepEqual(
    deriveMrAutoTransition({
      currentStage: "in_progress",
      hasOpenClosingMr: false,
      linkKind: "merge_request",
      state: "merged",
      hasClosingKeyword: true,
      targetsDefaultBranch: true,
    }),
    { stage: "closed", resolution: "resolved", reason: "mr_merged_close" },
  );
  assert.deepEqual(
    deriveMrAutoTransition({
      currentStage: "in_progress",
      hasOpenClosingMr: false,
      linkKind: "merge_request",
      state: "merged",
      hasClosingKeyword: false,
      targetsDefaultBranch: true,
    }),
    { stage: "pending_verification", resolution: null, reason: "mr_merged_verify" },
  );
  assert.equal(
    deriveMrAutoTransition({
      currentStage: "in_progress",
      hasOpenClosingMr: false,
      linkKind: "merge_request",
      state: "merged",
      hasClosingKeyword: true,
      targetsDefaultBranch: false,
    }),
    null,
  );
  assert.equal(
    deriveMrAutoTransition({
      currentStage: "in_progress",
      hasOpenClosingMr: false,
      linkKind: "merge_request",
      state: "closed",
      hasClosingKeyword: true,
      targetsDefaultBranch: true,
    }),
    null,
  );
  assert.equal(
    deriveMrAutoTransition({
      currentStage: "open",
      hasOpenClosingMr: false,
      linkKind: "commit",
      state: "committed",
      hasClosingKeyword: true,
      targetsDefaultBranch: true,
    }),
    null,
  );
});

test("Pipeline Hook keeps source precision and never timestamps a delayed delivery with the local clock", () => {
  const parse = (times: Record<string, string>) => gitLabPipelineIssueEvent("Pipeline Hook", {
    object_kind: "pipeline",
    project: { id: 5 },
    object_attributes: { status: "running", ref: "refs/heads/fix", ...times },
  }, "https://git.example");
  const earlier = "2026-12-27T10:00:00.123001Z";
  const later = "2026-12-27T10:00:00.123002Z";
  assert.equal(parse({ created_at: earlier, updated_at: later })?.updatedAt, later);
  assert.equal(parse({ updated_at: earlier })?.updatedAt, earlier);
  assert.equal(parse({ created_at: earlier })?.updatedAt, earlier);
  assert.equal(parse({ updated_at: "invalid" }), null);
});

test("MR and embedded pipeline observations retain independent timestamps and stable link identities", () => {
  const updated_at = "2026-12-27T10:20:00Z";
  const parse = (attrs: object) => {
    const event = parseGitLabWebhookEvent({ payload: {
      object_kind: "merge_request",
      project: { id: 5, path_with_namespace: "develop/aio" },
      object_attributes: { iid: 77, state: "opened", title: "Refs #42", updated_at, ...attrs },
    } });
    assert.ok(event);
    return gitLabIssueEvents(event, "https://git.example")[0];
  };
  const finished_at = "2026-12-27T10:05:00.000123Z";
  const mr = parse({ head_pipeline: { status: "failed", finished_at } });
  assert.equal(mr.pipelineStatus, "failed");
  assert.equal(mr.pipelineUpdatedAt, finished_at);
  assert.equal(mr.externalUpdatedAt, updated_at);
  const next = parse({ state: "merged", title: "Closes #42", pipeline_status: "success" });
  assert.equal(next.pipelineUpdatedAt, updated_at);
  assert.equal(next.externalKey, mr.externalKey);
  assert.deepEqual(next.closingGitlabIssueIids, [42]);
  assert.equal(parse({}).pipelineStatus, null);
});

test("GitLab native #iid, closing keywords, branch slug, pipeline event, and upload cache normalization work cleanly", () => {
  assert.equal(issueGitBranchName({ issueKey: "ORF-42", title: "Fix Login / Token Refresh!" }), "feat/orf-42-fix-login-token-refresh");
  assert.equal(issueGitBranchName({ issueKey: "ORF-88", title: "中文标题" }), "feat/orf-88");
  assert.deepEqual(closingFeedbackIssueIdsFromText("Closes ORF-12, fixes ORF-34 and refs ORF-56"), ["ORF-12", "ORF-34"]);
  assert.deepEqual(gitLabNativeIidsFromText("See #42 and Closes #108, ignore #0"), [42, 108]);
  assert.deepEqual(closingGitLabNativeIidsFromText("Resolves #42 and mentions #99"), [42]);
  assert.equal(gitLabNativeIidFromBranch("42-fix-cache"), 42);
  assert.equal(gitLabNativeIidFromBranch("feat/108-sync"), 108);
  assert.equal(gitLabNativeIidFromBranch("main"), null);

  const mrEvent = parseGitLabWebhookEvent({
    headers: { "x-gitlab-event": "Merge Request Hook" },
    payload: {
      object_kind: "merge_request",
      project: { id: 5, path_with_namespace: "develop/aio", web_url: "https://git.example/develop/aio", default_branch: "main" },
      object_attributes: {
        iid: 77,
        title: "Fixes #42 and Closes ORF-12",
        description: "Body",
        state: "opened",
        source_branch: "42-fix-cache",
        target_branch: "main",
        detailed_merge_status: "mergeable",
        last_commit: { id: "abcdef1234567890" },
        url: "https://git.example/develop/aio/-/merge_requests/77",
        updated_at: "2026-12-27T10:00:00Z",
      },
      user: { name: "Alice" },
    },
  });
  assert.ok(mrEvent);
  const issueEvents = gitLabIssueEvents(mrEvent, "https://git.example");
  assert.equal(issueEvents.length, 1);
  assert.equal(issueEvents[0].targetBranch, "main");
  assert.equal(issueEvents[0].targetsDefaultBranch, true);
  assert.equal(issueEvents[0].hasClosingKeyword, true);
  assert.deepEqual(issueEvents[0].closingIssueKeys, ["ORF-12"]);
  assert.deepEqual(issueEvents[0].closingGitlabIssueIids, [42]);

  const pipe = gitLabPipelineIssueEvent("Pipeline Hook", {
    object_kind: "pipeline",
    project: { id: 5 },
    merge_request: { source_branch: "42-fix-cache" },
    object_attributes: { status: "success", tag: false, ref: "42-fix-cache", finished_at: "2026-12-27T10:05:00Z" },
  }, "https://git.example");
  assert.ok(pipe);
  assert.equal(pipe.pipelineStatus, "success");
  assert.equal(pipe.branchName, "42-fix-cache");
  assert.equal(
    gitLabPipelineIssueEvent("Pipeline Hook", {
      object_kind: "pipeline",
      project: { id: 5 },
      object_attributes: { status: "success", tag: true, ref: "v1.0.0" },
    }, "https://git.example"),
    null,
  );

  assert.deepEqual(closingFeedbackIssueIdsFromText("Fixes ORF-12-other, refs ORF-12"), []);
  assert.deepEqual(closingGitLabNativeIidsFromText("Closes #42-suffix, refs #42"), []);
  assert.deepEqual(closingGitLabNativeIidsFromText("Fixes #42, #43 and #44."), [42, 43, 44]);
  const uploadMap = new Map([["att_1", "![shot.png](/uploads/abc/shot.png)"]]);
  const remote = "新正文 ![shot.png](/uploads/abc/shot.png)";
  const original = "旧正文 ![图](orf-attachment:att_1)\n\n[内部](orf-attachment:private)";
  const merged = mergeRemoteDescriptionPreservingOrfAttachments(original, remote, uploadMap);
  assert.equal(merged, original.replace("旧正文", "新正文"));
  assert.equal(normalizeDescriptionForGitLab(merged, uploadMap), remote);
  assert.equal(mergeRemoteDescriptionPreservingOrfAttachments(merged, remote, uploadMap), merged);
  assert.equal(
    normalizeDescriptionForGitLab("见截图\n\n![shot.png](orf-attachment:att_1)\n![priv.png](orf-attachment:att_2)", uploadMap),
    "见截图\n\n![shot.png](/uploads/abc/shot.png)",
  );
});

test("Unified timeline merges GitLab notes with internal comments and rewrites GitLab upload screenshots safely", () => {
  const entries = feedbackIssueTimelineEntries(
    [
      { id: "act-1", sequence: 1, activityType: "feedback.lifecycle.changed", actorUserId: "u1", at: "2026-12-27T10:00:00Z", payload: { nextStage: "in_progress" } },
      { id: "act-2", sequence: 2, activityType: "feedback.comment.created", actorUserId: null, at: "2026-12-27T10:02:00Z", payload: { channel: "gitlab", gitlabNoteId: 99 } },
    ],
    [],
    [
      {
        id: "gln-1",
        gitlabNoteId: 99,
        authorUserId: null,
        authorName: "GitLab Dev",
        body: "看图 ![err.png](/uploads/hash123/err.png) 和 `![code](/uploads/ignored/a.png)`",
        source: "gitlab",
        deliveryState: "synced",
        lastError: null,
        createdAt: "2026-12-27T10:02:00Z",
        updatedAt: "2026-12-27T10:02:00Z",
      },
    ],
  );
  const note = entries.find((entry) => entry.kind === "gitlabNote");
  assert.ok(note?.kind === "gitlabNote");
  const offset = feedbackIssueTimelineEntries(
    [{ id: "later", sequence: 2, activityType: "feedback.lifecycle.changed", actorUserId: null, at: "2026-12-27T04:00:00Z", payload: {} }],
    [], [{ ...note.note, createdAt: "2026-12-27T10:02:00+08:00" }],
  );
  assert.equal(offset[0].kind, "gitlabNote");
  const rows = feedbackTimelineRows(entries);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].kind, "activity");
  assert.equal(rows[1].kind, "gitlabNote");
  assert.equal(filterFeedbackTimelineRows(rows, "gitlab").length, 1);
  assert.equal(filterFeedbackTimelineRows(rows, "activity").length, 1);

  const rewritten = rewriteGitLabRelativeUploads("图 ![err.png](/uploads/hash123/err.png) 和 `(/uploads/skip/x.png)`", "fb-1");
  assert.match(rewritten, /\/api\/issues\/fb-1\/gitlab-uploads\?path=%2Fuploads%2Fhash123%2Ferr\.png/);
  assert.match(rewritten, /`\(\/uploads\/skip\/x\.png\)`/);

  const resolved = resolveGitLabUploadMarkdown("图 ![err.png](/uploads/hash123/err.png)", "fb-1", []);
  assert.equal(resolved.attachments.length, 1);
  assert.equal(resolved.attachments[0].previewKind, "image");
  assert.match(resolved.body, /orf-attachment:gitlab_upload_/);
});
