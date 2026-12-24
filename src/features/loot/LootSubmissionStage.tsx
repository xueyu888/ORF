import { CheckCircle2, Circle, ClipboardCheck, Send, XCircle } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Card, Field } from "../../components/ui";
import {
  buildLootMetricClaims,
  defaultLootMetricClaimDraft,
  firstLootMetricClaimMissingEvidence,
  reconcileLootMetricClaimDrafts,
  summarizeLootMetricChecklist,
  type LootMetricClaimDrafts,
} from "../../domain/lootMetricChecklist";
import type {
  LootResultClaim,
  LootResultClaimStatus,
  Result,
} from "../../types/orf";
import { ResultDetailsSummary } from "./LootSharedViews";
import { lootClaimBadgeClass, lootClaimLabel } from "./shared";
import type { LootSubmissionStageProps } from "./types";

export function LootSubmissionStage({
  authorName,
  canRequestTrial,
  canSubmit,
  objectiveId,
  results,
  onCancel,
  onSubmitted,
  submitLoot,
  submitObjectiveTrialReview,
}: LootSubmissionStageProps) {
  const [body, setBody] = useState("");
  const [selfTestReportBody, setSelfTestReportBody] = useState("");
  const [claims, setClaims] = useState<LootMetricClaimDrafts>(() =>
    reconcileLootMetricClaimDrafts(results, {}),
  );
  const [error, setError] = useState("");
  const [submittingAction, setSubmittingAction] = useState<
    "loot" | "trialReview" | null
  >(null);

  useEffect(() => {
    setClaims((current) => reconcileLootMetricClaimDrafts(results, current));
  }, [results]);

  const buildLootSubmission = (): {
    body: string;
    resultClaims: LootResultClaim[];
  } | null => {
    const value = body.trim();
    if (!value) {
      setError("请填写完成说明");
      return null;
    }
    if (results.length === 0) {
      setError("这个目标没有可验收的指标");
      return null;
    }

    const resultClaims = buildLootMetricClaims(results, claims);
    const missingEvidence = firstLootMetricClaimMissingEvidence(resultClaims);
    if (missingEvidence) {
      setError("请填写每个已勾选完成或证伪指标的证据、数据或链接");
      return null;
    }

    return { body: value, resultClaims };
  };

  const submit = async () => {
    if (submittingAction) return;
    if (!canSubmit) {
      setError("目标冻结后，挑战者才能提交战利品");
      return;
    }
    const submission = buildLootSubmission();
    if (!submission) return;

    setSubmittingAction("loot");
    try {
      const ok = await submitLoot({
        objectiveId,
        body: submission.body,
        author: authorName,
        selfTestReportBody: selfTestReportBody.trim() || null,
        resultClaims: submission.resultClaims,
      });
      if (ok) onSubmitted();
    } finally {
      setSubmittingAction(null);
    }
  };

  const requestTrialReview = async () => {
    if (submittingAction) return;
    if (!canRequestTrial) {
      setError("冻结阶段的挑战者只能发起一次试验收");
      return;
    }
    const submission = buildLootSubmission();
    if (!submission) return;

    setSubmittingAction("trialReview");
    try {
      const ok = await submitObjectiveTrialReview({
        objectiveId,
        body: submission.body,
        author: authorName,
        selfTestReportBody: selfTestReportBody.trim() || null,
        resultClaims: submission.resultClaims,
      });
      if (ok) onSubmitted();
    } finally {
      setSubmittingAction(null);
    }
  };

  return (
    <Card className="orf-card-padding">
      <form
        className="orf-loot-form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Field label="完成说明">
          <textarea
            className="orf-input orf-loot-textarea orf-loot-textarea-xl"
            value={body}
            onChange={(event) => {
              setBody(event.target.value);
              if (error) setError("");
            }}
            autoFocus
          />
        </Field>
        <MetricClaimChecklist
          claims={claims}
          results={results}
          onClaimChange={(resultId, claim) => {
            setClaims((items) => ({
              ...items,
              [resultId]: {
                ...(items[resultId] ?? defaultLootMetricClaimDraft()),
                claim,
              },
            }));
            if (error) setError("");
          }}
          onEvidenceChange={(resultId, evidenceText) => {
            setClaims((items) => ({
              ...items,
              [resultId]: {
                ...(items[resultId] ?? defaultLootMetricClaimDraft()),
                evidenceText,
              },
            }));
            if (error) setError("");
          }}
        />
        <Field label="自测报告">
          <textarea
            className="orf-input orf-loot-textarea orf-loot-textarea-md"
            placeholder="记录自测覆盖、复核结论或风险说明"
            value={selfTestReportBody}
            onChange={(event) => setSelfTestReportBody(event.target.value)}
          />
        </Field>
        {error && <div className="orf-loot-error orf-danger-text">{error}</div>}
        <div className="orf-loot-form-actions">
          <Button type="button" variant="secondary" onClick={onCancel}>
            取消
          </Button>
          {canRequestTrial && (
            <Button
              type="button"
              variant="secondary"
              disabled={submittingAction === "trialReview"}
              onClick={() => void requestTrialReview()}
            >
              <ClipboardCheck className="h-4 w-4" />
              提交试验收
            </Button>
          )}
          <Button
            type="submit"
            disabled={!canSubmit || submittingAction === "loot"}
          >
            <Send className="h-4 w-4" />
            正式提交
          </Button>
        </div>
      </form>
    </Card>
  );
}

function MetricClaimChecklist({
  claims,
  results,
  onClaimChange,
  onEvidenceChange,
}: {
  claims: LootMetricClaimDrafts;
  results: Result[];
  onClaimChange: (resultId: string, claim: LootResultClaimStatus) => void;
  onEvidenceChange: (resultId: string, evidenceText: string) => void;
}) {
  const summary = summarizeLootMetricChecklist(results, claims);

  if (results.length === 0) {
    return (
      <div className="orf-loot-detail-box orf-text-secondary">
        这个目标没有可验收的指标。
      </div>
    );
  }

  return (
    <div className="orf-loot-metric-checklist">
      <div className="orf-loot-metric-checklist-header">
        <div>
          <div className="orf-loot-panel-title orf-text-primary">
            指标完成清单
          </div>
          <div className="orf-loot-panel-subtitle orf-text-secondary">
            {summary.falsified > 0
              ? `已勾选完成 ${summary.completed} 项，证伪 ${summary.falsified} 项`
              : `已勾选完成 ${summary.completed} / ${summary.total}`}
          </div>
        </div>
        <span className="orf-loot-total-pill">剩余 {summary.notClaimed}</span>
      </div>
      <div className="orf-loot-metric-items">
        {results.map((result) => {
          const draft = claims[result.id] ?? defaultLootMetricClaimDraft();
          const isCompleted = draft.claim === "completed";
          const isFalsified = draft.claim === "falsified";
          return (
            <div
              className="orf-loot-metric-card"
              data-claim={draft.claim}
              key={result.id}
            >
              <div className="orf-loot-metric-main">
                <button
                  aria-label={`${result.title} 标记为完成`}
                  aria-pressed={isCompleted}
                  className="orf-loot-metric-check-button"
                  data-active={isCompleted ? "true" : "false"}
                  onClick={() =>
                    onClaimChange(
                      result.id,
                      isCompleted ? "notClaimed" : "completed",
                    )
                  }
                  type="button"
                >
                  {isCompleted ? (
                    <CheckCircle2 className="h-5 w-5" />
                  ) : (
                    <Circle className="h-5 w-5" />
                  )}
                </button>
                <div className="orf-loot-metric-content">
                  <div className="orf-loot-metric-title-row">
                    <div className="orf-loot-result-title">{result.title}</div>
                    <span className={lootClaimBadgeClass(draft.claim)}>
                      {lootClaimLabel(draft.claim)}
                    </span>
                  </div>
                  <ResultDetailsSummary result={result} />
                </div>
              </div>
              <div className="orf-loot-metric-actions">
                <button
                  aria-pressed={isFalsified}
                  className="orf-loot-metric-status-action"
                  onClick={() =>
                    onClaimChange(
                      result.id,
                      isFalsified ? "notClaimed" : "falsified",
                    )
                  }
                  type="button"
                >
                  <XCircle className="h-4 w-4" />
                  有效证伪
                </button>
              </div>
              {draft.claim !== "notClaimed" && (
                <label className="orf-loot-metric-evidence">
                  <span className="orf-loot-metric-evidence-label">
                    {isFalsified ? "证伪证据" : "完成证据"}
                  </span>
                  <textarea
                    className="orf-input orf-loot-textarea orf-loot-textarea-sm"
                    placeholder="证据、数据或链接"
                    value={draft.evidenceText}
                    onChange={(event) =>
                      onEvidenceChange(result.id, event.target.value)
                    }
                  />
                </label>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
