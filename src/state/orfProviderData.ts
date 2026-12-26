import { useCallback, useEffect, useRef, useState } from "react";
import type { CommentThread, OrfState, UserRole } from "../types/orf";
import { apiJson, type TaskManagementData } from "./apiClient";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "./authSessionGuard";
import { taskManagementPathForRole } from "./orfDataLoading";
import { loadEmptyOrfStateSnapshot, normalizeState } from "./orfStateSnapshot";
import { invalidateReportsPage } from "./readModelQueries";

type TaskManagementLoadStatus = "loading" | "ready" | "error";

function mergeCommentThread(state: OrfState, commentThread: CommentThread): OrfState {
  const comments = state.comments.filter(
    (thread) =>
      thread.id !== commentThread.id &&
      !(thread.targetType === commentThread.targetType && thread.targetId === commentThread.targetId && thread.status === commentThread.status),
  );

  return {
    ...state,
    comments: [commentThread, ...comments].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)),
  };
}

function removeCommentThread(state: OrfState, threadId: string): OrfState {
  return {
    ...state,
    comments: state.comments.filter((thread) => thread.id !== threadId),
  };
}

// This hook is mounted only by the legacy objective routes.
export function useOrfDataState(role: UserRole | undefined, invalidationKey: string) {
  const [state, setState] = useState(loadEmptyOrfStateSnapshot);
  const [status, setStatus] = useState<TaskManagementLoadStatus>("loading");
  const version = useRef(0);

  const load = useCallback(async () => {
    const session = getActiveAuthSessionSnapshot();
    const request = ++version.current;
    setStatus("loading");
    try {
      const data = await apiJson<TaskManagementData>(taskManagementPathForRole(role));
      if (!isAuthSessionSnapshotCurrent(session) || request !== version.current) return;
      const { pendingChallengeApplications: _pending, ...snapshot } = data;
      setState(normalizeState({ ...loadEmptyOrfStateSnapshot(), ...snapshot }));
      setStatus("ready");
    } catch (error) {
      if (isAuthSessionSnapshotCurrent(session) && request === version.current) setStatus("error");
      throw error;
    }
  }, [role]);

  useEffect(() => {
    void load().catch(() => undefined);
    return () => { version.current++; };
  }, [load, invalidationKey]);

  const refreshTaskManagementData = useCallback(async () => {
    invalidateReportsPage();
    await load();
  }, [load]);

  const applyCommentThread = useCallback((thread: CommentThread) => {
    setState((current) => mergeCommentThread(current, thread));
  }, []);
  const applyRemovedCommentThread = useCallback((threadId: string) => {
    setState((current) => removeCommentThread(current, threadId));
  }, []);
  return { state, status, refreshTaskManagementData, applyCommentThread, applyRemovedCommentThread };
}
