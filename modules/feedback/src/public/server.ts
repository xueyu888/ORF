import { wakeInbox } from "../server/queries/inbox";
import { createExternalLinkCommands as externalLinkCommands } from "../server/commands/externalLinks";
import { createGitLabSyncCommands as gitLabSyncCommands } from "../server/commands/gitlabSync";
import { createFeedbackCommand } from "../server/commands/applicationCoreCommands";
import { createFeedbackDraft } from "../server/commands/createAndEdit";
import type { FastifyInstance } from "fastify";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  DriveContextProvider,
  DriveContextReference,
  ModuleSchemaGuard,
  ModuleStopHandler,
  ServerModuleHandle,
  ServerModuleHealth,
  ServerModuleRegistry,
  ReferenceProvider,
} from "@orf/module-protocol";
import {
  isActiveFeedbackHuman,
  type FeedbackCreateInput,
  type FeedbackReferenceSummary,
  type IssueReferenceQueries,
} from "../contracts";
import {
  createFeedbackReferenceProvider,
  getFeedbackReferences,
  searchFeedbackReferences,
  type FeedbackReferenceDatabase,
} from "../server/queries/references";
import {
  startFeedbackDailyDigestScheduler,
  type FeedbackDailyDigestRuntime,
} from "../server/outbox/dailyDigestScheduler";
import {
  startFeedbackNotificationDispatchWorker,
} from "../server/outbox/dispatchWorker";
import { feedbackNotificationPublisher } from "../server/outbox/dispatchCoordinator";
import type { FeedbackNotificationPort } from "../server/outbox/protocol";
import {
  createFeedbackServerApplication,
} from "../server/application";
import {
  registerFeedbackHttpRoutes,
} from "../server/http";
import {
  createFeedbackCommentTargetAdapter,
} from "../server/commentTarget";
import {
  createFeedbackNotificationPresentationProvider,
} from "../server/outbox/presentation";
import type {
  FeedbackApplicationDatabase,
  FeedbackServerApplicationPorts,
} from "../server/applicationPorts";
import {
  createFeedbackSchemaGuard as createFeedbackModuleSchemaGuard,
} from "../server/schemaGuard";

import { createFeedbackGitLabStorage as gitLabStorage } from "../server/gitlabStorage";

type FeedbackServerDatabase = FeedbackApplicationDatabase & FeedbackReferenceDatabase & Pick<NodePgDatabase<any>, "select">;

interface FeedbackRequiredPorts extends FeedbackServerApplicationPorts {
  readonly backgroundJobs: {
    readonly enabled: boolean;
  };
  readonly database: FeedbackServerDatabase;
  readonly dailyDigest: {
    readonly config: FeedbackDailyDigestRuntime["config"];
    readonly listActiveRecipients: FeedbackDailyDigestRuntime["listActiveRecipients"];
    readonly publishNotification: FeedbackDailyDigestRuntime["publishNotification"];
  };
  readonly log: FeedbackDailyDigestRuntime["log"];
  readonly notificationDispatch: {
    readonly publish: FeedbackNotificationPort;
  };
}

interface FeedbackServerHost extends Omit<ServerModuleRegistry<FastifyInstance, FeedbackReferenceDatabase>, "references"> {
  readonly references: { registerProvider(provider: ReferenceProvider<FeedbackReferenceDatabase> & IssueReferenceQueries): void };
  readonly ports: FeedbackRequiredPorts;
}

export interface FeedbackPublicQueries {
  readonly protocolVersion: 1;
}

export type FeedbackModuleHealth = ServerModuleHealth<"feedback">;
export type FeedbackModuleHandle = ServerModuleHandle<"feedback", FeedbackPublicQueries>;
export type FeedbackSchemaGuard = ModuleSchemaGuard<unknown>;

export function onIssueReceipt(database: Pick<NodePgDatabase<any>, "update">, input: Parameters<typeof wakeInbox>[1]) {
  return wakeInbox(database, input);
}

export function createExternalLinkCommands(ports: FeedbackRequiredPorts) {
  return externalLinkCommands(ports);
}

export function createGitLabSyncCommands(ports: FeedbackRequiredPorts) {
  return gitLabSyncCommands(ports);
}

export function createFeedbackGitLabStorage(database: Pick<NodePgDatabase<any>, "select" | "insert">) {
  return gitLabStorage(database);
}

export function createFeedbackSchemaGuard(): FeedbackSchemaGuard {
  return createFeedbackModuleSchemaGuard();
}

// Offline imports are keyed by source, independent of which operator retries the import.
export async function importTeamIssue(
  ports: FeedbackRequiredPorts,
  source: { teamId: string; externalId: string; actorUserId: string },
  issue: Pick<FeedbackCreateInput, "title" | "description" | "projectId" | "causeCategories">,
) {
  const { teamId, externalId, actorUserId } = source;
  const scope = { storageScopeId: teamId };
  const actor = (await ports.userDirectory.listScopedUsers(scope)).find((user) => user.id === actorUserId);
  if (!isActiveFeedbackHuman(actor)) throw new Error("提报人须为本团队已启用且绑定登录身份的成员");
  const draft = createFeedbackDraft({ teamId, externalId });
  const result = await createFeedbackCommand(ports, { ...issue, createIntent: "team" }, { ...actor, scope }, draft);
  if (result.status !== "ok") throw new Error(`创建问题失败（${result.status}）`);
  return { issueKey: result.issueKey, feedbackId: result.feedbackId, replayed: Boolean(result.replayed) };
}

export function registerFeedbackServerModule(host: FeedbackServerHost): FeedbackModuleHandle {
  assertFeedbackServerHost(host);
  const taskStops: ModuleStopHandler[] = [];
  let stopped = false;
  const application = createFeedbackServerApplication(host.ports);

  try {
    host.references.registerProvider(createFeedbackReferenceProvider(host.ports.database));
    host.schemaGuards?.registerGuard(createFeedbackSchemaGuard());
    host.driveContexts.registerProvider(createFeedbackDriveContextProvider(host.ports.database));
    host.notificationKinds.registerProvider(createFeedbackNotificationPresentationProvider());
    host.commentTargets.registerTarget({
      adapter: createFeedbackCommentTargetAdapter(application),
      moduleId: "feedback",
      type: "feedback",
    });
    if (host.ports.backgroundJobs.enabled) {
      taskStops.push(host.lifecycle.registerTask({
        moduleId: "feedback",
        taskId: "daily-digest",
        start: () => startFeedbackDailyDigestScheduler({
          config: host.ports.dailyDigest.config,
          database: host.ports.database,
          listActiveRecipients: host.ports.dailyDigest.listActiveRecipients,
          log: host.ports.log,
          publishNotification: host.ports.dailyDigest.publishNotification,
        }),
      }));
      taskStops.push(host.lifecycle.registerTask({
        moduleId: "feedback",
        taskId: "notification-dispatch",
        start: () => startFeedbackNotificationDispatchWorker({
          database: host.ports.database,
          log: host.ports.log,
          publishNotification: feedbackNotificationPublisher(host.ports, host.ports.notificationDispatch.publish),
        }),
      }));
    }
    for (const mountPath of ["/api/feedback", "/api/issues"] as const) {
      host.http.registerRoutes({
        moduleId: "feedback",
        mountPath,
        register: (app) => registerFeedbackHttpRoutes(app, application, mountPath),
      });
    }
  } catch (error) {
    void stopFeedbackTasks(taskStops).catch((stopError) => {
      host.ports.log.warn({ error: errorMessage(stopError) }, "Failed to stop feedback runtime tasks after registration failure.");
    });
    throw error;
  }

  return {
    id: "feedback",
    queries: {
      protocolVersion: 1,
    },
    async health() {
      return {
        id: "feedback",
        ok: !stopped,
        stopped,
      };
    },
    async stop() {
      if (stopped) {
        return;
      }
      stopped = true;
      await stopFeedbackTasks(taskStops);
    },
  };
}

function assertFeedbackServerHost(host: FeedbackServerHost) {
  if (host.protocolVersion !== 1) {
    throw new Error("Unsupported feedback server host protocol version.");
  }
  const requiredRegistries: Array<keyof FeedbackServerHost> = [
    "commentTargets",
    "driveContexts",
    "http",
    "lifecycle",
    "notificationKinds",
    "ports",
    "references",
  ];
  for (const key of requiredRegistries) {
    if (!host[key]) {
      throw new Error(`Feedback server host is missing ${key}.`);
    }
  }
}

function createFeedbackDriveContextProvider(database: FeedbackServerDatabase): DriveContextProvider<"feedback"> {
  return {
    protocolVersion: 1,
    type: "feedback",
    getReferences(input) {
      return getFeedbackReferences(database, {
        feedbackIds: input.contextIds,
        teamId: input.storageScopeId,
      }).then(feedbackDriveContextReferences);
    },
    searchReferences(input) {
      return searchFeedbackReferences(database, {
        feedbackIds: input.contextIds,
        limit: input.limit,
        query: input.query,
        teamId: input.storageScopeId,
      }).then(feedbackDriveContextReferences);
    },
  };
}

function feedbackDriveContextReferences(items: readonly FeedbackReferenceSummary[]): readonly DriveContextReference[] {
  return items.map((item) => ({ id: item.id, title: item.title }));
}

async function stopFeedbackTasks(taskStops: readonly ModuleStopHandler[]) {
  for (const stop of [...taskStops].reverse()) {
    await stop();
  }
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}
