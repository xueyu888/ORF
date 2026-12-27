import { createHmac, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { getDefaultRuntimeScope, runtimeScopeStorageId } from "../../repositories/runtimeScope";
import {
  gitLabHookReconcilerConfigured,
  gitLabWebhookEndpointConfigured,
  readGitLabOrfChatConfig,
  type GitLabOrfChatConfig,
} from "./config";
import {
  gitLabInstanceKey,
  listGitLabGroupProjects,
  reconcileGitLabOrfGroupHook,
  reconcileGitLabOrfProjectHook,
  type GitLabOrfChatHookReconcileResult,
} from "../gitlab/api";
import type { GitLabBidirectionalSyncService } from "../gitlab/syncService";
import { gitLabWebhookHeader, isPrivateGitLabWebhook } from "../gitlab/webhookEvents";
import { createGitLabWebhookQueueWorker } from "../gitlab/webhookQueue";
import { formatGitLabWebhookChatMessage, parseGitLabWebhookEvent } from "./model";
import {
  ensureGitLabOrfChatBotActor,
  listMatchingGitLabOrfChatSubscriptions,
  markGitLabOrfEventDelivered,
  markGitLabOrfEventFailed,
  reserveGitLabOrfEventDelivery,
  sendGitLabOrfChatMessage,
} from "./repository";

async function deliverGitLabWebhookToOrfChat(input: {
  config: GitLabOrfChatConfig;
  headers?: Record<string, string | string[] | number | undefined>;
  payload: unknown;
}): Promise<void> {
  const event = parseGitLabWebhookEvent({ headers: input.headers, payload: input.payload });
  if (!event) return;

  const scope = await getDefaultRuntimeScope();
  if (!scope) {
    throw new Error("GitLab ORF chat integration requires at least one ORF team");
  }

  const teamId = runtimeScopeStorageId(scope);
  const subscriptions = await listMatchingGitLabOrfChatSubscriptions({ event, teamId });
  if (!subscriptions.length) return;

  const actor = await ensureGitLabOrfChatBotActor({
    botEmail: input.config.GITLAB_ORF_CHAT_BOT_EMAIL,
    botName: input.config.GITLAB_ORF_CHAT_BOT_NAME,
    teamId,
  });
  const body = formatGitLabWebhookChatMessage(event);

  for (const subscription of subscriptions) {
    const reserved = await reserveGitLabOrfEventDelivery({
      channelId: subscription.channelId,
      eventKey: event.eventKey,
      eventType: event.eventType,
      project: event.project,
      subscriptionId: subscription.id,
      teamId,
    });
    if (!reserved) continue;

    try {
      const messageId = await sendGitLabOrfChatMessage({
        actor,
        body,
        channelId: subscription.channelId,
      });
      await markGitLabOrfEventDelivered({
        channelId: subscription.channelId,
        chatMessageId: messageId,
        eventKey: event.eventKey,
        teamId,
      });
    } catch (error) {
      await markGitLabOrfEventFailed({
        channelId: subscription.channelId,
        error: errorMessage(error),
        eventKey: event.eventKey,
        teamId,
      });
      throw error;
    }
  }
}

export async function reconcileGitLabOrfChatHooks(
  config: GitLabOrfChatConfig,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<GitLabOrfChatHookReconcileResult> {
  const result: GitLabOrfChatHookReconcileResult = {
    created: [],
    duplicates: [],
    failed: [],
    group: null,
    mode: config.GITLAB_ORF_CHAT_HOOK_MODE,
    projects: 0,
    unchanged: [],
    updated: [],
  };

  if (config.GITLAB_ORF_CHAT_HOOK_MODE === "group" || config.GITLAB_ORF_CHAT_HOOK_MODE === "both") {
    try {
      const hook = await reconcileGitLabOrfGroupHook({ config, fetchImpl: options.fetchImpl });
      result.group = {
        action: hook.action,
        duplicateCount: hook.duplicateCount,
        target: config.GITLAB_ORF_CHAT_GROUP,
      };
      result[hook.action].push(`group:${config.GITLAB_ORF_CHAT_GROUP}`);
      if (hook.duplicateCount > 0) {
        result.duplicates.push(`group:${config.GITLAB_ORF_CHAT_GROUP}: ${hook.duplicateCount + 1}`);
      }
    } catch (error) {
      result.failed.push(`group:${config.GITLAB_ORF_CHAT_GROUP}: ${errorMessage(error)}`);
    }
  }

  if (config.GITLAB_ORF_CHAT_HOOK_MODE === "project" || config.GITLAB_ORF_CHAT_HOOK_MODE === "both") {
    const projects = await listGitLabGroupProjects(config, options);
    result.projects = projects.length;
    for (const project of projects) {
      try {
        const hook = await reconcileGitLabOrfProjectHook({ config, fetchImpl: options.fetchImpl, project });
        result[hook.action].push(project.path);
        if (hook.duplicateCount > 0) {
          result.duplicates.push(`${project.path}: ${hook.duplicateCount + 1}`);
        }
      } catch (error) {
        result.failed.push(`${project.path}: ${errorMessage(error)}`);
      }
    }
  }

  return result;
}

export function registerGitLabOrfChatIntegration(app: FastifyInstance, syncService: GitLabBidirectionalSyncService) {
  const config = readGitLabOrfChatConfig();

  // P2-08: Shared GitLab webhook & hook reconciler operate whenever webhook credentials are configured,
  // independent of GITLAB_ORF_CHAT_ENABLED (which only controls chat channel delivery).
  registerOptionalWebhook(app, config, syncService);

  if (!gitLabHookReconcilerConfigured(config)) {
    app.log.info(
      {
        chatDeliveryEnabled: config.GITLAB_ORF_CHAT_ENABLED,
        accessTokenConfigured: Boolean(config.GITLAB_ORF_CHAT_ACCESS_TOKEN),
        gitlabUrlConfigured: Boolean(config.GITLAB_URL),
        groupPath: config.GITLAB_ORF_CHAT_GROUP,
        hookMode: config.GITLAB_ORF_CHAT_HOOK_MODE,
        signingTokenConfigured: Boolean(config.GITLAB_ORF_CHAT_SIGNING_TOKEN),
        webhookSecretConfigured: Boolean(config.GITLAB_ORF_CHAT_WEBHOOK_SECRET),
        webhookUrlConfigured: Boolean(config.GITLAB_ORF_CHAT_WEBHOOK_URL),
      },
      "GitLab hook reconciler is not fully configured",
    );
    return;
  }

  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      const result = await reconcileGitLabOrfChatHooks(config);
      const logPayload = {
        created: result.created.length,
        duplicates: result.duplicates.length,
        failed: result.failed.length,
        group: result.group,
        mode: result.mode,
        projects: result.projects,
        unchanged: result.unchanged.length,
        updated: result.updated.length,
      };
      if (result.failed.length > 0 || result.duplicates.length > 0) {
        app.log.warn({ ...logPayload, duplicates: result.duplicates, failed: result.failed }, "GitLab ORF chat reconciliation completed with warnings");
      } else {
        app.log.info(logPayload, "GitLab ORF chat reconciliation completed");
      }
    } catch (error) {
      app.log.error(error, "GitLab ORF chat reconciliation failed");
    } finally {
      running = false;
    }
  };

  void run();
  const interval = setInterval(run, config.GITLAB_ORF_CHAT_RECONCILE_INTERVAL_SECONDS * 1000);
  app.addHook("onClose", async () => {
    clearInterval(interval);
  });
}

function registerOptionalWebhook(app: FastifyInstance, config: GitLabOrfChatConfig, syncService: GitLabBidirectionalSyncService) {
  if (!gitLabWebhookEndpointConfigured(config)) {
    if (config.GITLAB_ORF_CHAT_ENABLED || config.GITLAB_URL) {
      app.log.warn(
        { chatDeliveryEnabled: config.GITLAB_ORF_CHAT_ENABLED },
        "GitLab webhook is skipped because neither GITLAB_ORF_CHAT_WEBHOOK_SECRET nor GITLAB_ORF_CHAT_SIGNING_TOKEN is configured",
      );
    }
    return;
  }

  const webhookPath = "/webhooks/gitlab/orf-chat";
  app.addHook("preParsing", async (request, _reply, payload) => {
    const pathname = new URL(request.url, "http://orf.local").pathname;
    if (pathname !== webhookPath) {
      return payload;
    }

    const contentLength = Number(gitLabWebhookHeader(request.headers, "content-length"));
    if (Number.isFinite(contentLength) && contentLength > config.GITLAB_ORF_CHAT_WEBHOOK_MAX_BODY_BYTES) {
      throw webhookPayloadTooLargeError();
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of payload) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buffer.length;
      if (totalBytes > config.GITLAB_ORF_CHAT_WEBHOOK_MAX_BODY_BYTES) {
        throw webhookPayloadTooLargeError();
      }
      chunks.push(buffer);
    }

    const rawBody = Buffer.concat(chunks);
    (request.raw as typeof request.raw & { rawBody?: Buffer }).rawBody = rawBody;
    return Readable.from(rawBody);
  });

  const webhookQueue = createGitLabWebhookQueueWorker({
    log: app.log,
    concurrency: 4,
    async processDelivery(delivery) {
      const input = { config, headers: delivery.headers, payload: delivery.payload };
      await Promise.all([
        config.GITLAB_ORF_CHAT_ENABLED ? deliverGitLabWebhookToOrfChat(input) : Promise.resolve(),
        syncService.handleWebhook(input),
      ]);
    },
  });
  const stopWebhookQueue = webhookQueue.start();
  app.addHook("onClose", async () => {
    await stopWebhookQueue();
  });

  app.post(webhookPath, { bodyLimit: config.GITLAB_ORF_CHAT_WEBHOOK_MAX_BODY_BYTES }, async (request, reply) => {
    if (!requireGitLabWebhookAuthentication(config, request, reply)) {
      return reply;
    }

    if (isPrivateGitLabWebhook({ headers: request.headers, payload: request.body })) {
      return reply.code(202).send({ ok: true, queued: false, deduplicated: false, deliveryId: null });
    }
    const enqueued = await webhookQueue.enqueueAndWake({
      instanceKey: gitLabInstanceKey(config),
      headers: request.headers,
      payload: request.body,
    });
    return reply.code(202).send({
      ok: true,
      queued: !enqueued.deduplicated,
      deduplicated: enqueued.deduplicated,
      deliveryId: enqueued.id,
    });
  });
}

const MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS = 300;

function requireGitLabWebhookAuthentication(config: GitLabOrfChatConfig, request: FastifyRequest, reply: FastifyReply) {
  const rawBody = (request.raw as typeof request.raw & { rawBody?: Buffer }).rawBody;
  if (config.GITLAB_ORF_CHAT_SIGNING_TOKEN) {
    if (!rawBody) {
      reply.code(400).send({ error: "Missing raw request body" });
      return false;
    }
    const signature = gitLabWebhookHeader(request.headers, "webhook-signature");
    const webhookId = gitLabWebhookHeader(request.headers, "webhook-id");
    const timestamp = gitLabWebhookHeader(request.headers, "webhook-timestamp");
    const hasAnyStandardHeader = ["webhook-signature", "webhook-id", "webhook-timestamp"].some((key) => key in request.headers);
    if (hasAnyStandardHeader) {
      if (
        signature &&
        webhookId &&
        timestamp &&
        verifyGitLabStandardSignature({ rawBody, signature, timestamp, token: config.GITLAB_ORF_CHAT_SIGNING_TOKEN, webhookId })
      ) {
        return true;
      }
      // Do not downgrade to legacy static token when standard HMAC signature headers are present and invalid/stale.
      reply.code(401).send({ error: "Invalid GitLab webhook signature" });
      return false;
    }
  }

  if (config.GITLAB_ORF_CHAT_WEBHOOK_SECRET && verifyGitLabWebhookSecret(request.headers, config.GITLAB_ORF_CHAT_WEBHOOK_SECRET)) {
    return true;
  }

  reply.code(401).send({ error: "Invalid GitLab webhook authentication" });
  return false;
}

function verifyGitLabStandardSignature(input: {
  rawBody: Buffer;
  signature: string;
  timestamp: string;
  token: string;
  webhookId: string;
}) {
  const parsedTimestamp = Number(input.timestamp);
  if (!Number.isFinite(parsedTimestamp) || Math.abs(Math.floor(Date.now() / 1000) - parsedTimestamp) > MAX_WEBHOOK_TIMESTAMP_SKEW_SECONDS) {
    return false;
  }
  const key = gitLabStandardSigningKey(input.token);
  const prefix = `${input.webhookId}.${input.timestamp}.`;
  const expected = `v1,${createHmac("sha256", key).update(prefix).update(input.rawBody).digest("base64")}`;
  return input.signature.split(/\s+/).some((signature) => safeEqual(signature, expected));
}

function gitLabStandardSigningKey(token: string) {
  if (token.startsWith("whsec_")) {
    return Buffer.from(token.slice("whsec_".length), "base64");
  }
  return Buffer.from(token);
}

function verifyGitLabWebhookSecret(headers: Record<string, string | string[] | number | undefined>, secret: string) {
  const provided = gitLabWebhookHeader(headers, "x-gitlab-token");
  return Boolean(secret && provided && safeEqual(provided, secret));
}

function webhookPayloadTooLargeError() {
  const error = new Error("GitLab webhook payload is too large") as Error & { statusCode: number };
  error.statusCode = 413;
  return error;
}

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function errorMessage(error: unknown) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
