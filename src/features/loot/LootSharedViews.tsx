import { ClipboardCheck } from "lucide-react";
import type { ReactNode } from "react";
import { Card } from "../../components/ui";
import { resultDetailText } from "../../domain/orfResultDetails";
import type {
  LootResultClaim,
  ObjectiveAcceptanceReview,
  ObjectiveLoot,
  ObjectiveSettlementEvent,
  Result,
} from "../../types/orf";
import {
  formatSummaryTime,
  lootClaimBadgeClass,
  lootClaimLabel,
  objectiveAcceptanceReviewLabel,
  resultReviewBadgeClass,
  resultReviewLabel,
  settlementEventLabel,
} from "./shared";

export function ResultDetailsSummary({ result }: { result: Result }) {
  const detail = resultDetailText(result);
  if (!detail) return null;

  return (
    <div className="orf-loot-detail-box orf-surface-muted orf-text-secondary">
      {detail}
    </div>
  );
}

export function LinkifiedText({ text }: { text: string }) {
  return <>{linkifiedText(text)}</>;
}

function linkifiedText(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const urlPattern = /https?:\/\/[^\s<>"']+/g;
  let cursor = 0;
  for (const match of text.matchAll(urlPattern)) {
    const url = match[0];
    const index = match.index ?? 0;
    if (index > cursor) parts.push(text.slice(cursor, index));
    parts.push(
      <a
        className="orf-loot-link"
        href={url}
        key={`${url}-${index}`}
        rel="noreferrer"
        target="_blank"
      >
        {url}
      </a>,
    );
    cursor = index + url.length;
  }
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

export function SubmittedMetricClaimsList({
  claims,
  results,
}: {
  claims: LootResultClaim[];
  results: Result[];
}) {
  if (claims.length === 0) return null;

  const resultById = new Map(results.map((result) => [result.id, result]));

  return (
    <div className="orf-loot-submitted-claims">
      {claims.map((claim) => {
        const result = resultById.get(claim.resultId);
        return (
          <div
            className="orf-loot-submitted-claim"
            data-claim={claim.claim}
            key={claim.resultId}
          >
            <div className="orf-loot-submitted-claim-heading">
              <span className={lootClaimBadgeClass(claim.claim)}>
                {lootClaimLabel(claim.claim)}
              </span>
              <span>{result?.title ?? claim.resultId}</span>
            </div>
            {claim.evidenceText && (
              <div className="orf-loot-claim-evidence">
                <LinkifiedText text={claim.evidenceText} />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function LatestLootSummaryCard({
  latestLoot,
  results,
}: {
  latestLoot: ObjectiveLoot;
  results: Result[];
}) {
  return (
    <Card className="orf-card-padding">
      <div className="orf-loot-card-stack">
        <div className="orf-loot-card-heading orf-text-primary">最近提交</div>
        <div className="orf-loot-prewrap orf-text-secondary">
          {latestLoot.body}
        </div>
        <SubmittedMetricClaimsList
          claims={latestLoot.resultClaims}
          results={results}
        />
        {latestLoot.selfTestReportBody && (
          <div className="orf-loot-detail-box orf-text-secondary">
            {latestLoot.selfTestReportBody}
          </div>
        )}
      </div>
    </Card>
  );
}

export function InactiveLootActionPanel({
  currentSettlementEvent,
  latestAcceptanceReview,
  latestLoot,
  message,
  results,
}: {
  currentSettlementEvent: ObjectiveSettlementEvent | null;
  latestAcceptanceReview: ObjectiveAcceptanceReview | null;
  latestLoot: ObjectiveLoot | undefined;
  message: string;
  results: Result[];
}) {
  const failedReviews =
    latestAcceptanceReview?.resultReviews.filter(
      (review) =>
        review.acceptedResult !== "completed" &&
        review.acceptedResult !== "falsified",
    ) ?? [];

  return (
    <Card className="orf-loot-inactive-panel orf-card-padding">
      <div className="orf-loot-inactive-content">
        <div className="orf-loot-inactive-state">
          <span className="orf-loot-inactive-icon" aria-hidden="true">
            <ClipboardCheck />
          </span>
          <div>
            <div className="orf-loot-eyebrow">当前阶段</div>
            <h2>暂时无需处理</h2>
            <p>{message}</p>
          </div>
        </div>

        {latestLoot && (
          <div className="orf-loot-inactive-history">
            <div className="orf-loot-history-kicker orf-text-muted">
              最近正式提交
            </div>
            <div className="orf-loot-history-meta orf-text-primary">
              {latestLoot.submittedBy} · {formatSummaryTime(latestLoot.submittedAt)}
            </div>
            <div className="orf-loot-history-body orf-text-secondary">
              {latestLoot.body}
            </div>
          </div>
        )}

        {latestAcceptanceReview && (
          <div className="orf-loot-inactive-history">
            <div className="orf-loot-history-kicker orf-text-muted">
              最近验收结果
            </div>
            <div className="orf-loot-history-meta orf-text-primary">
              {objectiveAcceptanceReviewLabel(latestAcceptanceReview.acceptedResult)}{" "}
              · {formatSummaryTime(latestAcceptanceReview.reviewedAt)}
            </div>
            {latestAcceptanceReview.reason && (
              <div className="orf-loot-history-body orf-text-secondary">
                {latestAcceptanceReview.reason}
              </div>
            )}
            {failedReviews.length > 0 && (
              <div className="orf-loot-failed-reviews">
                {failedReviews.map((review) => (
                  <div key={review.resultId} className="orf-loot-failed-review-row">
                    <span className={resultReviewBadgeClass(review.acceptedResult)}>
                      {resultReviewLabel(review.acceptedResult)}
                    </span>
                    <span className="orf-text-secondary">
                      {results.find((result) => result.id === review.resultId)
                        ?.title ?? review.resultId}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {currentSettlementEvent && (
          <div className="orf-loot-inactive-history">
            <div className="orf-loot-history-kicker orf-text-muted">
              已完成结算事件
            </div>
            <div className="orf-loot-history-meta orf-text-primary">
              {settlementEventLabel(currentSettlementEvent.kind)} ·{" "}
              {formatSummaryTime(currentSettlementEvent.createdAt)}
            </div>
            <div className="orf-loot-history-note orf-text-secondary">
              本次写入 {currentSettlementEvent.settlementPoints} 分；目标累计已结算分会进入统计页。
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}
