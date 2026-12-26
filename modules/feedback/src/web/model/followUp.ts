import { issueActions } from "./issueActions";
import type {
  FeedbackCommandResolution,
  FeedbackFollowUpTransition,
} from "../../contracts";
import type { FeedbackWebIssue, FeedbackWebUser } from "../types";

export type FeedbackFollowUpLifecycleChoice =
  | "unchanged" | "start" | "submit_verification" | "accept_verification" | "reject_verification" | "withdraw" | "reopen";

export type FeedbackFollowUpDraft = {
  readonly adminReason: string;
  readonly assignee: string;
  readonly duplicateTargetFeedbackId: string;
  readonly lifecycle: FeedbackFollowUpLifecycleChoice;
  readonly resolution: FeedbackCommandResolution;
};

export function emptyFeedbackFollowUpDraft(): FeedbackFollowUpDraft {
  return {
    adminReason: "",
    assignee: "unchanged",
    duplicateTargetFeedbackId: "",
    lifecycle: "unchanged",
    resolution: "resolved",
  };
}

export function feedbackFollowUpDraftHasCommand(input: {
  readonly draft: FeedbackFollowUpDraft;
  readonly hasAssigneeChange: boolean;
}) {
  return input.hasAssigneeChange || input.draft.lifecycle !== "unchanged";
}

export type FeedbackFollowUpLifecycleOption = {
  readonly label: string;
  readonly value: FeedbackFollowUpLifecycleChoice;
};

export function feedbackFollowUpLifecycleOptions(feedback: FeedbackWebIssue): FeedbackFollowUpLifecycleOption[] {
  const options: FeedbackFollowUpLifecycleOption[] = [{ label: "保持状态", value: "unchanged" }];
  for (const { id, label } of issueActions(feedback)) {
    if (id === "start" || id === "submit_verification" || id === "accept_verification" ||
        id === "reject_verification" || id === "withdraw" || id === "reopen") {
      options.push({ label, value: id });
    }
  }
  return options;
}

export function requiresFeedbackTakeover(feedback: FeedbackWebIssue, currentUser: FeedbackWebUser | null) {
  if (feedback.stage === "pending_verification") return feedback.capabilities.verificationRole === "admin_takeover";
  return currentUser?.id !== feedback.createdBy && (feedback.capabilities.canWithdraw || feedback.capabilities.canReopen);
}

export function feedbackFollowUpTransition(input: {
  readonly body: string;
  readonly currentUser: FeedbackWebUser | null;
  readonly draft: FeedbackFollowUpDraft;
  readonly feedback: FeedbackWebIssue;
}): { readonly transition?: FeedbackFollowUpTransition; readonly error?: string } {
  if (input.draft.lifecycle === "unchanged") return {};

  const body = input.body.trim();
  const administrativeTakeoverRequired = requiresFeedbackTakeover(input.feedback, input.currentUser);
  const administrativeTakeover = administrativeTakeoverRequired
    ? { reason: input.draft.adminReason.trim() }
    : undefined;
  if (
    administrativeTakeoverRequired &&
    !administrativeTakeover?.reason &&
    ["accept_verification", "reject_verification", "withdraw", "reopen"].includes(input.draft.lifecycle)
  ) {
    return { error: "请填写管理员代操作原因" };
  }
  if (["submit_verification", "reject_verification", "withdraw", "reopen"].includes(input.draft.lifecycle) && !body) {
    return { error: "这次状态变更需要填写跟进说明" };
  }
  if (input.draft.lifecycle === "submit_verification" && input.draft.resolution === "duplicate" && !input.draft.duplicateTargetFeedbackId) {
    return { error: "请先添加并选择重复问题关系" };
  }

  if (input.draft.lifecycle === "start") return { transition: { type: "start" } };
  if (input.draft.lifecycle === "submit_verification") {
    return {
      transition: {
        type: "submit_verification",
        resolution: input.draft.resolution,
        note: body,
        ...(input.draft.resolution === "duplicate" ? { duplicateTargetFeedbackId: input.draft.duplicateTargetFeedbackId } : {}),
      },
    };
  }
  if (input.draft.lifecycle === "accept_verification") {
    return { transition: { type: "accept_verification", administrativeTakeover } };
  }
  return { transition: { type: input.draft.lifecycle, note: body, administrativeTakeover } };
}
