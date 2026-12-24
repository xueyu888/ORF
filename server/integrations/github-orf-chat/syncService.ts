import { createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import {
  githubIssuesWebhookPayloadSchema,
  githubPushPayloadSchema,
  gitHubOrfChatIntegrationEnabled,
  issuePollingConfigured,
  pollingConfigured,
  readGitHubOrfChatConfig,
  webhookConfigured,
  type GitHubOrfChatConfig,
  type GitRemoteHead,
  type SyncState,
} from "./config";
import {
  formatGitHubCommitSyncMessage,
  formatGitHubIssuesMessage,
  formatGitHubPushMessage,
  gitHubIssuesSnapshotDeliveryContext,
  gitHubIssueWebhookDeliveryContext,
  gitHubPolledPushDeliveryContext,
  gitHubPushPayloadDeliveryContext,
  issueNumbers,
  sameIssueNumbers,
  selectNewGitHubApiCommits,
  shortSha,
} from "./formatter";
import {
  fetchGitCommit,
  fetchGitHubBranches,
  fetchGitNewCommits,
  fetchGitRemoteHeads,
  fetchGitRemoteObjects,
  fetchLatestGitHubCommits,
  fetchOpenGitHubIssues,
  shouldUseGitFallback,
} from "./githubClient";
import {
  allBranchesStateKey,
  openIssuesStateKey,
  postToOrfChat,
  readSyncState,
  resolveGitHubOrfChatTarget,
  syncStateKey,
  writeSyncState,
} from "./ledger";

function timingSafeTokenEqual(left: string, right: string) {
  const leftBytes = Buffer.from(left);
  const rightBytes = Buffer.from(right);

  if (leftBytes.length !== rightBytes.length) {
    return false;
  }

  return timingSafeEqual(leftBytes, rightBytes);
}

function getHeaderValue(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

function signatureFor(rawBody: Buffer, secret: string) {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function webhookPayloadTooLargeError() {
  const error = new Error("GitHub webhook payload is too large") as Error & { statusCode: number };
  error.statusCode = 413;
  return error;
}

function requireWebhookSignature(config: GitHubOrfChatConfig, request: FastifyRequest, reply: FastifyReply) {
  if (!config.GITHUB_WEBHOOK_SECRET) {
    reply.code(503).send({ error: "GitHub webhook secret is not configured" });
    return false;
  }

  const rawBody = (request.raw as typeof request.raw & { rawBody?: Buffer }).rawBody;
  if (!rawBody) {
    reply.code(400).send({ error: "Missing raw request body" });
    return false;
  }

  const signature = getHeaderValue(request.headers["x-hub-signature-256"]);
  if (!signature || !timingSafeTokenEqual(signature, signatureFor(rawBody, config.GITHUB_WEBHOOK_SECRET))) {
    reply.code(401).send({ error: "Unauthorized" });
    return false;
  }

  return true;
}

async function syncGitHubBranchCommits(
  app: FastifyInstance,
  config: GitHubOrfChatConfig,
  state: SyncState,
  branch: string,
  initializeOnly: boolean,
) {
  const latestCommits = await fetchLatestGitHubCommits(config, branch);
  const latestCommit = latestCommits[0];
  if (!latestCommit) {
    return false;
  }

  const key = syncStateKey(config, branch);
  const lastSeenSha = state[key]?.lastSeenSha;

  if (!lastSeenSha) {
    state[key] = { lastSeenSha: latestCommit.sha };
    if (initializeOnly) {
      app.log.info({ repository: config.GITHUB_REPOSITORY_FULL_NAME, branch, sha: shortSha(latestCommit.sha) }, "Initialized GitHub sync state");
      return true;
    }

    const result = await postToOrfChat(
      config,
      formatGitHubCommitSyncMessage({
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
        branch,
        commits: [latestCommit],
      }),
      gitHubPolledPushDeliveryContext({
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
        branch,
        afterSha: latestCommit.sha,
        source: "api-poll",
      }),
    );
    app.log.info(
      { repository: config.GITHUB_REPOSITORY_FULL_NAME, branch, count: 1, duplicate: result.duplicate },
      result.duplicate ? "Skipped duplicate GitHub commit notification" : "Synced GitHub commits to ORF chat",
    );
    return true;
  }

  if (lastSeenSha === latestCommit.sha) {
    return false;
  }

  const newCommits = selectNewGitHubApiCommits(latestCommits, lastSeenSha);
  if (newCommits.length === 0) {
    return false;
  }

  const result = await postToOrfChat(
    config,
    formatGitHubCommitSyncMessage({
      repository: config.GITHUB_REPOSITORY_FULL_NAME,
      branch,
      commits: newCommits,
    }),
    gitHubPolledPushDeliveryContext({
      repository: config.GITHUB_REPOSITORY_FULL_NAME,
      branch,
      afterSha: latestCommit.sha,
      source: "api-poll",
    }),
  );

  state[key] = { lastSeenSha: latestCommit.sha };
  app.log.info(
    { repository: config.GITHUB_REPOSITORY_FULL_NAME, branch, count: newCommits.length, duplicate: result.duplicate },
    result.duplicate ? "Skipped duplicate GitHub commit notification" : "Synced GitHub commits to ORF chat",
  );
  return true;
}

async function syncGitBranchCommits(
  app: FastifyInstance,
  config: GitHubOrfChatConfig,
  state: SyncState,
  head: GitRemoteHead,
  initializeOnly: boolean,
) {
  const key = syncStateKey(config, head.name);
  const lastSeenSha = state[key]?.lastSeenSha;

  if (!lastSeenSha) {
    state[key] = { lastSeenSha: head.sha };
    if (initializeOnly) {
      app.log.info({ repository: config.GITHUB_REPOSITORY_FULL_NAME, branch: head.name, sha: shortSha(head.sha) }, "Initialized GitHub sync state from git");
      return true;
    }

    const latestCommit = await fetchGitCommit(config, head.sha);
    if (!latestCommit) {
      return false;
    }

    const result = await postToOrfChat(
      config,
      formatGitHubCommitSyncMessage({
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
        branch: head.name,
        commits: [latestCommit],
      }),
      gitHubPolledPushDeliveryContext({
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
        branch: head.name,
        afterSha: head.sha,
        source: "git-poll",
      }),
    );
    app.log.info(
      { repository: config.GITHUB_REPOSITORY_FULL_NAME, branch: head.name, count: 1, duplicate: result.duplicate },
      result.duplicate ? "Skipped duplicate GitHub commit notification from git" : "Synced GitHub commits to ORF chat from git",
    );
    return true;
  }

  if (lastSeenSha === head.sha) {
    return false;
  }

  const newCommits = await fetchGitNewCommits(config, lastSeenSha, head.sha);
  if (newCommits.length === 0) {
    state[key] = { lastSeenSha: head.sha };
    return true;
  }

  const result = await postToOrfChat(
    config,
    formatGitHubCommitSyncMessage({
      repository: config.GITHUB_REPOSITORY_FULL_NAME,
      branch: head.name,
      commits: newCommits,
    }),
    gitHubPolledPushDeliveryContext({
      repository: config.GITHUB_REPOSITORY_FULL_NAME,
      branch: head.name,
      afterSha: head.sha,
      source: "git-poll",
    }),
  );

  state[key] = { lastSeenSha: head.sha };
  app.log.info(
    { repository: config.GITHUB_REPOSITORY_FULL_NAME, branch: head.name, count: newCommits.length, duplicate: result.duplicate },
    result.duplicate ? "Skipped duplicate GitHub commit notification from git" : "Synced GitHub commits to ORF chat from git",
  );
  return true;
}

async function syncGitHubCommitsViaApi(app: FastifyInstance, config: GitHubOrfChatConfig) {
  const branches = await fetchGitHubBranches(config);
  const state = await readSyncState(config);
  const allBranchesKey = allBranchesStateKey(config);
  const initializeOnly = !state[allBranchesKey];
  let changed = false;

  for (const branch of branches) {
    changed = (await syncGitHubBranchCommits(app, config, state, branch, initializeOnly)) || changed;
  }

  if (initializeOnly) {
    state[allBranchesKey] = { lastSeenSha: "initialized" };
    changed = true;
  }

  if (changed) {
    await writeSyncState(config, state);
  }
}

async function syncGitHubCommitsFromGit(app: FastifyInstance, config: GitHubOrfChatConfig) {
  const heads = await fetchGitRemoteHeads(config);
  await fetchGitRemoteObjects(config);

  const state = await readSyncState(config);
  const allBranchesKey = allBranchesStateKey(config);
  const initializeOnly = !state[allBranchesKey];
  let changed = false;

  for (const head of heads) {
    changed = (await syncGitBranchCommits(app, config, state, head, initializeOnly)) || changed;
  }

  if (initializeOnly) {
    state[allBranchesKey] = { lastSeenSha: "initialized" };
    changed = true;
  }

  if (changed) {
    await writeSyncState(config, state);
  }
}

async function syncGitHubCommits(app: FastifyInstance, config: GitHubOrfChatConfig) {
  try {
    await syncGitHubCommitsViaApi(app, config);
  } catch (error) {
    if (!shouldUseGitFallback(error)) {
      throw error;
    }

    app.log.warn(
      {
        status: error.status,
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
        remote: config.GITHUB_SYNC_GIT_REMOTE,
      },
      "GitHub API sync was rate limited; using git remote fallback",
    );
    await syncGitHubCommitsFromGit(app, config);
  }
}

async function syncGitHubIssues(app: FastifyInstance, config: GitHubOrfChatConfig) {
  const openIssues = await fetchOpenGitHubIssues(config);
  const state = await readSyncState(config);
  const key = openIssuesStateKey(config);
  const entry = state[key] ?? {};
  const openNumbers = issueNumbers(openIssues);
  const previousNumbers = new Set(entry.openIssueNumbers ?? []);

  if (!entry.issueInitialized) {
    if (openIssues.length > 0) {
      const result = await postToOrfChat(
        config,
        formatGitHubIssuesMessage({
          repository: config.GITHUB_REPOSITORY_FULL_NAME,
          issues: openIssues,
          mode: "current",
        }),
        gitHubIssuesSnapshotDeliveryContext({
          repository: config.GITHUB_REPOSITORY_FULL_NAME,
          issues: openIssues,
          mode: "current",
        }),
      );
      app.log.info(
        { repository: config.GITHUB_REPOSITORY_FULL_NAME, count: openIssues.length, duplicate: result.duplicate },
        result.duplicate ? "Skipped duplicate current GitHub issues notification" : "Synced current GitHub issues to ORF chat",
      );
    }

    state[key] = { ...entry, openIssueNumbers: openNumbers, issueInitialized: true };
    await writeSyncState(config, state);
    return;
  }

  const newlyOpenIssues = openIssues.filter((issue) => !previousNumbers.has(issue.number));
  if (newlyOpenIssues.length > 0) {
    const result = await postToOrfChat(
      config,
      formatGitHubIssuesMessage({
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
        issues: newlyOpenIssues,
        mode: "new",
      }),
      gitHubIssuesSnapshotDeliveryContext({
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
        issues: newlyOpenIssues,
        mode: "new",
      }),
    );
    app.log.info(
      { repository: config.GITHUB_REPOSITORY_FULL_NAME, count: newlyOpenIssues.length, duplicate: result.duplicate },
      result.duplicate ? "Skipped duplicate new GitHub issues notification" : "Synced new GitHub issues to ORF chat",
    );
  }

  if (newlyOpenIssues.length > 0 || !sameIssueNumbers(entry.openIssueNumbers, openNumbers)) {
    state[key] = { ...entry, openIssueNumbers: openNumbers, issueInitialized: true };
    await writeSyncState(config, state);
  }
}

function startGitHubPolling(app: FastifyInstance, config: GitHubOrfChatConfig) {
  if (!pollingConfigured(config)) {
    app.log.info(
      {
        enabled: config.GITHUB_SYNC_ENABLED,
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
      },
      "GitHub push sync disabled",
    );
    return;
  }

  let running = false;
  const run = async () => {
    if (running) {
      return;
    }

    running = true;
    try {
      await syncGitHubCommits(app, config);
    } catch (error) {
      app.log.error(error, "GitHub polling sync failed");
    } finally {
      running = false;
    }
  };

  let interval: NodeJS.Timeout | undefined;
  app.addHook("onReady", async () => {
    void run();
    interval = setInterval(run, config.GITHUB_SYNC_INTERVAL_SECONDS * 1000);
  });
  app.addHook("onClose", async () => {
    if (interval) {
      clearInterval(interval);
    }
  });
}

function registerGitHubOrfChatStartupValidation(app: FastifyInstance, config: GitHubOrfChatConfig) {
  if (!pollingConfigured(config) && !issuePollingConfigured(config)) {
    return;
  }

  app.addHook("onReady", async () => {
    void resolveGitHubOrfChatTarget(config)
      .then((target) => {
        app.log.info(
          {
            channelId: target.channelId,
            repository: config.GITHUB_REPOSITORY_FULL_NAME,
            sender: target.actor.name,
          },
          "GitHub ORF chat target ready",
        );
      })
      .catch((error) => {
        app.log.error(error, "GitHub ORF chat target validation failed");
      });
  });
}

function startGitHubIssuesPolling(app: FastifyInstance, config: GitHubOrfChatConfig) {
  if (!issuePollingConfigured(config)) {
    app.log.info(
      {
        enabled: config.GITHUB_ISSUES_SYNC_ENABLED,
        repository: config.GITHUB_REPOSITORY_FULL_NAME,
      },
      "GitHub issues sync disabled",
    );
    return;
  }

  let running = false;
  const run = async () => {
    if (running) {
      return;
    }

    running = true;
    try {
      await syncGitHubIssues(app, config);
    } catch (error) {
      app.log.error(error, "GitHub issues polling sync failed");
    } finally {
      running = false;
    }
  };

  let interval: NodeJS.Timeout | undefined;
  app.addHook("onReady", async () => {
    void run();
    interval = setInterval(run, config.GITHUB_ISSUES_SYNC_INTERVAL_SECONDS * 1000);
  });
  app.addHook("onClose", async () => {
    if (interval) {
      clearInterval(interval);
    }
  });
}

function registerOptionalWebhook(app: FastifyInstance, config: GitHubOrfChatConfig) {
  if (!webhookConfigured(config)) {
    return;
  }

  const webhookPaths = new Set(["/webhooks/github/push", "/webhooks/github/issues"]);

  app.addHook("preParsing", async (request, _reply, payload) => {
    const pathname = new URL(request.url, "http://orf.local").pathname;
    if (!webhookPaths.has(pathname)) {
      return payload;
    }

    const contentLength = Number(getHeaderValue(request.headers["content-length"]));
    if (Number.isFinite(contentLength) && contentLength > config.GITHUB_ORF_CHAT_WEBHOOK_MAX_BODY_BYTES) {
      throw webhookPayloadTooLargeError();
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of payload) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > config.GITHUB_ORF_CHAT_WEBHOOK_MAX_BODY_BYTES) {
        throw webhookPayloadTooLargeError();
      }
      chunks.push(buffer);
    }

    const rawBody = Buffer.concat(chunks);
    (request.raw as typeof request.raw & { rawBody?: Buffer }).rawBody = rawBody;
    return Readable.from(rawBody);
  });

  app.post("/webhooks/github/push", async (request, reply) => {
    if (!requireWebhookSignature(config, request, reply)) {
      return reply;
    }

    const event = getHeaderValue(request.headers["x-github-event"]);
    if (event === "ping") {
      return { ok: true, ignored: false, event };
    }

    if (event !== "push") {
      return { ok: true, ignored: true, event: event ?? null };
    }

    const payload = githubPushPayloadSchema.parse(request.body);
    if (config.GITHUB_REPOSITORY_FULL_NAME && payload.repository.full_name !== config.GITHUB_REPOSITORY_FULL_NAME) {
      return reply.code(202).send({ ok: true, ignored: true, repository: payload.repository.full_name });
    }

    const result = await postToOrfChat(config, formatGitHubPushMessage(payload), gitHubPushPayloadDeliveryContext(payload));
    return { ok: true, channelId: result.channelId, duplicate: result.duplicate };
  });

  app.post("/webhooks/github/issues", async (request, reply) => {
    if (!requireWebhookSignature(config, request, reply)) {
      return reply;
    }

    const event = getHeaderValue(request.headers["x-github-event"]);
    if (event === "ping") {
      return { ok: true, ignored: false, event };
    }

    if (event !== "issues") {
      return { ok: true, ignored: true, event: event ?? null };
    }

    const payload = githubIssuesWebhookPayloadSchema.parse(request.body);
    if (config.GITHUB_REPOSITORY_FULL_NAME && payload.repository.full_name !== config.GITHUB_REPOSITORY_FULL_NAME) {
      return reply.code(202).send({ ok: true, ignored: true, repository: payload.repository.full_name });
    }

    if (payload.action !== "opened" && payload.action !== "reopened") {
      return { ok: true, ignored: true, action: payload.action };
    }

    const result = await postToOrfChat(
      config,
      formatGitHubIssuesMessage({
        repository: payload.repository.full_name,
        issues: [payload.issue],
        mode: "new",
      }),
      gitHubIssueWebhookDeliveryContext(payload),
    );
    return { ok: true, channelId: result.channelId, duplicate: result.duplicate };
  });
}

export function registerGitHubOrfChatSync(app: FastifyInstance) {
  const config = readGitHubOrfChatConfig();
  if (!gitHubOrfChatIntegrationEnabled(config)) {
    app.log.info({ enabled: false, repository: config.GITHUB_REPOSITORY_FULL_NAME }, "GitHub ORF chat integration disabled");
    return;
  }
  registerOptionalWebhook(app, config);
  registerGitHubOrfChatStartupValidation(app, config);
  startGitHubPolling(app, config);
  startGitHubIssuesPolling(app, config);
}
