import type { GitLabSyncCommandPort } from "../../contracts";
import { createGitLabInboundCommands } from "./gitlab/inbound";
import { createGitLabOutboundCommands } from "./gitlab/outbound";
import { createGitLabRecoveryAndDiagnosticsCommands } from "./gitlab/recoveryAndDiagnostics";
import { createGitLabSyncTxContext, type GitLabSyncPorts } from "./gitlab/shared";

export { deriveIssueSyncLifecycle } from "./gitlab/reconcile";
export { markFeedbackGitLabDirtyInTx } from "./gitlab/shared";

export function createGitLabSyncCommands(ports: GitLabSyncPorts): GitLabSyncCommandPort {
  const ctx = createGitLabSyncTxContext(ports);
  return {
    ...createGitLabInboundCommands(ports, ctx),
    ...createGitLabOutboundCommands(ports, ctx),
    ...createGitLabRecoveryAndDiagnosticsCommands(ports, ctx),
  };
}
