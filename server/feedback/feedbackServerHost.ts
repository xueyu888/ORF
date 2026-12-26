import type { FastifyInstance } from "fastify";
import { drizzle } from "drizzle-orm/node-postgres";
import { registerReceiptListener } from "../modules/notifications";
import { onIssueReceipt, createFeedbackSchemaGuard, importTeamIssue, type registerFeedbackServerModule } from "@orf/feedback-module/server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { db } from "../db/client";
import { teamMembers, users } from "../db/schema";
import { registerModuleSchemaGuard } from "../db/schemaGuard";
import { env } from "../env";
import { registerCommentTargetAdapter, type CommentTargetAdapter } from "../comments/commentTargetAdapters";
import { registerDriveContextProvider, type DriveContextProvider } from "../drive/driveContextProviderRegistry";
import { registerNotificationPresentationProvider } from "../notifications/presentationRegistry";
import type { NotificationPresentationProvider } from "../notifications/contracts";
import { registerFeedbackReferenceProvider } from "../references/feedbackReferenceRegistry";
import { createOrfFeedbackPorts } from "./feedbackHostPorts";
import { feedbackDailyDigestNotificationPort } from "./feedbackNotificationPort";

registerModuleSchemaGuard(createFeedbackSchemaGuard());

async function listActiveFeedbackDigestRecipients() {
  return db
    .select({
      name: users.name,
      teamId: teamMembers.teamId,
      userId: users.id,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(users.status, "active"), isNotNull(users.oryIdentityId)))
    .orderBy(asc(teamMembers.teamId), asc(users.name), asc(users.id));
}

function feedbackPorts(
  log: Parameters<typeof createOrfFeedbackPorts>[0]["log"],
  startBackgroundJobs: boolean,
  onGitLabOutboundQueued?: (teamId: string) => void,
) {
  return createOrfFeedbackPorts({
    dailyDigest: {
      config: {
        enabled: env.ORF_FEEDBACK_DAILY_DIGEST_ENABLED,
        hour: env.ORF_FEEDBACK_DAILY_DIGEST_HOUR,
        minute: env.ORF_FEEDBACK_DAILY_DIGEST_MINUTE,
        pollIntervalMs: env.ORF_FEEDBACK_DAILY_DIGEST_POLL_INTERVAL_MS,
        timeZone: env.ORF_FEEDBACK_DAILY_DIGEST_TIME_ZONE,
      },
      listActiveRecipients: listActiveFeedbackDigestRecipients,
      publishNotification: feedbackDailyDigestNotificationPort,
    },
    log,
    onGitLabOutboundQueued,
    startBackgroundJobs,
  });
}

export function importArchivedIssue(
  source: Parameters<typeof importTeamIssue>[1],
  issue: Parameters<typeof importTeamIssue>[2],
) {
  return importTeamIssue(feedbackPorts(console, false), source, issue);
}

export function createOrfFeedbackServerHost(
  app: FastifyInstance,
  options: {
    readonly startBackgroundJobs?: boolean;
    readonly onGitLabOutboundQueued?: (teamId: string) => void;
  } = {},
): Parameters<typeof registerFeedbackServerModule>[0] {
  const startBackgroundJobs = options.startBackgroundJobs ?? true;
  const registeredHttpRoutes = new Set<string>();
  const registeredRuntimeTasks = new Set<string>();
  const ports = feedbackPorts(app.log, startBackgroundJobs, options.onGitLabOutboundQueued);
  registerReceiptListener("feedback", (client, { targetId, ...receipt }) =>
    onIssueReceipt(drizzle(client), { ...receipt, issueId: targetId }));
  return {
    protocolVersion: 1,
    http: {
      registerRoutes(registration) {
        if (registration.moduleId !== "feedback") {
          throw new Error(`Unsupported feedback HTTP route module ${registration.moduleId}.`);
        }
        if (registeredHttpRoutes.has(registration.mountPath)) {
          throw new Error(`Feedback HTTP routes already registered at ${registration.mountPath}.`);
        }
        registeredHttpRoutes.add(registration.mountPath);
        registration.register(app);
      },
    },
    lifecycle: {
      registerTask(registration) {
        const key = `${registration.moduleId}:${registration.taskId}`;
        if (registeredRuntimeTasks.has(key)) {
          throw new Error(`Feedback runtime task already registered: ${registration.taskId}.`);
        }
        registeredRuntimeTasks.add(key);
        return registration.start();
      },
    },
    commentTargets: {
      registerTarget(registration) {
        if (registration.moduleId !== "feedback" || registration.type !== "feedback") {
          throw new Error(`Unsupported feedback comment target registration ${registration.type}.`);
        }
        registerCommentTargetAdapter(registration.adapter as CommentTargetAdapter);
      },
    },
    references: {
      registerProvider(provider) {
        registerFeedbackReferenceProvider(provider);
      },
    },
    schemaGuards: {
      registerGuard(guard) {
        if (guard.moduleId !== "feedback") {
          throw new Error(`Unsupported feedback schema guard module ${guard.moduleId}.`);
        }
        registerModuleSchemaGuard(guard);
      },
    },
    driveContexts: {
      registerProvider(provider) {
        registerDriveContextProvider(provider as DriveContextProvider);
      },
    },
    notificationKinds: {
      registerProvider(provider) {
        registerNotificationPresentationProvider(provider as NotificationPresentationProvider<unknown>);
      },
    },
    ports,
  };
}
