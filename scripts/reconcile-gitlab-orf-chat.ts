import { closeDb } from "../server/db/client";
import {
  gitLabHookReconcilerConfigured,
  readGitLabOrfChatConfig,
} from "../server/integrations/gitlab-orf-chat/config";
import { reconcileGitLabOrfChatHooks } from "../server/integrations/gitlab-orf-chat";

const config = readGitLabOrfChatConfig();

try {
  if (!gitLabHookReconcilerConfigured(config)) {
    throw new Error("GitLab hook reconciler is not fully configured");
  }

  const result = await reconcileGitLabOrfChatHooks(config);
  console.log(JSON.stringify(result, null, 2));
  if (result.failed.length > 0) {
    process.exitCode = 1;
  }
} finally {
  await closeDb();
}
