import {
  type MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useConfirmDialog } from "../../../components/ConfirmDialog";
import {
  canSaveUnscopedWorkLog,
  canUseWorkLogCategories,
} from "../../../domain/orfWorkLogs";
import {
  createMyWorkLogEntry,
  deleteMyWorkLogEntry,
  suggestWorkLogClassification,
  updateMyWorkLogEntry,
} from "../../../state/apiClient";
import { useAuthSession } from "../../../state/contexts";
import {
  invalidateWorkLogDay,
  setWorkLogDaySnapshot,
  workLogDay,
} from "../../../state/readModelQueries";
import type {
  OrfUser,
  WorkLogCategoryOption,
  WorkLogClassificationSuggestion,
  WorkLogEntry,
} from "../../../types/orf";
import type { SystemBroadcast } from "../../../types/realtime";
import { isDateOnlyString } from "../../../utils/date";
import {
  clearStoredWorkLogEditorDraft,
  moveStoredWorkLogEditorDraft,
  readStoredWorkLogEditorDraft,
  writeStoredWorkLogEditorDraft,
} from "../workLogDraftStorage";
import {
  applyWorkLogEditorSessionDraftPatch,
  blankWorkLogEditorDraft,
  buildWorkLogClassificationChoices,
  canonicalWorkLogEditorDraft,
  canonicalWorkLogEntryForEdit,
  createWorkLogEditorSession,
  moveWorkLogEditorSession,
  validateWorkLogEditorDraft,
  workLogBodyMarkdownHasUserContent,
  workLogBodyMarkdownUserContent,
  workLogDraftPatchFromSuggestion,
  workLogEditorDraftEditingWorkDate,
  workLogEditorDraftFromEntry,
  workLogEditorDraftPreservesExistingClassification,
  workLogEditorSessionShouldFollowViewDate,
  workLogStatusUpdateTemplateMarkdown,
  type WorkLogEditorDraft,
  type WorkLogEditorDraftPatch,
  type WorkLogEditorSession,
} from "../workLogEditorModel";
import type {
  WorkLogClassificationObservation,
  WorkLogViewMode,
} from "./shared";

export type UseWorkLogDailyEditorOptions = {
  categories: WorkLogCategoryOption[];
  classificationSuggestionEnabled: boolean;
  currentUser: OrfUser | null;
  dayError: string;
  dismissSystemBroadcast: (id: string) => void;
  entries: WorkLogEntry[];
  flushDraftRef: MutableRefObject<(() => void) | null>;
  notify: (message: string) => void;
  optionsError: string;
  onChangeDate: (date: string) => void;
  onChangeView: (view: WorkLogViewMode) => void;
  onRefreshOptions: () => void;
  onRefreshSummaries: () => void;
  refreshWorkLogReminderState: () => Promise<void>;
  systemBroadcasts: readonly SystemBroadcast[];
  viewDate: string;
};

export function useWorkLogDailyEditor({
  categories,
  classificationSuggestionEnabled,
  currentUser,
  dayError,
  dismissSystemBroadcast,
  entries,
  flushDraftRef,
  notify,
  optionsError,
  onChangeDate,
  onChangeView,
  onRefreshOptions,
  onRefreshSummaries,
  refreshWorkLogReminderState,
  systemBroadcasts,
  viewDate,
}: UseWorkLogDailyEditorOptions) {
  const confirm = useConfirmDialog();
  const { getAuthSessionSnapshot, isAuthSessionCurrent } = useAuthSession();
  const mountedRef = useRef(true);
  const [classificationObservation, setClassificationObservation] =
    useState<WorkLogClassificationObservation | null>(null);
  const [classificationSuggestionLoading, setClassificationSuggestionLoading] =
    useState(false);
  const [editorSession, setEditorSessionState] =
    useState<WorkLogEditorSession | null>(null);
  const editorSessionRef = useRef<WorkLogEditorSession | null>(editorSession);
  const savingRef = useRef(false);
  const [saving, setSaving] = useState(false);
  const [deletingEntryId, setDeletingEntryId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [workLogResourceRevision, setWorkLogResourceRevision] = useState(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const editorDraft = editorSession?.draft ?? blankWorkLogEditorDraft();
  const combinedError = error || dayError || optionsError;
  const canWrite =
    currentUser?.role === "admin" || currentUser?.role === "member";
  const canManageWorkLogCategories = canUseWorkLogCategories(currentUser);
  const canSelectWorkLogCategories =
    canManageWorkLogCategories || categories.length > 0;
  const canSaveWithoutObjective = canSaveUnscopedWorkLog(currentUser);
  const categoryOptionsById = useMemo(
    () => new Map(categories.map((category) => [category.id, category])),
    [categories],
  );
  const classificationSuggestion =
    classificationObservation?.suggestion ?? null;
  const editorWorkDate = editorSession?.workDate ?? viewDate;

  const commitEditorSession = useCallback(
    (nextSession: WorkLogEditorSession | null) => {
      editorSessionRef.current = nextSession;
      setEditorSessionState(nextSession);
    },
    [],
  );

  const replaceEditorSession = useCallback(
    (input: { draft?: WorkLogEditorDraft; userId: string; workDate: string }) => {
      const nextSession = createWorkLogEditorSession({
        ...input,
        previousRevision: editorSessionRef.current?.revision,
      });
      commitEditorSession(nextSession);
      return nextSession;
    },
    [commitEditorSession],
  );

  const persistEditorSessionDraft = useCallback(
    (session: WorkLogEditorSession | null) => {
      if (!session || session.userId !== currentUser?.id) return;
      if (session.draft.editingEntryId) return;
      try {
        writeStoredWorkLogEditorDraft({
          draft: session.draft,
          userId: session.userId,
          workDate: session.workDate,
        });
      } catch {
        // Draft autosave is best-effort local recovery and must not block date navigation.
      }
    },
    [currentUser?.id],
  );

  useEffect(() => {
    flushDraftRef.current = () => {
      persistEditorSessionDraft(editorSessionRef.current);
    };
    return () => {
      flushDraftRef.current = null;
    };
  }, [flushDraftRef, persistEditorSessionDraft]);

  useEffect(() => {
    const userId = currentUser?.id;
    if (!userId) {
      if (editorSessionRef.current) commitEditorSession(null);
      return;
    }
    if (
      !workLogEditorSessionShouldFollowViewDate(
        editorSessionRef.current,
        userId,
        viewDate,
      )
    ) {
      return;
    }

    const storedDraft = readStoredWorkLogEditorDraft({ userId, workDate: viewDate });
    const storedEditingEntryId = storedDraft?.draft.editingEntryId;
    const storedEditingEntryWorkDate = storedDraft
      ? workLogEditorDraftEditingWorkDate(storedDraft.draft, viewDate)
      : viewDate;
    const cachedDay = isDateOnlyString(storedEditingEntryWorkDate)
      ? workLogDay(storedEditingEntryWorkDate, userId).snapshot()
      : workLogDay(viewDate, userId).snapshot();
    const storedDraftAvailable = Boolean(
      storedDraft &&
        (!storedEditingEntryId ||
          !cachedDay ||
          cachedDay.entries.some((entry) => entry.id === storedEditingEntryId)),
    );
    if (storedDraft && !storedDraftAvailable) {
      clearStoredWorkLogEditorDraft({ userId, workDate: viewDate });
    }
    replaceEditorSession({
      draft:
        storedDraftAvailable && storedDraft
          ? storedDraft.draft
          : blankWorkLogEditorDraft(),
      userId,
      workDate: viewDate,
    });
    setClassificationObservation(null);
  }, [commitEditorSession, currentUser?.id, replaceEditorSession, viewDate]);

  useEffect(() => {
    const session = editorSessionRef.current;
    const editingEntryId = session?.draft.editingEntryId;
    if (
      !session ||
      !editingEntryId ||
      session.userId !== currentUser?.id ||
      session.workDate !== viewDate
    ) {
      return;
    }
    const editingEntryWorkDate = workLogEditorDraftEditingWorkDate(
      session.draft,
      session.workDate,
    );
    const daySnapshot = isDateOnlyString(editingEntryWorkDate)
      ? workLogDay(editingEntryWorkDate, session.userId).snapshot()
      : workLogDay(viewDate, session.userId).snapshot();
    if (!daySnapshot || daySnapshot.entries.some((entry) => entry.id === editingEntryId)) {
      return;
    }
    clearStoredWorkLogEditorDraft(session);
    replaceEditorSession({ userId: session.userId, workDate: session.workDate });
    setClassificationObservation(null);
  }, [currentUser?.id, editorSession?.revision, entries, replaceEditorSession, viewDate]);

  useEffect(() => {
    setError("");
  }, [viewDate]);

  useEffect(() => {
    if (!editorSession || editorSession.userId !== currentUser?.id) {
      return;
    }

    try {
      writeStoredWorkLogEditorDraft({
        draft: editorSession.draft,
        userId: editorSession.userId,
        workDate: editorSession.workDate,
      });
    } catch {
      // Draft autosave is best-effort local recovery and must not block editing.
    }
  }, [currentUser?.id, editorSession]);

  useEffect(() => {
    if (!canManageWorkLogCategories || !classificationSuggestionEnabled) {
      setClassificationObservation(null);
      setClassificationSuggestionLoading(false);
      return undefined;
    }
    if (
      workLogBodyMarkdownUserContent(editorDraft.bodyMarkdown).length < 8 ||
      !workLogBodyMarkdownHasUserContent(editorDraft.bodyMarkdown)
    ) {
      setClassificationObservation(null);
      setClassificationSuggestionLoading(false);
      return undefined;
    }

    let cancelled = false;
    const capturedSession = getAuthSessionSnapshot();
    const timeout = window.setTimeout(() => {
      if (!isAuthSessionCurrent(capturedSession)) {
        return;
      }
      const analyzedBodyMarkdown = editorDraft.bodyMarkdown;
      setClassificationSuggestionLoading(true);
      void suggestWorkLogClassification({
        bodyMarkdown: analyzedBodyMarkdown,
      })
        .then((response) => {
          if (!cancelled && isAuthSessionCurrent(capturedSession)) {
            setClassificationObservation(
              response.suggestion
                ? { bodyMarkdown: analyzedBodyMarkdown, suggestion: response.suggestion }
                : null,
            );
          }
        })
        .catch(() => {
          if (!cancelled && isAuthSessionCurrent(capturedSession)) {
            setClassificationObservation(null);
          }
        })
        .finally(() => {
          if (!cancelled && isAuthSessionCurrent(capturedSession)) {
            setClassificationSuggestionLoading(false);
          }
        });
    }, 700);

    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [
    canManageWorkLogCategories,
    classificationSuggestionEnabled,
    editorDraft.bodyMarkdown,
    getAuthSessionSnapshot,
    isAuthSessionCurrent,
  ]);

  const startNewEntry = () => {
    if (!currentUser?.id || saving) return;
    if (editorSessionRef.current) {
      clearStoredWorkLogEditorDraft(editorSessionRef.current);
    }
    replaceEditorSession({ userId: currentUser.id, workDate: viewDate });
    setClassificationObservation(null);
    onChangeView("today");
  };

  const editExistingEntry = (entry: WorkLogEntry) => {
    if (!currentUser?.id || saving) return;
    if (editorSessionRef.current) {
      clearStoredWorkLogEditorDraft(editorSessionRef.current);
    }
    replaceEditorSession({
      draft: workLogEditorDraftFromEntry(entry),
      userId: currentUser.id,
      workDate: entry.workDate,
    });
    setClassificationObservation(null);
    onChangeView("today");
  };

  const resetEditorDraft = () => {
    const currentSession = editorSessionRef.current;
    if (!currentSession || saving) return;
    if (currentSession.draft.editingEntryId) {
      startNewEntry();
      return;
    }
    clearStoredWorkLogEditorDraft(currentSession);
    replaceEditorSession({
      userId: currentSession.userId,
      workDate: currentSession.workDate,
    });
    setClassificationObservation(null);
  };

  const updateEditorDraft = (patch: WorkLogEditorDraftPatch) => {
    const currentSession = editorSessionRef.current;
    if (!currentSession || saving) return;
    commitEditorSession(
      applyWorkLogEditorSessionDraftPatch(currentSession, patch),
    );
  };

  const changeEditorWorkDate = (date: string) => {
    const currentSession = editorSessionRef.current;
    if (
      !currentUser?.id ||
      !currentSession ||
      saving ||
      !isDateOnlyString(date) ||
      date === currentSession.workDate
    ) {
      return;
    }
    const currentDraft = currentSession.draft;
    if (!currentDraft.editingEntryId) return;
    const moveResult = moveStoredWorkLogEditorDraft({
      draft: currentDraft,
      fromWorkDate: currentSession.workDate,
      toWorkDate: date,
      userId: currentUser.id,
    });
    if (moveResult === "targetOccupied") {
      setError(`${date} 已有未提交草稿，请先提交或清空该日期草稿。`);
      return;
    } else if (moveResult === "unavailable") {
      setError("本机草稿暂时无法迁移，但这条历史日志的填写日期已在编辑器中改变。");
    } else {
      setError("");
    }
    commitEditorSession(moveWorkLogEditorSession(currentSession, date));
    onChangeDate(date);
  };

  const editingEntryWorkDate = workLogEditorDraftEditingWorkDate(
    editorDraft,
    editorWorkDate,
  );
  const editingEntry = currentUser?.id && editorDraft.editingEntryId
    ? workLogDay(editingEntryWorkDate, currentUser.id)
        .snapshot()
        ?.entries.find((entry) => entry.id === editorDraft.editingEntryId) ?? null
    : null;
  const draftInput = canonicalWorkLogEditorDraft(editorDraft);
  const draftHasInput = Boolean(
    draftInput.categoryId ||
      draftInput.categoryName ||
      draftInput.objectiveId ||
      workLogBodyMarkdownHasUserContent(draftInput.bodyMarkdown),
  );
  const draftValidation = draftHasInput
    ? validateWorkLogEditorDraft(editorDraft, {
        allowCategories: canSelectWorkLogCategories,
        allowNewCategory: canManageWorkLogCategories,
        allowUncategorized: canSaveWithoutObjective,
      })
    : "";
  const editorBaselineKey = JSON.stringify(
    editingEntry
      ? {
          ...canonicalWorkLogEntryForEdit(editingEntry),
          workDate: editingEntry.workDate,
        }
      : {
          bodyMarkdown: workLogStatusUpdateTemplateMarkdown,
          categoryId: null,
          categoryName: null,
          objectiveId: null,
          remainingEstimatePercent: null,
          workDate: editorWorkDate,
        },
  );
  const draftKey = JSON.stringify({ ...draftInput, workDate: editorWorkDate });
  const hasChanges = draftKey !== editorBaselineKey;
  const saveDisabled =
    saving ||
    !editorSession ||
    !canWrite ||
    !draftHasInput ||
    Boolean(draftValidation) ||
    !hasChanges;
  const saveDisabledReason = saving
    ? "正在保存"
    : !canWrite
      ? "当前账号不能填写个人工作日志"
      : !draftHasInput
        ? "填写内容后可提交"
        : draftValidation
          ? draftValidation
          : !hasChanges
            ? editorDraft.editingEntryId
              ? "已保存，没有新的修改"
              : "没有可提交的内容"
            : "";

  const classificationOptions = buildWorkLogClassificationChoices(
    editorDraft,
    {
      allowCategories: canSelectWorkLogCategories,
      allowNewCategory: canManageWorkLogCategories,
      allowUncategorized: canSaveWithoutObjective,
    },
    categories,
  );
  const selectedCategory = editorDraft.categoryId
    ? categoryOptionsById.get(editorDraft.categoryId)
    : undefined;

  const saveEntry = async () => {
    const submittedSession = editorSessionRef.current;
    const capturedSession = getAuthSessionSnapshot();
    if (
      savingRef.current ||
      saveDisabled ||
      !submittedSession ||
      !capturedSession.userId ||
      capturedSession.userId !== submittedSession.userId
    ) {
      return;
    }
    const submittedDraft = submittedSession.draft;
    const submittedDraftInput = canonicalWorkLogEditorDraft(submittedDraft);
    const originalEditingWorkDateCandidate = submittedDraft.editingEntryId
      ? workLogEditorDraftEditingWorkDate(
          submittedDraft,
          editingEntry?.workDate ?? submittedSession.workDate,
        )
      : submittedSession.workDate;
    const originalEditingWorkDate = isDateOnlyString(
      originalEditingWorkDateCandidate,
    )
      ? originalEditingWorkDateCandidate
      : submittedSession.workDate;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      const requestedWorkDate = submittedSession.workDate;
      const classificationSuggestionForSave =
        classificationObservation?.bodyMarkdown === submittedDraft.bodyMarkdown
          ? classificationObservation.suggestion
          : null;
      const saveInput = {
        bodyMarkdown: submittedDraftInput.bodyMarkdown,
        issueId: submittedDraft.issueId === editingEntry?.issueId ? undefined : submittedDraft.issueId,
        categoryId: submittedDraftInput.categoryId,
        categoryName: submittedDraftInput.categoryName,
        classificationSuggestion: classificationSuggestionForSave,
        preserveExistingClassification:
          submittedDraft.editingEntryId &&
          workLogEditorDraftPreservesExistingClassification(submittedDraft)
            ? true
            : undefined,
        workDate: submittedDraft.editingEntryId ? requestedWorkDate : undefined,
      };
      const response = submittedDraft.editingEntryId
        ? await updateMyWorkLogEntry(submittedDraft.editingEntryId, saveInput)
        : await createMyWorkLogEntry(requestedWorkDate, saveInput);
      // Verify auth session identity/generation BEFORE any shared cache writeback or invalidation
      // (independent of the local editor draft revision check below).
      if (!isAuthSessionCurrent(capturedSession)) {
        return;
      }
      const savedEditingEntry = submittedDraft.editingEntryId
        ? response.entries.find(
            (entry) => entry.id === submittedDraft.editingEntryId,
          ) ?? null
        : null;
      const savedWorkDate = savedEditingEntry?.workDate ?? requestedWorkDate;
      if (
        submittedDraft.editingEntryId &&
        originalEditingWorkDate !== savedWorkDate
      ) {
        clearStoredWorkLogEditorDraft({
          userId: submittedSession.userId,
          workDate: originalEditingWorkDate,
        });
        const previousDay = workLogDay(
          originalEditingWorkDate,
          submittedSession.userId,
        );
        const previous = previousDay.snapshot();
        if (previous) {
          setWorkLogDaySnapshot(
            originalEditingWorkDate,
            {
              entries: previous.entries.filter(
                (entry) => entry.id !== submittedDraft.editingEntryId,
              ),
            },
            submittedSession.userId,
            capturedSession,
          );
        }
        invalidateWorkLogDay(
          originalEditingWorkDate,
          submittedSession.userId,
          capturedSession,
        );
      }
      if (
        !setWorkLogDaySnapshot(
          savedWorkDate,
          response,
          submittedSession.userId,
          capturedSession,
        )
      ) {
        return;
      }
      if (submittedDraftInput.categoryName) onRefreshOptions();
      const currentSession = editorSessionRef.current;
      if (currentSession?.revision === submittedSession.revision) {
        clearStoredWorkLogEditorDraft(submittedSession);
        if (savedEditingEntry) {
          replaceEditorSession({
            draft: workLogEditorDraftFromEntry(savedEditingEntry),
            userId: submittedSession.userId,
            workDate: savedEditingEntry.workDate,
          });
        } else {
          replaceEditorSession({
            userId: submittedSession.userId,
            workDate: savedWorkDate,
          });
        }
        setClassificationObservation(null);
      } else if (
        currentSession?.userId !== submittedSession.userId ||
        currentSession?.workDate !== submittedSession.workDate
      ) {
        clearStoredWorkLogEditorDraft(submittedSession);
      }
      onRefreshSummaries();
      void refreshWorkLogReminderState().catch(() => undefined);
      systemBroadcasts
        .filter(
          (broadcast) => broadcast.notificationKind === "worklog.reminder",
        )
        .forEach((broadcast) => dismissSystemBroadcast(broadcast.id));
      if (viewDate !== savedWorkDate) {
        onChangeDate(savedWorkDate);
      }
      notify(submittedDraft.editingEntryId ? "工作日志已更新" : "工作日志已提交");
    } catch (saveError) {
      if (!isAuthSessionCurrent(capturedSession)) {
        return;
      }
      setError(
        saveError instanceof Error ? saveError.message : "工作日志保存失败",
      );
    } finally {
      savingRef.current = false;
      if (mountedRef.current && isAuthSessionCurrent(capturedSession)) {
        setSaving(false);
      }
    }
  };

  const deleteEntry = async (entry: WorkLogEntry) => {
    const capturedSession = getAuthSessionSnapshot();
    if (
      saving ||
      !capturedSession.userId ||
      capturedSession.userId !== currentUser?.id
    ) {
      return;
    }
    const confirmed = await confirm({
      title: "删除工作日志",
      description: "删除这条工作日志？删除后不会影响目标、进度、验收或积分。",
      confirmLabel: "删除日志",
      tone: "danger",
    });
    if (!confirmed || !isAuthSessionCurrent(capturedSession)) return;
    setDeletingEntryId(entry.id);
    setError("");
    try {
      const response = await deleteMyWorkLogEntry(entry.id);
      if (!isAuthSessionCurrent(capturedSession)) {
        return;
      }
      if (
        !setWorkLogDaySnapshot(
          entry.workDate,
          response,
          capturedSession.userId,
          capturedSession,
        )
      ) {
        return;
      }
      const currentSession = editorSessionRef.current;
      if (currentSession?.draft.editingEntryId === entry.id) {
        clearStoredWorkLogEditorDraft(currentSession);
        replaceEditorSession({
          userId: currentSession.userId,
          workDate: currentSession.workDate,
        });
        setClassificationObservation(null);
      }
      onRefreshSummaries();
      void refreshWorkLogReminderState().catch(() => undefined);
      notify("工作日志已删除");
    } catch (deleteError) {
      if (!isAuthSessionCurrent(capturedSession)) {
        return;
      }
      setError(
        deleteError instanceof Error ? deleteError.message : "工作日志删除失败",
      );
    } finally {
      if (mountedRef.current && isAuthSessionCurrent(capturedSession)) {
        setDeletingEntryId(null);
      }
    }
  };

  const applyClassificationSuggestion = (
    suggestion: WorkLogClassificationSuggestion,
  ) => {
    updateEditorDraft(workLogDraftPatchFromSuggestion(suggestion));
  };

  const refreshWorkLogResources = useCallback(() => {
    setWorkLogResourceRevision((value) => value + 1);
  }, []);

  return {
    applyClassificationSuggestion,
    canManageWorkLogCategories,
    canWrite,
    changeEditorWorkDate,
    classificationOptions,
    classificationSuggestion,
    classificationSuggestionLoading,
    combinedError,
    deleteEntry,
    deletingEntryId,
    draftValidation,
    editExistingEntry,
    editingEntry,
    editorDraft,
    editorSession,
    editorWorkDate,
    hasChanges,
    refreshWorkLogResources,
    resetEditorDraft,
    saveDisabled,
    saveDisabledReason,
    saveEntry,
    saving,
    selectedCategory,
    startNewEntry,
    updateEditorDraft,
    workLogResourceRevision,
  };
}
