import { useEffect, useMemo, useRef, useState } from "react";
import {
  buildContributionReviewMatrix,
  contributionReviewMatrixInputsFromAllocations,
  contributionReviewMatrixInputsFromDraftAllocations,
  contributionReviewMatrixToDraftAllocations,
  contributionReviewMatrixToPercentAllocations,
  normalizeContributionReviewMatrixInputs,
  type ContributionReviewMatrixInputs,
  type ContributionReviewMatrixSummary,
} from "../challenge/model/contributionReviewMatrix";
import {
  fetchMyLocalSettlementReview,
  saveLocalSettlementReviewDraft,
  type LocalSettlementDraft,
  type LocalSettlementReview,
} from "../../services/localSettlementClient";
import type { SubmitContributionReviewInput } from "../../state/orfProviderObjectiveActions";
import type { ObjectiveSettlementEventKind, Result } from "../../types/orf";
import {
  contributionTargetsDisplaySignature,
  contributionTargetsIdentityKey,
  peerEvaluationEditContextKey,
} from "./shared";
import type {
  ContributionAllocationTarget,
  ContributionReviewFormSnapshot,
  ContributionReviewFormSource,
  ContributionReviewMode,
} from "./types";

function contributionReviewDraftFromLatestSubmission(input: {
  objectiveTitle: string;
  results: Result[];
  review: LocalSettlementReview;
  targets: ContributionAllocationTarget[];
}): ContributionReviewFormSnapshot | null {
  if (input.review.status === "abstained") {
    return {
      abstentionReason: input.review.abstentionReason,
      matrixInputs: normalizeContributionReviewMatrixInputs({
        current: {},
        objectiveTitle: input.objectiveTitle,
        results: input.results,
        targets: input.targets,
      }),
      peerReviewMode: "abstain",
      updatedAt: input.review.submittedAt,
    };
  }

  return {
    abstentionReason: "",
    matrixInputs: normalizeContributionReviewMatrixInputs({
      current: contributionReviewMatrixInputsFromAllocations(
        input.review.allocations,
        input.targets,
      ),
      objectiveTitle: input.objectiveTitle,
      results: input.results,
      targets: input.targets,
    }),
    peerReviewMode: "score",
    updatedAt: input.review.submittedAt,
  };
}

function contributionReviewDraftFromServerDraft(input: {
  draft: LocalSettlementDraft;
  objectiveTitle: string;
  results: Result[];
  targets: ContributionAllocationTarget[];
}): ContributionReviewFormSnapshot {
  if (input.draft.status === "abstained") {
    return {
      abstentionReason: input.draft.abstentionReason,
      matrixInputs: normalizeContributionReviewMatrixInputs({
        current: {},
        objectiveTitle: input.objectiveTitle,
        results: input.results,
        targets: input.targets,
      }),
      peerReviewMode: "abstain",
      updatedAt: input.draft.updatedAt,
    };
  }

  return {
    abstentionReason: "",
    matrixInputs: normalizeContributionReviewMatrixInputs({
      current: contributionReviewMatrixInputsFromDraftAllocations(
        input.draft.allocations ?? [],
        input.targets,
      ),
      objectiveTitle: input.objectiveTitle,
      results: input.results,
      targets: input.targets,
    }),
    peerReviewMode: "score",
    updatedAt: input.draft.updatedAt,
  };
}

function emptyContributionReviewDraft(input: {
  objectiveTitle: string;
  results: Result[];
  targets: ContributionAllocationTarget[];
  updatedAt: string;
}): ContributionReviewFormSnapshot {
  return {
    abstentionReason: "",
    matrixInputs: normalizeContributionReviewMatrixInputs({
      current: {},
      objectiveTitle: input.objectiveTitle,
      results: input.results,
      targets: input.targets,
    }),
    peerReviewMode: "score",
    updatedAt: input.updatedAt,
  };
}

export interface UsePeerEvaluationStateParams {
  canPeerReview: boolean;
  objectiveId: string;
  objectiveTitle: string;
  results: Result[];
  settlementEventKind?: ObjectiveSettlementEventKind | null;
  targets: ContributionAllocationTarget[];
  onSubmitted: () => void;
  submitContributionReview: (
    objectiveId: string,
    input: SubmitContributionReviewInput,
  ) => Promise<boolean>;
}

export interface PeerEvaluationState {
  abstentionReason: string;
  canEditForm: boolean;
  draftSaveError: string;
  error: string;
  formSource: ContributionReviewFormSource;
  latestDraft: LocalSettlementDraft | null;
  latestReview: LocalSettlementReview | null;
  loadError: string;
  loadingLatest: boolean;
  matrixSummary: ContributionReviewMatrixSummary;
  peerReviewMode: ContributionReviewMode;
  submitLabel: string;
  submitting: boolean;
  selectMode: (mode: ContributionReviewMode) => void;
  submit: () => Promise<void>;
  updateAbstentionReason: (value: string) => void;
  updateMatrixInput: (rowId: string, targetKey: string, value: string) => void;
}

export function usePeerEvaluationState({
  canPeerReview,
  objectiveId,
  objectiveTitle,
  results,
  settlementEventKind = null,
  targets,
  onSubmitted,
  submitContributionReview,
}: UsePeerEvaluationStateParams): PeerEvaluationState {
  const [contributionMatrixInputs, setContributionMatrixInputs] =
    useState<ContributionReviewMatrixInputs>({});
  const [peerReviewMode, setPeerReviewMode] =
    useState<ContributionReviewMode>("score");
  const [abstentionReason, setAbstentionReason] = useState("");
  const [formSource, setFormSource] =
    useState<ContributionReviewFormSource>("empty");
  const [latestDraft, setLatestDraft] = useState<LocalSettlementDraft | null>(
    null,
  );
  const [latestReview, setLatestReview] =
    useState<LocalSettlementReview | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loadingLatest, setLoadingLatest] = useState(false);
  const [draftSaveError, setDraftSaveError] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const participantsKey = contributionTargetsIdentityKey(targets);
  const targetsDisplaySignature = contributionTargetsDisplaySignature(targets);
  const targetsRef = useRef(targets);
  targetsRef.current = targets;
  const resultsRef = useRef(results);
  resultsRef.current = results;
  const objectiveTitleRef = useRef(objectiveTitle);
  objectiveTitleRef.current = objectiveTitle;

  const stableTargets = useMemo(
    () => targetsRef.current,
    // Keep stable reference unless participant IDs or display names actually change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetsDisplaySignature],
  );

  const usesLocalContributionSettlement = stableTargets.length > 1;
  const canLoadMyContributionReview = Boolean(
    canPeerReview && objectiveId && usesLocalContributionSettlement,
  );
  const editContextKey = peerEvaluationEditContextKey({
    canLoad: canLoadMyContributionReview,
    objectiveId,
    participantsKey,
    settlementEventKind,
  });

  const matrixSummary = useMemo(
    () =>
      buildContributionReviewMatrix({
        inputs: contributionMatrixInputs,
        objectiveTitle: objectiveTitle || "目标整体",
        results: [],
        targets: stableTargets,
      }),
    [contributionMatrixInputs, objectiveTitle, stableTargets],
  );

  const draftAllocations = useMemo(
    () => contributionReviewMatrixToDraftAllocations(matrixSummary),
    [matrixSummary],
  );
  const draftAllocationsRef = useRef(draftAllocations);
  draftAllocationsRef.current = draftAllocations;
  const draftPayloadSignature =
    peerReviewMode === "abstain"
      ? `abstain\u001f${abstentionReason}`
      : `score\u001f${draftAllocations
          .map((item) => `${item.memberUserId}\u001e${item.input}`)
          .join("\u001f")}`;

  const hasSubmittedReview = latestReview !== null;
  const isLoadingLatest = canLoadMyContributionReview && loadingLatest;
  const isLatestLoadBlocked = canLoadMyContributionReview && Boolean(loadError);
  const canEditForm =
    usesLocalContributionSettlement && !isLoadingLatest && !isLatestLoadBlocked;

  const submitLabel =
    peerReviewMode === "abstain"
      ? hasSubmittedReview
        ? "更新弃权说明"
        : "提交弃权说明"
      : hasSubmittedReview
        ? "更新匿名互评"
        : "提交匿名互评";

  useEffect(() => {
    const activeTargets = targetsRef.current;
    const activeResults = resultsRef.current;
    const activeObjectiveTitle = objectiveTitleRef.current;

    if (!canLoadMyContributionReview || !objectiveId) {
      setLatestDraft(null);
      setLatestReview(null);
      setLoadError("");
      setDraftSaveError("");
      setLoadingLatest(false);
      setContributionMatrixInputs(
        objectiveId
          ? normalizeContributionReviewMatrixInputs({
              current: {},
              objectiveTitle: activeObjectiveTitle,
              results: activeResults,
              targets: activeTargets,
            })
          : {},
      );
      setPeerReviewMode("score");
      setAbstentionReason("");
      setFormSource("empty");
      return;
    }

    let cancelled = false;
    setLatestDraft(null);
    setLatestReview(null);
    setLoadError("");
    setDraftSaveError("");
    setLoadingLatest(true);
    void fetchMyLocalSettlementReview({ objectiveId })
      .then((result) => {
        if (cancelled) return;
        const resolvedTargets = targetsRef.current;
        const resolvedResults = resultsRef.current;
        const resolvedObjectiveTitle = objectiveTitleRef.current;
        const draft = result.draft
          ? contributionReviewDraftFromServerDraft({
              draft: result.draft,
              objectiveTitle: resolvedObjectiveTitle,
              results: resolvedResults,
              targets: resolvedTargets,
            })
          : result.review
            ? contributionReviewDraftFromLatestSubmission({
                objectiveTitle: resolvedObjectiveTitle,
                results: resolvedResults,
                review: result.review,
                targets: resolvedTargets,
              }) ??
              emptyContributionReviewDraft({
                objectiveTitle: resolvedObjectiveTitle,
                results: resolvedResults,
                targets: resolvedTargets,
                updatedAt: result.review.submittedAt,
              })
            : emptyContributionReviewDraft({
                objectiveTitle: resolvedObjectiveTitle,
                results: resolvedResults,
                targets: resolvedTargets,
                updatedAt: new Date().toISOString(),
              });

        setLatestDraft(result.draft);
        setLatestReview(result.review);
        setContributionMatrixInputs(draft.matrixInputs);
        setPeerReviewMode(draft.peerReviewMode);
        setAbstentionReason(draft.abstentionReason);
        setFormSource(
          result.draft
            ? "serverDraft"
            : result.review
              ? "submittedReview"
              : "empty",
        );
        setDraftSaveError("");
      })
      .catch((reviewError) => {
        if (cancelled) return;
        setLatestDraft(null);
        setLatestReview(null);
        setLoadError(
          reviewError instanceof Error
            ? reviewError.message
            : "服务器最新匿名互评读取失败",
        );
      })
      .finally(() => {
        if (!cancelled) setLoadingLatest(false);
      });

    return () => {
      cancelled = true;
    };
  }, [canLoadMyContributionReview, editContextKey, objectiveId]);

  useEffect(() => {
    if (
      !canLoadMyContributionReview ||
      !objectiveId ||
      !canEditForm ||
      formSource !== "editing" ||
      submitting
    ) {
      return;
    }

    let cancelled = false;
    const timeout = window.setTimeout(() => {
      const draftRequest =
        peerReviewMode === "abstain"
          ? saveLocalSettlementReviewDraft({
              abstentionReason,
              kind: "abstain",
              objectiveId,
            })
          : saveLocalSettlementReviewDraft({
              kind: "score",
              allocations: draftAllocationsRef.current,
              objectiveId,
            });

      void draftRequest
        .then((result) => {
          if (cancelled) return;
          setLatestDraft(result.draft);
          setDraftSaveError("");
        })
        .catch((draftError) => {
          if (cancelled) return;
          setDraftSaveError(
            draftError instanceof Error
              ? draftError.message
              : "匿名互评草稿自动保存失败",
          );
        });
    }, 600);

    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [
    abstentionReason,
    canEditForm,
    canLoadMyContributionReview,
    draftPayloadSignature,
    editContextKey,
    formSource,
    objectiveId,
    peerReviewMode,
    submitting,
  ]);

  const selectMode = (mode: ContributionReviewMode) => {
    setFormSource("editing");
    setPeerReviewMode(mode);
    if (error) setError("");
  };

  const updateMatrixInput = (
    rowId: string,
    targetKey: string,
    value: string,
  ) => {
    setFormSource("editing");
    setContributionMatrixInputs((current) => ({
      ...current,
      [rowId]: {
        ...(current[rowId] ?? {}),
        [targetKey]: value,
      },
    }));
    if (error) setError("");
  };

  const updateAbstentionReason = (value: string) => {
    setFormSource("editing");
    setAbstentionReason(value);
    if (error) setError("");
  };

  const submit = async () => {
    if (submitting) return;
    if (!usesLocalContributionSettlement) {
      setError("单人目标无需提交匿名互评");
      return;
    }
    if (!canPeerReview) {
      setError("目标已验收后，挑战者才能提交匿名互评");
      return;
    }
    if (!canEditForm) {
      setError("正在确认服务器最新匿名互评，读取完成后才能继续提交");
      return;
    }
    if (peerReviewMode === "abstain") {
      const note = abstentionReason.trim();
      if (!note) {
        setError("请简述你做了什么，以及为什么弃权");
        return;
      }

      setSubmitting(true);
      try {
        const ok = await submitContributionReview(objectiveId, {
          abstentionReason: note,
          kind: "abstain",
        });
        if (ok) onSubmitted();
      } finally {
        setSubmitting(false);
      }
      return;
    }

    const result = contributionReviewMatrixToPercentAllocations(matrixSummary);
    if (result.status === "invalid") {
      setError(result.error);
      return;
    }

    setSubmitting(true);
    try {
      const ok = await submitContributionReview(objectiveId, {
        allocations: result.allocations,
        kind: "score",
      });
      if (ok) onSubmitted();
    } finally {
      setSubmitting(false);
    }
  };

  return {
    abstentionReason,
    canEditForm,
    draftSaveError,
    error,
    formSource,
    latestDraft,
    latestReview,
    loadError,
    loadingLatest,
    matrixSummary,
    peerReviewMode,
    submitLabel,
    submitting,
    selectMode,
    submit,
    updateAbstentionReason,
    updateMatrixInput,
  };
}
