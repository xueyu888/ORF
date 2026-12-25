import type { AchievementPeriod } from "../domain/achievementPeriod";
import { useMemo } from "react";
import { hasPermission } from "../config/permissions";
import { isObjectiveChallenger, objectiveChallengerCount } from "../domain/orfObjectiveParticipants";
import type { SettlementMultiplierMode } from "../domain/orfSettlement";
import { canAcceptObjectiveChallengeEntryForActor, canApplyToObjectiveChallengeEntry } from "../domain/orfChallengeEntry";
import { fetchLocalSettlementSummary, submitLocalContributionReview } from "../services/localSettlementClient";
import { apiJson, apiRequest } from "./apiClient";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "./authSessionGuard";
import {
  bountyMutationFailureMessage,
  businessMutationFailureMessage,
  commentMutationFailureMessage,
  localSettlementMutationFailureMessage,
} from "./orfProviderMutationMessages";
import type {
  ContributionAllocation,
  ContributionReviewPercentAllocation,
  LootResultClaim,
  ObjectiveAcceptedResult,
  Objective,
  ObjectiveAlignmentRequestKind,
  ObjectiveAlignmentRequestStatus,
  ObjectiveTrialReviewStatus,
  OrfProject,
  OrfState,
  OrfUser,
  ResultAcceptedResult,
} from "../types/orf";

export type CreateObjectiveInput = Pick<Objective, "title" | "whyItMatters" | "cycle" | "boundary"> &
  Partial<Pick<Objective, "finalDueAt" | "projectId">>;
export type CreateProjectInput = Pick<OrfProject, "name">;
export type SubmitLootInput = {
  objectiveId: string;
  body: string;
  resultClaims: LootResultClaim[];
  selfTestReportUrl?: string | null;
  selfTestReportBody?: string | null;
  author?: string;
};
export type ReviewObjectiveLootInput = {
  acceptedResult?: ObjectiveAcceptedResult;
  lootId?: string;
  resultReviews?: Array<{ resultId: string; acceptedResult: ResultAcceptedResult }>;
  reason?: string;
};
export type SettleObjectiveLootInput = {
  achievementPeriod: AchievementPeriod;
  lootId?: string;
  contributionResolution?: { ratios: ContributionAllocation[]; reason: string };
  contributionRatios?: ContributionAllocation[];
  reason?: string;
  settlementParticipantUserIds?: string[];
  settlementMultiplierMode?: SettlementMultiplierMode;
};
export type ReviewObjectiveTrialReviewInput = {
  status: Exclude<ObjectiveTrialReviewStatus, "requested">;
  commanderFeedback: string;
};
export type SubmitContributionReviewInput =
  | { allocations: ContributionReviewPercentAllocation[]; kind: "score" }
  | { abstentionReason: string; kind: "abstain" };
export type RequestObjectiveAlignmentInput = {
  kind: ObjectiveAlignmentRequestKind;
  scheduledAt?: string | null;
  meetingRoom?: string | null;
  note?: string | null;
};
export type ReviewObjectiveAlignmentInput = {
  status: Extract<ObjectiveAlignmentRequestStatus, "scheduled" | "completed" | "needsWork" | "cancelled">;
  scheduledAt?: string | null;
  meetingRoom?: string | null;
  confirmationDueAt?: string | null;
  commanderFeedback?: string | null;
};

type CreateObjectiveResponse = { objective: Objective };
type CreateProjectResponse = { project: OrfProject };

interface ObjectiveActionOptions {
  currentUser: OrfUser | null;
  notify: (message: string) => void;
  refreshTaskManagementData: () => Promise<void>;
  refreshTaskManagementDataAfterCreate: (failureMessage: string) => void;
  state: OrfState;
}

function withObjectiveChallengerUserIds(ratios: ContributionAllocation[]) {
  return ratios;
}

export function useOrfProviderObjectiveActions({
  currentUser,
  notify,
  refreshTaskManagementData,
  refreshTaskManagementDataAfterCreate,
  state,
}: ObjectiveActionOptions) {
  return useMemo(() => {
    const notifyIfSessionCurrent = (capturedSession: AuthSessionSnapshot, message: string) => {
      if (isAuthSessionSnapshotCurrent(capturedSession)) {
        notify(message);
      }
    };

    const refreshIfSessionCurrent = async (capturedSession: AuthSessionSnapshot) => {
      if (!isAuthSessionSnapshotCurrent(capturedSession)) {
        return false;
      }
      await refreshTaskManagementData();
      return isAuthSessionSnapshotCurrent(capturedSession);
    };

    const recoverAfterFailureIfSessionCurrent = (
      capturedSession: AuthSessionSnapshot,
      message: string,
      options: { refresh?: boolean } = {},
    ) => {
      if (!isAuthSessionSnapshotCurrent(capturedSession)) {
        return;
      }
      notify(message);
      if (options.refresh !== false) {
        void refreshTaskManagementData().catch(() => undefined);
      }
    };

    return {
      createProject: async (input: CreateProjectInput) => {
        if (currentUser?.role !== "admin") {
          notify("只有指挥官可以创建项目");
          return null;
        }

        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          const data = await apiJson<CreateProjectResponse>("/api/projects", {
            method: "POST",
            body: JSON.stringify(input),
          });
          if (!isAuthSessionSnapshotCurrent(capturedSession)) {
            return null;
          }
          notify("项目已创建");
          await refreshIfSessionCurrent(capturedSession);
          return isAuthSessionSnapshotCurrent(capturedSession) ? data.project : null;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "项目创建失败"));
          return null;
        }
      },
      deleteProject: async (projectId: string) => {
        if (currentUser?.role !== "admin") {
          notify("只有指挥官可以删除项目");
          return false;
        }

        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "项目已删除，目标已移到未归属");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(
            capturedSession,
            businessMutationFailureMessage(error, "项目删除失败；若项目下有关联反馈，需要先移出反馈项目"),
          );
          return false;
        }
      },
      createObjective: async (input: CreateObjectiveInput) => {
        if (!hasPermission(currentUser, state.permissionRules, "objective.create")) {
          notify("没有新建目标权限");
          return null;
        }

        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          const data = await apiJson<CreateObjectiveResponse>("/api/objectives", {
            method: "POST",
            body: JSON.stringify(input),
          });
          if (!isAuthSessionSnapshotCurrent(capturedSession)) {
            return null;
          }
          notify("目标已创建");
          refreshTaskManagementDataAfterCreate("目标已创建，但数据刷新失败");
          return data.objective;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "目标创建失败"));
          return null;
        }
      },
      setObjectiveProject: async (objectiveId: string, projectId: string | null) => {
        if (currentUser?.role !== "admin") {
          notify("只有指挥官可以调整目标项目");
          return false;
        }

        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/project`, {
            method: "PATCH",
            body: JSON.stringify({ projectId }),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, projectId ? "目标已放入项目" : "目标已移出项目");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "目标项目调整失败"));
          return false;
        }
      },
      publishObjective: async (objectiveId: string) => {
        if (!hasPermission(currentUser, state.permissionRules, "objective.create")) {
          notify("没有新建目标权限");
          return false;
        }

        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/publish`, { method: "PATCH" });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "目标已发布到悬赏大厅");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "目标发布失败"));
          return false;
        }
      },
      recruitObjectiveChallengers: async (objectiveId: string, memberUserIds: string[]) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/recruitments`, {
            method: "POST",
            body: JSON.stringify({ memberUserIds }),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "挑战者已征召");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "征召失败"));
          return false;
        }
      },
      reinforceObjectiveChallengers: async (objectiveId: string, memberUserIds: string[]) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/reinforcements`, {
            method: "POST",
            body: JSON.stringify({ memberUserIds }),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "挑战者已加派");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "加派失败"));
          return false;
        }
      },
      approveChallengeApplication: async (objectiveId: string, applicationId: string) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/challenge-applications/${encodeURIComponent(applicationId)}/approve`, { method: "PATCH" });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "挑战申请已确认，目标进入重估");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "确认挑战申请失败"));
          return false;
        }
      },
      rejectChallengeApplication: async (objectiveId: string, applicationId: string) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/challenge-applications/${encodeURIComponent(applicationId)}/reject`, { method: "PATCH" });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "挑战申请已拒绝");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "拒绝挑战申请失败"));
          return false;
        }
      },
      applyForBounty: async (objectiveId: string, reason: string) => {
        if (currentUser?.role !== "member") {
          notify("只有普通成员可以申请挑战");
          return false;
        }
        const applicationReason = reason.trim();
        if (!applicationReason) {
          notify("请先填写申请理由");
          return false;
        }
        const objective = state.objectives.find((item) => item.id === objectiveId);
        if (objective && !canApplyToObjectiveChallengeEntry(objective, currentUser.id)) {
          notify("这个目标暂时不能申请挑战");
          return false;
        }

        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/challenge-applications`, {
            method: "POST",
            body: JSON.stringify({ reason: applicationReason }),
          });
          if (!isAuthSessionSnapshotCurrent(capturedSession)) {
            return false;
          }
          notify("挑战申请已提交，等待指挥官确认");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(
            capturedSession,
            bountyMutationFailureMessage(error, "申请挑战失败"),
            { refresh: false },
          );
          return false;
        }
      },
      acceptBountyChallenge: async (objectiveId: string) => {
        if (currentUser?.role !== "member") {
          notify("只有普通成员可以接受挑战");
          return false;
        }
        const objective = state.objectives.find((item) => item.id === objectiveId);
        if (objective && !canAcceptObjectiveChallengeEntryForActor(objective, currentUser.id)) {
          notify("这个目标暂时不能接受挑战");
          return false;
        }

        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/challenge`, { method: "PATCH" });
          if (!isAuthSessionSnapshotCurrent(capturedSession)) {
            return false;
          }
          notify("已接受挑战");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(
            capturedSession,
            bountyMutationFailureMessage(error, "接受挑战失败"),
            { refresh: false },
          );
          return false;
        }
      },
      freezeObjective: async (objectiveId: string) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/freeze`, { method: "PATCH" });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "目标已冻结");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "冻结目标失败"));
          return false;
        }
      },
      reviewObjectiveLoot: async (objectiveId: string, input: ReviewObjectiveLootInput) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/review`, {
            method: "POST",
            body: JSON.stringify(input),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "战利品验收处理已完成");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "战利品验收失败"));
          return false;
        }
      },
      settleObjectiveLoot: async (objectiveId: string, input: SettleObjectiveLootInput) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          const { settlementParticipantUserIds, ...settleInput } = input;
          const objective = state.objectives.find((item) => item.id === objectiveId);
          const participantCount = settlementParticipantUserIds?.length ?? (objective ? objectiveChallengerCount(objective) : 0);
          const localSummary = objective && participantCount > 1 && !settleInput.contributionResolution
            ? await fetchLocalSettlementSummary({ objectiveId, participantUserIds: settlementParticipantUserIds })
            : null;
          if (!isAuthSessionSnapshotCurrent(capturedSession)) {
            return false;
          }
          const settlementInput =
            objective && localSummary?.status === "ready" && localSummary.contributionResolution
              ? {
                  ...settleInput,
                  contributionResolution: {
                    ...localSummary.contributionResolution,
                    ratios: withObjectiveChallengerUserIds(localSummary.contributionResolution.ratios),
                  },
                }
              : settleInput;
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/settle`, {
            method: "POST",
            body: JSON.stringify(settlementInput),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "目标已结算");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(
            capturedSession,
            localSettlementMutationFailureMessage(error, "目标结算失败"),
          );
          return false;
        }
      },
      submitContributionReview: async (objectiveId: string, input: SubmitContributionReviewInput) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          if (!currentUser) {
            notify("匿名互评提交失败：目标或当前用户不可用");
            return false;
          }
          await submitLocalContributionReview(input.kind === "abstain"
            ? {
                abstentionReason: input.abstentionReason,
                kind: "abstain",
                objectiveId,
              }
            : {
                allocations: input.allocations,
                kind: "score",
                objectiveId,
              });
          if (!isAuthSessionSnapshotCurrent(capturedSession)) {
            return false;
          }
          notify("匿名互评已通过 ORF 提交到共享结算服务");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(
            capturedSession,
            localSettlementMutationFailureMessage(error, "匿名互评提交失败"),
            { refresh: false },
          );
          return false;
        }
      },
      updateObjectiveTitle: async (objectiveId: string, title: string) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}`, {
            method: "PATCH",
            body: JSON.stringify({ title }),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "目标已更新");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "目标更新失败"));
          return false;
        }
      },
      updateObjectiveFinalDueAt: async (objectiveId: string, finalDueAt: string) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}`, {
            method: "PATCH",
            body: JSON.stringify({ finalDueAt }),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "截止日期已更新");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "截止日期更新失败"));
          return false;
        }
      },
      updateObjectiveBasePoints: async (objectiveId: string, objectiveBasePoints: number) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/base-points`, {
            method: "PATCH",
            body: JSON.stringify({ objectiveBasePoints }),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "目标分数已更新");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "目标分数更新失败"));
          return false;
        }
      },
      deleteObjective: (objectiveId: string) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        void apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}`, { method: "DELETE" })
          .then(() => refreshIfSessionCurrent(capturedSession))
          .then((stillCurrent) => {
            if (stillCurrent) {
              notify("目标已删除");
            }
          })
          .catch((error) => {
            recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "目标删除失败"));
          });
      },
      submitLoot: async (input: SubmitLootInput) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(input.objectiveId)}/loot`, {
            method: "POST",
            body: JSON.stringify({
              body: input.body,
              resultClaims: input.resultClaims,
              selfTestReportUrl: input.selfTestReportUrl,
              selfTestReportBody: input.selfTestReportBody,
            }),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "战利品已提交，请申请验收对齐并定好会议室");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, commentMutationFailureMessage(error, "战利品提交失败"));
          return false;
        }
      },
      submitObjectiveTrialReview: async (input: SubmitLootInput) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(input.objectiveId)}/trial-reviews`, {
            method: "POST",
            body: JSON.stringify({
              body: input.body,
              resultClaims: input.resultClaims,
              selfTestReportUrl: input.selfTestReportUrl,
              selfTestReportBody: input.selfTestReportBody,
            }),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "试验收已提交");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, commentMutationFailureMessage(error, "试验收提交失败"));
          return false;
        }
      },
      reviewObjectiveTrialReview: async (objectiveId: string, trialReviewId: string, input: ReviewObjectiveTrialReviewInput) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/trial-reviews/${encodeURIComponent(trialReviewId)}`, {
            method: "PATCH",
            body: JSON.stringify(input),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, "试验收反馈已提交");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "试验收反馈提交失败"));
          return false;
        }
      },
      requestObjectiveAlignment: async (objectiveId: string, input: RequestObjectiveAlignmentInput) => {
        if (input.kind === "frozenReestimate" && !input.note?.trim()) {
          notify("请先填写重新重估理由");
          return false;
        }

        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/alignment-requests`, {
            method: "POST",
            body: JSON.stringify(input),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(
            capturedSession,
            input.kind === "reestimateCompletion"
              ? "已申请重估对齐，请约时间并定好会议室"
              : input.kind === "frozenReestimate"
                ? "已申请重新重估，请等待指挥官审批"
                : "已申请验收对齐，请约时间并定好会议室",
          );
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "对齐申请失败"));
          return false;
        }
      },
      reviewObjectiveAlignment: async (objectiveId: string, requestId: string, input: ReviewObjectiveAlignmentInput) => {
        const capturedSession = getActiveAuthSessionSnapshot();
        try {
          await apiRequest(`/api/objectives/${encodeURIComponent(objectiveId)}/alignment-requests/${encodeURIComponent(requestId)}`, {
            method: "PATCH",
            body: JSON.stringify(input),
          });
          if (!(await refreshIfSessionCurrent(capturedSession))) {
            return false;
          }
          notifyIfSessionCurrent(capturedSession, input.status === "completed" ? "对齐已完成" : "对齐反馈已提交");
          return true;
        } catch (error) {
          recoverAfterFailureIfSessionCurrent(capturedSession, businessMutationFailureMessage(error, "对齐处理失败"));
          return false;
        }
      },
    };
  }, [currentUser, notify, refreshTaskManagementData, refreshTaskManagementDataAfterCreate, state]);
}
