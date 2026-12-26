import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import Fastify from "fastify";
import { ZodError } from "zod";
import { registerFeedbackServerModule, createExternalLinkCommands, createGitLabSyncCommands } from "@orf/feedback-module/server";
import { registerAuthRoutes, requireAuthenticatedApi } from "./auth/routes";
import { databaseUnavailablePayload, isDatabaseUnavailableError } from "./db/errors";
import { assertRuntimeDatabaseSchema, databaseSchemaMismatchPayload, isDatabaseSchemaMismatchError } from "./db/schemaGuard";
import { env } from "./env";
import { isObjectStorageFullError } from "./storage/objectStorage";
import { startClientUpdatePushScheduler } from "./clientUpdates/clientUpdatePushScheduler";
import { startChatPushDeliveryWorker } from "./chat/chatPushDeliveryWorker";
import { startChatSyncEventRetentionScheduler } from "./chat/chatSyncEventRetentionScheduler";
import { registerOptionalIntegrations } from "./integrations";
import { startNotificationDeliveryScheduler } from "./modules/notifications";
import { deliverChatPushDelivery, hasChatProjectReference } from "./modules/chat";
import { registerSettingsRoutes } from "./routes/settingsRoutes";
import { registerNotificationRoutes } from "./routes/notificationRoutes";
import { registerArchiveRoutes } from "./routes/archiveRoutes";
import { registerPointsRoutes } from "./routes/pointsRoutes";
import { registerCommentRoutes } from "./routes/commentRoutes";
import { registerChatRoutes } from "./routes/chatRoutes";
import { registerGitLabOrfChatRoutes } from "./routes/gitLabOrfChatRoutes";
import { registerGitLabSyncRoutes } from "./routes/gitlabSyncRoutes";
import { hasProjectGitLabRepositories } from "./integrations/gitlab/repositories";
import { createGitLabBidirectionalSyncService } from "./integrations/gitlab/syncService";
import { hasDriveProjectReference } from "./modules/drive";
import { registerDriveRoutes } from "./routes/driveRoutes";
import { registerUserRoutes } from "./routes/userRoutes";
import { registerUserAvatarRoutes } from "./users/avatar/avatarRoutes";
import { registerPermissionRoutes } from "./routes/permissionRoutes";
import { registerCurrentUserAccessRoutes } from "./routes/currentUserAccessRoutes";
import { registerRealtimeRoutes } from "./routes/realtimeRoutes";
import { registerProjectRoutes } from "./routes/projectRoutes";
import { registerClientUpdateRoutes } from "./routes/clientUpdateRoutes";
import { registerPushRoutes } from "./routes/pushRoutes";
import { registerWorkLogRoutes } from "./routes/workLogRoutes";
import { createOrfFeedbackServerHost } from "./feedback/feedbackServerHost";
import { registerWorkLogCommentTargetAdapter } from "./workLogs/workLogCommentTarget";
import { startWorkLogReminderScheduler } from "./workLogs/workLogReminderScheduler";
import { ensurePrivateSettingsStorage } from "./settings/settingsStorage";

function corsOrigin() {
  if (env.CORS_ORIGIN === "*") {
    return true;
  }

  return env.CORS_ORIGIN.split(",").map((origin) => origin.trim()).filter(Boolean);
}

export async function buildServer(options: {
  logger?: boolean;
  registerOptionalIntegrations?: boolean;
  startBackgroundJobs?: boolean;
} = {}) {
  const app = Fastify({ logger: options.logger ?? true });
  const startBackgroundJobs = options.startBackgroundJobs ?? true;

  await app.register(cors, {
    origin: corsOrigin(),
    credentials: true,
  });
  await app.register(multipart, {
    limits: {
      fileSize: env.ORF_INFRA_UPLOAD_MAX_BYTES,
      files: 1,
    },
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send({ error: "Bad Request", issues: error.issues });
    }

    const statusCode =
      typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number"
        ? error.statusCode
        : undefined;
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: error instanceof Error ? error.message : "Bad Request" });
    }

    if (statusCode === 503) {
      return reply.code(503).send({ error: error instanceof Error ? error.message : "Service Unavailable" });
    }

    if (isObjectStorageFullError(error)) {
      request.log.error({ err: error }, "Object storage is full");
      return reply.code(507).send({ error: "附件存储空间不足，请联系管理员释放空间后重试。" });
    }

    if (isDatabaseUnavailableError(error)) {
      app.log.error(error);
      return reply.code(503).send(databaseUnavailablePayload());
    }

    if (isDatabaseSchemaMismatchError(error)) {
      app.log.error(error);
      return reply.code(503).send(databaseSchemaMismatchPayload(error));
    }

    app.log.error(error);
    return reply.code(500).send({ error: "Internal Server Error" });
  });

  await assertRuntimeDatabaseSchema();
  await ensurePrivateSettingsStorage();

  app.addHook("preHandler", requireAuthenticatedApi);

  app.get("/health", async () => ({
    ok: true,
    service: "orf-api",
  }));

  let wakeGitLabOutbound: (() => void) | null = null;
  const feedbackHost = createOrfFeedbackServerHost(app, {
    startBackgroundJobs,
    onGitLabOutboundQueued: () => wakeGitLabOutbound?.(),
  });
  const externalLinkCommands = createExternalLinkCommands(feedbackHost.ports);
  const gitLabSyncCommands = createGitLabSyncCommands(feedbackHost.ports);
  const gitLabSyncService = createGitLabBidirectionalSyncService({
    externalLinks: externalLinkCommands,
    gitlabSync: gitLabSyncCommands,
    log: app.log,
  });
  wakeGitLabOutbound = gitLabSyncService.wakeOutbound;

  const optionalIntegrationsEnabled = options.registerOptionalIntegrations ?? true;
  if (optionalIntegrationsEnabled) {
    registerOptionalIntegrations(app, gitLabSyncService);
  }
  registerWorkLogCommentTargetAdapter();
  registerAuthRoutes(app);

  registerRealtimeRoutes(app);
  registerClientUpdateRoutes(app);
  registerPushRoutes(app);
  registerNotificationRoutes(app);
  registerCurrentUserAccessRoutes(app);
  registerArchiveRoutes(app);
  registerPointsRoutes(app);
  registerSettingsRoutes(app);
  registerCommentRoutes(app);
  registerChatRoutes(app);
  registerDriveRoutes(app);
  if (optionalIntegrationsEnabled) {
    registerGitLabOrfChatRoutes(app);
  }
  registerGitLabSyncRoutes(app, gitLabSyncService);
  const feedbackModule = registerFeedbackServerModule(feedbackHost);
  registerProjectRoutes(app, [hasChatProjectReference, hasDriveProjectReference, hasProjectGitLabRepositories]);
  registerWorkLogRoutes(app);
  registerUserAvatarRoutes(app);
  registerUserRoutes(app);
  registerPermissionRoutes(app);

  const stopGitLabSyncService = startBackgroundJobs ? gitLabSyncService.start() : async () => undefined;
  const stopClientUpdatePushScheduler = startBackgroundJobs ? startClientUpdatePushScheduler(app.log) : () => undefined;
  const stopChatPushDeliveryWorker = startBackgroundJobs ? startChatPushDeliveryWorker(app.log, deliverChatPushDelivery) : async () => undefined;
  const stopChatSyncEventRetentionScheduler = startBackgroundJobs ? startChatSyncEventRetentionScheduler(app.log) : () => undefined;
  const stopNotificationDeliveryScheduler = startBackgroundJobs ? startNotificationDeliveryScheduler(app.log) : () => undefined;
  const stopWorkLogReminderScheduler = startBackgroundJobs ? startWorkLogReminderScheduler(app.log) : () => undefined;
  app.addHook("onClose", async () => {
    await stopGitLabSyncService();
    stopClientUpdatePushScheduler();
    await stopChatPushDeliveryWorker();
    stopChatSyncEventRetentionScheduler();
    stopNotificationDeliveryScheduler();
    await feedbackModule.stop();
    stopWorkLogReminderScheduler();
  });

  return app;
}
