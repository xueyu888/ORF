import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useLocation } from "react-router-dom";
import type { ResultDetailsInput } from "../../domain/orfResultDetails";
import type { ReportsPageData } from "../../domain/reportsLeaderboard";
import { mergeUserDisplayProfiles } from "../../domain/userDisplayProfile";
import { readModelInvalidationKey } from "../../features/realtime/readModelInvalidations";
import type {
  CommentAttachmentUploadResult,
  CommentStatus,
  CommentTargetType,
  Objective,
  OrfState,
  OrfUser,
  Result,
  Task,
  TaskChecklistItem,
  TaskStatus,
  UserRole,
} from "../../types/orf";
import { useOrfProviderCommentActions } from "../orfProviderCommentActions";
import { useOrfDataState, type TaskManagementLoadStatus } from "../orfProviderData";
import { businessMutationFailureMessage } from "../orfProviderMutationMessages";
import {
  type CreateObjectiveInput,
  type RequestObjectiveAlignmentInput,
  type ReviewObjectiveAlignmentInput,
  type ReviewObjectiveLootInput,
  type ReviewObjectiveTrialReviewInput,
  type SettleObjectiveLootInput,
  type SubmitContributionReviewInput,
  type SubmitLootInput,
  useOrfProviderObjectiveActions,
} from "../orfProviderObjectiveActions";
import { type MoveResultInput, useOrfProviderResultActions } from "../orfProviderResultActions";
import { type MoveSubtaskInput, type MoveTaskInput, useOrfProviderTaskActions } from "../orfProviderTaskActions";
import { useOrfProviderUserActions } from "../orfProviderUserActions";
import { loadEmptyOrfStateSnapshot } from "../orfStateSnapshot";
import { reportsPageSnapshot, subscribeReportsPage } from "../readModelQueries";
import { useAdminUsersSynchronization } from "../useAdminUsersSynchronization";
import { useRealtimeInvalidations } from "./AttentionRealtimeContext";
import { useAuthSession, useAuthSessionSync } from "./AuthSessionContext";
import { useUiFeedbackActions } from "./UiFeedbackContext";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../authSessionGuard";

export interface DomainDataContextValue {
  usersSyncFailed: boolean;
  state: OrfState;
  reportsData: ReportsPageData | null;
  dataReady: boolean;
  taskManagementStatus: TaskManagementLoadStatus;
  taskManagementFresh: boolean;
  taskManagementLoaded: boolean;
  taskManagementError: string | null;
  resetState: () => void;
  createObjective: (input: CreateObjectiveInput) => Promise<Objective | null>;
  createProject: (input: { name: string }) => Promise<OrfState["projects"][number] | null>;
  deleteProject: (projectId: string) => Promise<boolean>;
  setObjectiveProject: (objectiveId: string, projectId: string | null) => Promise<boolean>;
  createResult: (input: Partial<Result> & Pick<Result, "objectiveId" | "title">) => Promise<Result | null>;
  publishObjective: (objectiveId: string) => Promise<boolean>;
  recruitObjectiveChallengers: (objectiveId: string, memberUserIds: string[]) => Promise<boolean>;
  reinforceObjectiveChallengers: (objectiveId: string, memberUserIds: string[]) => Promise<boolean>;
  approveChallengeApplication: (objectiveId: string, applicationId: string) => Promise<boolean>;
  rejectChallengeApplication: (objectiveId: string, applicationId: string) => Promise<boolean>;
  applyForBounty: (objectiveId: string, reason: string) => Promise<boolean>;
  acceptBountyChallenge: (objectiveId: string) => Promise<boolean>;
  freezeObjective: (objectiveId: string) => Promise<boolean>;
  reviewObjectiveLoot: (objectiveId: string, input: ReviewObjectiveLootInput) => Promise<boolean>;
  settleObjectiveLoot: (objectiveId: string, input: SettleObjectiveLootInput) => Promise<boolean>;
  submitContributionReview: (objectiveId: string, input: SubmitContributionReviewInput) => Promise<boolean>;
  createTask: (
    input: Pick<Task, "title" | "description" | "assigneeUserId" | "priority" | "linkedObjectiveId"> &
      Partial<Pick<Task, "dueDate" | "tags" | "checklist">>,
  ) => Promise<Task | null>;
  updateTaskStatus: (taskId: string, status: TaskStatus) => void;
  setTaskCompletion: (taskId: string, done: boolean) => Promise<boolean>;
  updateTaskChecklistItem: (taskId: string, itemId: string, done: boolean) => Promise<boolean>;
  updateObjectiveTitle: (objectiveId: string, title: string) => Promise<boolean>;
  updateObjectiveFinalDueAt: (objectiveId: string, finalDueAt: string) => Promise<boolean>;
  updateObjectiveBasePoints: (objectiveId: string, objectiveBasePoints: number) => Promise<boolean>;
  updateResultTitle: (resultId: string, title: string) => Promise<boolean>;
  updateResultDetails: (resultId: string, details: ResultDetailsInput) => Promise<boolean>;
  updateResultExecutionCompletion: (resultId: string, completed: boolean) => Promise<boolean>;
  updateTaskTitle: (taskId: string, title: string) => Promise<boolean>;
  updateTaskChecklistItemLabel: (taskId: string, itemId: string, label: string) => Promise<boolean>;
  createTaskChecklistItem: (taskId: string, input?: { afterItemId?: string; label?: string }) => Promise<TaskChecklistItem | null>;
  moveResult: (input: MoveResultInput) => void;
  moveTask: (input: MoveTaskInput) => void;
  moveTaskChecklistItem: (input: MoveSubtaskInput) => void;
  submitLoot: (input: SubmitLootInput) => Promise<boolean>;
  submitObjectiveTrialReview: (input: SubmitLootInput) => Promise<boolean>;
  reviewObjectiveTrialReview: (objectiveId: string, trialReviewId: string, input: ReviewObjectiveTrialReviewInput) => Promise<boolean>;
  requestObjectiveAlignment: (objectiveId: string, input: RequestObjectiveAlignmentInput) => Promise<boolean>;
  reviewObjectiveAlignment: (objectiveId: string, requestId: string, input: ReviewObjectiveAlignmentInput) => Promise<boolean>;
  deleteObjective: (objectiveId: string) => void;
  deleteResult: (resultId: string) => void;
  deleteTask: (taskId: string) => void;
  deleteTaskChecklistItem: (taskId: string, itemId: string) => void;
  updateResultConfidence: (resultId: string, confidence: number) => void;
  createUser: (input: { name: string; email: string; role: UserRole }) => Promise<boolean>;
  uploadCurrentUserAvatar: (file: File) => Promise<boolean>;
  deleteCurrentUserAvatar: () => Promise<boolean>;
  updateUser: (userId: string, input: { name: string; email: string; role: UserRole }) => Promise<boolean>;
  resetUserPassword: (userId: string, input: { password: string }) => Promise<boolean>;
  deleteUser: (userId: string) => Promise<boolean>;
  disableUser: (userId: string) => Promise<boolean>;
  enableUser: (userId: string) => Promise<boolean>;
  approveRegistrationRequest: (userId: string) => Promise<boolean>;
  rejectRegistrationRequest: (userId: string) => Promise<boolean>;
  updateRolePermissionRules: (role: UserRole, rules: OrfState["permissionRules"]) => Promise<boolean>;
  addComment: (input: {
    targetType: CommentTargetType;
    targetId: string;
    targetTitle: string;
    body: string;
    author?: string;
    parentMessageId?: string;
    replyToMessageId?: string;
    replyToAuthor?: string;
  }) => Promise<boolean>;
  loadCommentMentionableUsers: (input: { targetId: string; targetType: CommentTargetType }) => Promise<OrfUser[]>;
  uploadCommentAttachment: (input: { file: File; targetId: string; targetType: CommentTargetType }) => Promise<CommentAttachmentUploadResult | null>;
  updateCommentThreadStatus: (threadId: string, status: CommentStatus) => void;
  updateCommentMessage: (threadId: string, messageId: string, body: string) => Promise<boolean>;
  deleteCommentMessage: (threadId: string, messageId: string) => void;
}

const DomainDataContext = createContext<DomainDataContextValue | null>(null);

function readReportsPageSnapshotOrNull() {
  return reportsPageSnapshot() ?? null;
}

export function DomainDataProvider({ children }: { children: ReactNode }) {
  const location = useLocation();
  const {
    authReady,
    authUserId,
    currentUser,
    getAuthSessionSnapshot,
    isAdmin,
    isApproved,
    isAuthenticated,
    isAuthSessionCurrent,
    permissionRules,
    refreshCurrentUserAccess,
    refreshPermissionRules,
  } = useAuthSession();
  const { clearSessionIfUserMatches, syncCurrentUser, syncPermissionRules } = useAuthSessionSync();
  const { notify } = useUiFeedbackActions();
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();

  const [state, setState] = useState(loadEmptyOrfStateSnapshot);
  const reportsData = useSyncExternalStore(
    subscribeReportsPage,
    readReportsPageSnapshotOrNull,
    readReportsPageSnapshotOrNull,
  );

  const currentUserRole = currentUser?.role ?? null;
  const {
    applyCommentThread,
    applyRemovedCommentThread,
    dataReady,
    refreshTaskManagementData,
    refreshUsers,
    syncTaskManagementDataFromRealtime,
    taskManagementError,
    taskManagementFresh,
    taskManagementLoaded,
    taskManagementStatus,
  } = useOrfDataState({
    authReady,
    authUserId,
    currentUserRole,
    isApproved,
    isAuthenticated,
    onSyncCurrentUser: syncCurrentUser,
    setState,
  });

  const effectiveState = useMemo<OrfState>(() => {
    let next = state;
    if (permissionRules !== state.permissionRules) {
      next = { ...next, permissionRules };
    }
    if (currentUser) {
      const existing = next.users.find((user) => user.id === currentUser.id);
      const profileChanged = !existing
        || existing.name !== currentUser.name
        || existing.email !== currentUser.email
        || existing.role !== currentUser.role
        || existing.status !== currentUser.status
        || (existing.avatarUrl ?? null) !== (currentUser.avatarUrl ?? null);
      if (profileChanged || next.currentUserId !== currentUser.id) {
        const mergedUsers = existing
          ? next.users.map((user) => (
            user.id === currentUser.id
              ? { ...user, ...currentUser, lastOnlineAt: existing.lastOnlineAt ?? currentUser.lastOnlineAt }
              : user
          ))
          : [...next.users.filter((user) => user.email.toLowerCase() !== currentUser.email.toLowerCase()), currentUser];
        next = {
          ...next,
          currentUserId: currentUser.id,
          userProfiles: mergeUserDisplayProfiles(next.userProfiles, [currentUser]),
          users: mergedUsers,
        };
      }
    }
    return next;
  }, [currentUser, permissionRules, state]);

  const taskManagementInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "taskManagement"),
    [readModelInvalidations],
  );
  const usersInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "users", { excludeReasons: ["user.presence.changed"] }),
    [readModelInvalidations],
  );
  const permissionsInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "permissions"),
    [readModelInvalidations],
  );

  useEffect(() => {
    if (!taskManagementInvalidationKey || !authReady || !isAuthenticated || !isApproved) return;
    void syncTaskManagementDataFromRealtime().catch(() => undefined);
  }, [authReady, isApproved, isAuthenticated, syncTaskManagementDataFromRealtime, taskManagementInvalidationKey]);

  const usersSynchronization = useAdminUsersSynchronization({
    connectionEpoch: realtimeConnectionEpoch,
    invalidationKey: usersInvalidationKey,
    membersPageVisible: location.pathname === "/system/members",
    refresh: refreshUsers,
    userId: authReady && isAuthenticated && isApproved && isAdmin ? authUserId : null,
  });
  const usersSyncFailed = usersSynchronization.status === "retrying";

  useEffect(() => {
    if (!permissionsInvalidationKey || !authReady || !isAuthenticated || !isApproved) return;
    void refreshCurrentUserAccess().catch(() => undefined);
  }, [authReady, isApproved, isAuthenticated, permissionsInvalidationKey, refreshCurrentUserAccess]);

  const userActions = useOrfProviderUserActions({
    authUserId,
    clearSessionIfUserMatches,
    getAuthSessionSnapshot,
    isAuthSessionCurrent,
    notify,
    refreshPermissionRules,
    refreshUsers,
    setState,
    syncCurrentUser,
    syncPermissionRules,
  });

  const commentActions = useOrfProviderCommentActions({
    applyCommentThread,
    applyRemovedCommentThread,
    notify,
    refreshTaskManagementData,
  });

  const refreshTaskManagementDataAfterCreate = useCallback(
    (failureMessage: string) => {
      const capturedSession = getActiveAuthSessionSnapshot();
      void refreshTaskManagementData().catch((error) => {
        if (!isAuthSessionSnapshotCurrent(capturedSession)) {
          return;
        }
        notify(businessMutationFailureMessage(error, failureMessage));
      });
    },
    [notify, refreshTaskManagementData],
  );

  const objectiveActions = useOrfProviderObjectiveActions({
    currentUser,
    notify,
    refreshTaskManagementData,
    refreshTaskManagementDataAfterCreate,
    state: effectiveState,
  });

  const resultActions = useOrfProviderResultActions({
    currentUser,
    notify,
    refreshTaskManagementData,
    refreshTaskManagementDataAfterCreate,
    state: effectiveState,
  });

  const taskActions = useOrfProviderTaskActions({
    notify,
    refreshTaskManagementData,
    refreshTaskManagementDataAfterCreate,
  });

  const resetState = useCallback(() => {
    const capturedSession = getActiveAuthSessionSnapshot();
    void refreshTaskManagementData()
      .then(() => {
        if (!isAuthSessionSnapshotCurrent(capturedSession)) {
          return;
        }
        notify("数据已从后端重新加载");
      })
      .catch((error) => {
        if (!isAuthSessionSnapshotCurrent(capturedSession)) {
          return;
        }
        notify(businessMutationFailureMessage(error, "重新加载数据失败"));
      });
  }, [notify, refreshTaskManagementData]);

  const value = useMemo<DomainDataContextValue>(
    () => ({
      dataReady,
      reportsData,
      resetState,
      state: effectiveState,
      taskManagementError,
      taskManagementFresh,
      taskManagementLoaded,
      taskManagementStatus,
      usersSyncFailed,
      ...objectiveActions,
      ...resultActions,
      ...taskActions,
      ...userActions,
      ...commentActions,
    }),
    [
      commentActions,
      dataReady,
      effectiveState,
      objectiveActions,
      reportsData,
      resetState,
      resultActions,
      taskActions,
      taskManagementError,
      taskManagementFresh,
      taskManagementLoaded,
      taskManagementStatus,
      userActions,
      usersSyncFailed,
    ],
  );

  return (
    <DomainDataContext.Provider value={value}>
      {children}
    </DomainDataContext.Provider>
  );
}

export function useOrfDomainData(): DomainDataContextValue {
  const context = useContext(DomainDataContext);
  if (!context) {
    throw new Error("useOrfDomainData must be used inside DomainDataProvider");
  }
  return context;
}
