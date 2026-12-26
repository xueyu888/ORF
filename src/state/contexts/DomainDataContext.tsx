import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo } from "react";
import { mergeUserDisplayProfiles } from "../../domain/userDisplayProfile";
import { useCommentActions } from "../../features/comments/useCommentActions";
import { readModelInvalidationKey } from "../../features/realtime/readModelInvalidations";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../authSessionGuard";
import { useOrfDataState } from "../orfProviderData";
import { businessMutationFailureMessage } from "../orfProviderMutationMessages";
import { useOrfProviderObjectiveActions } from "../orfProviderObjectiveActions";
import { useOrfProviderResultActions } from "../orfProviderResultActions";
import { useOrfProviderTaskActions } from "../orfProviderTaskActions";
import { useRealtimeInvalidations } from "./AttentionRealtimeContext";
import { useAuthSession } from "./AuthSessionContext";
import { useDirectory } from "./DirectoryContext";
import { useUiFeedbackActions } from "./UiFeedbackContext";

function useObjectiveRouteData() {
  const { currentUser, permissionRules } = useAuthSession();
  const { notify, openModal } = useUiFeedbackActions();
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const { users, members, projects, projectsLoaded, createProject, deleteProject } = useDirectory();
  const invalidationKey = readModelInvalidationKey(readModelInvalidations, "taskManagement");
  const {
    state: snapshot, status, applyCommentThread, applyRemovedCommentThread, refreshTaskManagementData,
  } = useOrfDataState(currentUser?.role, `${realtimeConnectionEpoch}:${invalidationKey}`);

  const state = useMemo(() => ({
    ...snapshot,
    currentUserId: currentUser?.id ?? "",
    permissionRules,
    projects: projectsLoaded ? projects : snapshot.projects,
    users,
    userProfiles: mergeUserDisplayProfiles(snapshot.userProfiles, [...members, ...users]),
  }), [currentUser?.id, members, permissionRules, projects, projectsLoaded, snapshot, users]);

  const commentActions = useCommentActions({
    applyCommentThread, applyRemovedCommentThread, notify, onFailed: refreshTaskManagementData,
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
    state,
  });

  const resultActions = useOrfProviderResultActions({
    currentUser,
    notify,
    refreshTaskManagementData,
    refreshTaskManagementDataAfterCreate,
    state,
  });

  const taskActions = useOrfProviderTaskActions({
    notify,
    refreshTaskManagementData,
    refreshTaskManagementDataAfterCreate,
  });

  return {
    state, currentUser, readModelInvalidations, notify, openModal, createProject, deleteProject,
    dataReady: status !== "loading" || snapshot.objectives.length > 0,
    taskManagementLoaded: status === "ready",
    ...objectiveActions,
    ...resultActions,
    ...taskActions,
    ...commentActions,
  };
}

const DomainDataContext = createContext<ReturnType<typeof useObjectiveRouteData> | null>(null);

export function DomainDataProvider({ children }: { children: ReactNode }) {
  const value = useObjectiveRouteData();
  const { closeModal } = useUiFeedbackActions();
  useEffect(() => closeModal, [closeModal]);
  return (
    <DomainDataContext.Provider value={value}>
      {children}
    </DomainDataContext.Provider>
  );
}

export function useOrfDomainData() {
  const context = useContext(DomainDataContext);
  if (!context) throw new Error("Objective data requires a legacy objective route");
  return context;
}
