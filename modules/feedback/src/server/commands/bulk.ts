import {
  isActiveFeedbackHuman,
  type FeedbackBulkFailure,
  type FeedbackBulkInput,
  type FeedbackBulkResult,
  type FeedbackEditResult,
} from "../../contracts";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import {
  publishFeedbackChangedAfterCommit,
  updateFeedbackAssigneeCommand,
  updateFeedbackMetadataCommand,
  type FeedbackApplicationActor,
  type FeedbackEditBatch,
} from "./applicationCoreCommands";
import { transitionFeedbackCommand } from "./applicationWorkflowCommands";

const failureMessages = {
  notFound: "问题不存在或不可见。",
  forbidden: "没有权限执行此操作。",
  conflict: "问题已被更新，请刷新后重试。",
  invalidAssignee: "负责人必须是本团队已启用且绑定登录身份的成员。",
  invalidProject: "项目不存在或不可见。",
  invalid: "无法应用此修改。",
  internalError: "操作未能确认，请刷新后核对。",
};

function editItem(
  ports: FeedbackServerApplicationPorts,
  actor: FeedbackApplicationActor,
  { id, expectedVersion }: FeedbackBulkInput["items"][number],
  action: FeedbackBulkInput["action"],
  batch: FeedbackEditBatch,
): Promise<FeedbackEditResult> {
  if (action.type === "setStatus") {
    return transitionFeedbackCommand(
      ports,
      id,
      { ...action, type: "set_status", expectedVersion },
      actor,
      batch,
    );
  }
  if (action.type === "setAssignee") {
    return updateFeedbackAssigneeCommand(
      ports,
      id,
      { expectedVersion, assigneeUserId: action.assigneeUserId },
      actor,
      batch,
    );
  }
  const patch = action.type === "setProject"
    ? { projectId: action.projectId, clearMilestoneOnProjectChange: action.clearMismatchedMilestone }
    : "label" in action ? { labelChange: action } : action;
  return updateFeedbackMetadataCommand(ports, id, { ...patch, expectedVersion }, actor, batch);
}

function failure(id: string, result: Exclude<FeedbackEditResult, { status: "ok" }>): FeedbackBulkFailure {
  if (result.status === "forbidden" && result.invalidState) {
    return { id, ok: false, code: "invalidState", message: result.invalidState };
  }
  const message = result.status === "invalid" ? result.message : undefined;
  return { id, ok: false, code: result.status, message: message ?? failureMessages[result.status] };
}

export async function bulkEditIssues(
  ports: FeedbackServerApplicationPorts,
  input: FeedbackBulkInput,
  actor: FeedbackApplicationActor,
): Promise<FeedbackBulkResult> {
  const results: FeedbackBulkResult["results"] = [];
  const batch: FeedbackEditBatch = { gitLabQueued: false };
  const active = isActiveFeedbackHuman(actor);
  for (const item of input.items) {
    const { id } = item;
    try {
      const result = active
        ? await editItem(ports, actor, item, input.action, batch)
        : { status: "forbidden" } as const;
      if (result.status === "ok") {
        const { status, ...receipt } = result;
        results.push({ id, ok: true, ...receipt });
      } else {
        results.push(failure(id, result));
      }
    } catch (error) {
      ports.log.warn({ error, feedbackId: id }, "Bulk issue edit failed");
      results.push({ id, ok: false, code: "internalError", message: failureMessages.internalError });
    }
  }
  const succeeded = results.filter((item) => item.ok);
  if (succeeded.some((item) => item.changed)) {
    const affectsProjects = input.action.type === "setStatus" || input.action.type === "setProject";
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      scope: actor.scope,
      affectsProjects,
    });
    if (batch.gitLabQueued) ports.onGitLabOutboundQueued?.(actor.scope.storageScopeId);
  }
  return { results, succeeded, failed: results.filter((item) => !item.ok) };
}
