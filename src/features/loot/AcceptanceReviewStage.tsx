import { useEffect, useMemo, useState } from "react";
import { SelectMenu } from "../../components/SelectMenu";
import { Button, Card, Field } from "../../components/ui";
import { resultDetailText } from "../../domain/orfResultDetails";
import {
  acceptedResultForClaim,
  objectiveAcceptedResultFromReviews,
} from "../../domain/orfSettlement";
import type { ReviewObjectiveLootInput } from "../../state/orfProviderObjectiveActions";
import type {
  LootResultClaim,
  ObjectiveLoot,
  Result,
  ResultAcceptedResult,
} from "../../types/orf";
import { LinkifiedText } from "./LootSharedViews";
import {
  formatSummaryTime,
  lootClaimBadgeClass,
  lootClaimLabel,
  objectiveReviewResultPresentation,
  resultReviewOptions,
} from "./shared";

export type AcceptanceReviewStageProps = {
  canReview: boolean;
  latestLoot: ObjectiveLoot;
  objectiveId: string;
  onCancel: () => void;
  onReviewed: () => void;
  results: Result[];
  reviewObjectiveLoot: (
    objectiveId: string,
    input: ReviewObjectiveLootInput,
  ) => Promise<boolean>;
};

export function AcceptanceReviewStage({
  canReview,
  latestLoot,
  objectiveId,
  onCancel,
  onReviewed,
  results,
  reviewObjectiveLoot,
}: AcceptanceReviewStageProps) {
  const [resultReviews, setResultReviews] = useState<
    Record<string, ResultAcceptedResult>
  >({});
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setResultReviews((current) => {
      if (!latestLoot) return current;
      const claimByResultId = new Map(
        latestLoot.resultClaims.map((claim) => [claim.resultId, claim.claim]),
      );
      const next: typeof current = {};
      for (const result of results) {
        next[result.id] =
          current[result.id] ??
          acceptedResultForClaim(claimByResultId.get(result.id));
      }
      return next;
    });
  }, [latestLoot, results]);

  const reviewedResultValues = useMemo(() => {
    const claimByResultId = new Map(
      (latestLoot?.resultClaims ?? []).map((claim) => [
        claim.resultId,
        claim.claim,
      ]),
    );
    return results.map(
      (result) =>
        resultReviews[result.id] ??
        acceptedResultForClaim(claimByResultId.get(result.id)),
    );
  }, [latestLoot?.resultClaims, resultReviews, results]);

  const objectiveReviewResult =
    objectiveAcceptedResultFromReviews(reviewedResultValues);
  const objectiveReviewPresentation = objectiveReviewResultPresentation(
    objectiveReviewResult,
  );

  const review = async () => {
    if (submitting) return;
    if (!canReview || !latestLoot) {
      setError("只有指挥官能验收已提交的战利品");
      return;
    }

    setSubmitting(true);
    try {
      const ok = await reviewObjectiveLoot(objectiveId, {
        lootId: latestLoot.id,
        reason: reason.trim() || undefined,
        resultReviews: results.map((result, index) => ({
          resultId: result.id,
          acceptedResult: reviewedResultValues[index] ?? "failed",
        })),
      });
      if (ok) onReviewed();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card className="orf-loot-review-card orf-card-padding">
      <form
        className="orf-loot-review-form"
        onSubmit={(event) => {
          event.preventDefault();
          void review();
        }}
      >
        {latestLoot && <LootSubmissionReviewPanel loot={latestLoot} />}
        <div className="orf-loot-section">
          <div className="orf-loot-section-heading">
            <div>
              <div className="orf-loot-panel-title orf-text-primary">
                指标验收
              </div>
              <div className="orf-loot-panel-subtitle orf-text-secondary">
                按挑战者提交的证据确认每个指标结论。
              </div>
            </div>
          </div>
          <ResultReviewTable
            lootClaims={latestLoot?.resultClaims ?? []}
            results={results}
            values={resultReviews}
            onChange={(resultId, value) => {
              setResultReviews((items) => ({
                ...items,
                [resultId]: value,
              }));
              if (error) setError("");
            }}
          />
        </div>
        <div className="orf-loot-panel orf-loot-result-summary">
          <div className="orf-loot-card-heading orf-text-primary">
            {objectiveReviewPresentation.title}
          </div>
          <div className="orf-text-secondary">
            {objectiveReviewPresentation.description}
          </div>
        </div>
        <Field label="验收说明">
          <textarea
            className="orf-input orf-loot-textarea orf-loot-textarea-md"
            placeholder={objectiveReviewPresentation.reasonPlaceholder}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          />
        </Field>
        {error && <div className="orf-loot-error orf-danger-text">{error}</div>}
        <div className="orf-loot-form-actions">
          <Button type="button" variant="secondary" onClick={onCancel}>
            取消
          </Button>
          <Button type="submit" disabled={submitting}>
            {objectiveReviewPresentation.submitLabel}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function LootSubmissionReviewPanel({ loot }: { loot: ObjectiveLoot }) {
  return (
    <div className="orf-loot-panel orf-loot-submission-review">
      <div className="orf-loot-panel-heading">
        <div>
          <div className="orf-loot-panel-title orf-text-primary">提交内容</div>
          <div className="orf-loot-panel-subtitle orf-text-secondary">
            {loot.submittedBy} · {formatSummaryTime(loot.submittedAt)}
          </div>
        </div>
      </div>
      <div className="orf-loot-submission-block">
        <div className="orf-loot-submission-label">完成说明</div>
        <div className="orf-loot-submission-text">
          <LinkifiedText text={loot.body} />
        </div>
      </div>
      {(loot.selfTestReportBody || loot.selfTestReportUrl) && (
        <div className="orf-loot-submission-block">
          <div className="orf-loot-submission-label">自测报告</div>
          {loot.selfTestReportBody && (
            <div className="orf-loot-submission-text">
              <LinkifiedText text={loot.selfTestReportBody} />
            </div>
          )}
          {loot.selfTestReportUrl && (
            <a
              className="orf-loot-link"
              href={loot.selfTestReportUrl}
              rel="noreferrer"
              target="_blank"
            >
              {loot.selfTestReportUrl}
            </a>
          )}
        </div>
      )}
    </div>
  );
}

function ResultReviewTable({
  lootClaims,
  results,
  values,
  onChange,
}: {
  lootClaims: LootResultClaim[];
  results: Result[];
  values: Record<string, ResultAcceptedResult>;
  onChange: (resultId: string, value: ResultAcceptedResult) => void;
}) {
  if (results.length === 0) {
    return (
      <div className="orf-loot-detail-box orf-text-secondary">
        这个目标没有可验收的指标。
      </div>
    );
  }

  const claimByResultId = new Map(
    lootClaims.map((claim) => [claim.resultId, claim]),
  );

  return (
    <div className="orf-loot-table-wrap">
      <table className="orf-loot-table orf-loot-result-review-table">
        <thead className="orf-surface-muted orf-text-secondary">
          <tr>
            <th>指标</th>
            <th>完成声明与证据</th>
            <th>结论</th>
          </tr>
        </thead>
        <tbody>
          {results.map((result) => {
            const claim = claimByResultId.get(result.id);
            const currentValue =
              values[result.id] ?? acceptedResultForClaim(claim?.claim);
            const detail = resultDetailText(result);
            return (
              <tr className="orf-loot-mobile-kv-card" key={result.id}>
                <td>
                  <div className="orf-loot-result-title">{result.title}</div>
                  {detail && (
                    <div className="orf-loot-result-detail">{detail}</div>
                  )}
                </td>
                <td>
                  <div className="orf-loot-claim-cell">
                    <span className={lootClaimBadgeClass(claim?.claim)}>
                      {claim ? lootClaimLabel(claim.claim) : "未完成"}
                    </span>
                    {claim?.evidenceText ? (
                      <div className="orf-loot-claim-evidence">
                        <LinkifiedText text={claim.evidenceText} />
                      </div>
                    ) : (
                      <div className="orf-loot-claim-evidence orf-text-muted">
                        -
                      </div>
                    )}
                  </div>
                </td>
                <td data-label="验收结论">
                  <SelectMenu
                    ariaLabel={`${result.title} 验收结论`}
                    className="orf-loot-select orf-loot-table-select"
                    onChange={(value) => onChange(result.id, value)}
                    options={resultReviewOptions}
                    value={currentValue}
                    variant="filter"
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
