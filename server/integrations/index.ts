import type { FastifyInstance } from "fastify";
import { registerGitHubOrfChatSync } from "./github-orf-chat";
import { registerGitLabOrfChatIntegration } from "./gitlab-orf-chat";
import type { GitLabBidirectionalSyncService } from "./gitlab/syncService";
import { registerTestdResults } from "./testd-results";

export function registerOptionalIntegrations(app: FastifyInstance, syncService: GitLabBidirectionalSyncService) {
  registerGitLabOrfChatIntegration(app, syncService);
  registerGitHubOrfChatSync(app);
  registerTestdResults(app);
}
