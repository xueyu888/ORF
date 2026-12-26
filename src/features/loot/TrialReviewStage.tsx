import { useState } from "react";
import { SelectMenu } from "../../components/SelectMenu";
import { Button, Card, Field } from "../../components/ui";
import { objectiveTrialReviewStatusLabel } from "../../domain/orfTrialReview";
import type {
  ObjectiveTrialReview,
  ObjectiveTrialReviewStatus,
  Result,
} from "../../types/orf";
import { SubmittedMetricClaimsList } from "./LootSharedViews";
import { trialDecisionOptions } from "./shared";
import type { TrialReviewStageProps } from "./types";

export function TrialReviewSummaryCard({
  latestTrialReview,
  results,
}: {
  latestTrialReview: ObjectiveTrialReview;
  results: Result[];
}) {
  return (
    <Card className="orf-card-padding">
      <div className="orf-loot-card-stack">
        <div className="orf-loot-trial-header">
          <div className="orf-loot-card-heading orf-text-primary">试验收</div>
          <span className="orf-status-tag orf-surface-muted orf-loot-inline-tag orf-text-secondary">
            {objectiveTrialReviewStatusLabel(latestTrialReview.status)}
          </span>
        </div>
        <div className="orf-loot-prewrap orf-text-secondary">
          {latestTrialReview.body}
        </div>
        <SubmittedMetricClaimsList
          claims={latestTrialReview.resultClaims}
          results={results}
        />
        {latestTrialReview.selfTestReportBody && (
          <div className="orf-loot-detail-box orf-text-secondary">
            {latestTrialReview.selfTestReportBody}
          </div>
        )}
        {latestTrialReview.commanderFeedback && (
          <div className="orf-loot-detail-box orf-surface-muted orf-text-secondary">
            {latestTrialReview.commanderFeedback}
          </div>
        )}
      </div>
    </Card>
  );
}

export function TrialReviewStage({
  canReviewTrial,
  latestTrialReview,
  objectiveId,
  onCancel,
  onSubmitted,
  reviewObjectiveTrialReview,
}: TrialReviewStageProps) {
  const [trialDecision, setTrialDecision] =
    useState<Exclude<ObjectiveTrialReviewStatus, "requested">>("approved");
  const [trialFeedback, setTrialFeedback] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const respondTrialReview = async () => {
    if (submitting) return;
    if (!canReviewTrial || !latestTrialReview) {
      setError("只有指挥官能处理待反馈的试验收");
      return;
    }
    const feedback = trialFeedback.trim();
    if (!feedback) {
      setError("请填写试验收反馈");
      return;
    }

    setSubmitting(true);
    try {
      const ok = await reviewObjectiveTrialReview(
        objectiveId,
        latestTrialReview.id,
        {
          status: trialDecision,
          commanderFeedback: feedback,
        },
      );
      if (ok) onSubmitted();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card className="orf-card-padding">
      <form
        className="orf-loot-form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void respondTrialReview();
        }}
      >
        <Field label="试验收结论">
          <SelectMenu
            ariaLabel="试验收结论"
            className="orf-loot-select"
            onChange={(value) => setTrialDecision(value)}
            options={trialDecisionOptions}
            value={trialDecision}
            variant="filter"
          />
        </Field>
        <Field label="反馈说明">
          <textarea
            className="orf-input orf-loot-textarea orf-loot-textarea-md"
            placeholder="说明哪些指标已达标，哪些证据或交付物还需要补充"
            value={trialFeedback}
            onChange={(event) => {
              setTrialFeedback(event.target.value);
              if (error) setError("");
            }}
          />
        </Field>
        {error && <div className="orf-loot-error orf-danger-text">{error}</div>}
        <div className="orf-loot-form-actions">
          <Button type="button" variant="secondary" onClick={onCancel}>
            取消
          </Button>
          <Button type="submit" disabled={submitting}>
            提交反馈
          </Button>
        </div>
      </form>
    </Card>
  );
}
