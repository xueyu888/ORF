import { Button } from "../../components/ui";
import { formatContributionReviewPercent } from "../challenge/model/contributionReviewMatrix";
import type { LocalSettlementSummary } from "../../services/localSettlementClient";
import type { ContributionReviewMetricScore } from "../../types/orf";
import {
  CONTRIBUTION_RATIO_WARNING_THRESHOLD,
  contributionAllocationKey,
  contributionTargetKey,
  formatRatioPercent,
  formatSignedRatioPercent,
  formatSummaryTime,
  rawScoreAverageByTarget,
  submissionHasWarning,
  submissionMap,
  summaryStatusLabel,
} from "./shared";
import type {
  ContributionAllocationTarget,
  LocalSettlementSubmission,
} from "./types";

export function LocalSettlementSummaryView({
  disabled = false,
  error,
  loading,
  onRefresh,
  refreshing = false,
  summary,
  targets,
}: {
  disabled?: boolean;
  error: string;
  loading: boolean;
  onRefresh?: () => void;
  refreshing?: boolean;
  summary: LocalSettlementSummary | null;
  targets: ContributionAllocationTarget[];
}) {
  return (
    <div className="orf-loot-panel orf-loot-peer-review">
      <div className="orf-loot-peer-review-heading">
        <div className="orf-loot-card-heading orf-text-primary">匿名互评明细</div>
        <div className="orf-loot-panel-heading-actions">
          {summary && (
            <span className="orf-loot-peer-review-summary-status orf-status-tag">
              {summaryStatusLabel(summary.status)}
            </span>
          )}
          {onRefresh && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={disabled || loading || refreshing}
              onClick={onRefresh}
            >
              {loading || refreshing ? "刷新中..." : "刷新互评"}
            </Button>
          )}
        </div>
      </div>
      <div className="orf-loot-peer-review-description">
        这里只在指挥官结算页展示共享结算服务里的最新提交状态和目标级评分（历史记录如含逐指标明细也会一并展示）；挑战者页面不会读取其他人的评价。最终比例由指挥官在下方确认。
      </div>
      {loading && !summary && (
        <div className="orf-loot-peer-review-empty">正在读取匿名互评数据。</div>
      )}
      {error && (
        <div className="orf-loot-peer-review-empty orf-warning-text">
          匿名互评数据读取失败：{error}。仍可由指挥官填写最终结算比例后结算。
        </div>
      )}
      {summary ? (
        <>
          <div className="orf-loot-peer-review-stats">
            <div data-state="scored">
              <span>已评分</span>
              <strong>{summary.reviewers.length}</strong>
            </div>
            <div data-state="abstained">
              <span>已弃权</span>
              <strong>{summary.abstainedReviewers.length}</strong>
            </div>
            <div data-state="missing">
              <span>未提交</span>
              <strong>{summary.missingReviewers.length}</strong>
            </div>
          </div>
          <PeerReviewRawScoreTable summary={summary} targets={targets} />
        </>
      ) : (
        !loading && (
          <div className="orf-loot-peer-review-empty-state">
            暂未读取到匿名互评汇总，最终比例会先按平均分配填入。
          </div>
        )
      )}
    </div>
  );
}

function PeerReviewRawScoreTable({
  summary,
  targets,
}: {
  summary: LocalSettlementSummary;
  targets: ContributionAllocationTarget[];
}) {
  const submissionByReviewer = submissionMap(summary);
  const rawAverageByMember = rawScoreAverageByTarget(summary);
  return (
    <div className="orf-loot-peer-review-submissions">
      {targets.map((target) => (
        <PeerReviewSubmissionCard
          key={contributionTargetKey(target)}
          rawAverageByMember={rawAverageByMember}
          reviewer={target}
          submission={submissionByReviewer.get(contributionTargetKey(target))}
          targets={targets}
        />
      ))}
    </div>
  );
}

function PeerReviewSubmissionCard({
  rawAverageByMember,
  reviewer,
  submission,
  targets,
}: {
  rawAverageByMember: Map<string, number>;
  reviewer: ContributionAllocationTarget;
  submission: LocalSettlementSubmission | undefined;
  targets: ContributionAllocationTarget[];
}) {
  const hasWarning =
    submission?.status === "scored" ? submissionHasWarning(submission) : false;
  const statusState = !submission
    ? "missing"
    : submission.status === "abstained"
      ? "abstained"
      : hasWarning
        ? "warning"
        : "scored";
  const statusLabel = !submission
    ? "未提交"
    : submission.status === "abstained"
      ? "已弃权"
      : hasWarning
        ? "有偏差"
        : "已评分";
  const statusClassName = hasWarning
    ? "orf-loot-peer-review-status orf-loot-peer-review-status-warning"
    : "orf-loot-peer-review-status";
  return (
    <section className="orf-loot-peer-review-card" data-status={statusState}>
      <div className="orf-loot-peer-review-card-header">
        <div>
          <div className="orf-loot-peer-review-card-title">{reviewer.member}</div>
          <div className="orf-loot-peer-review-card-meta">
            {submission ? formatSummaryTime(submission.submittedAt) : "等待提交"}
          </div>
        </div>
        <span className={statusClassName}>{statusLabel}</span>
      </div>
      {!submission ? (
        <div className="orf-loot-peer-review-empty">
          这个成员还没有提交匿名互评。
        </div>
      ) : submission.status === "abstained" ? (
        <div className="orf-loot-peer-review-empty">
          {submission.abstentionReason}
        </div>
      ) : (
        <div className="orf-loot-peer-review-score-stack">
          <div className="orf-loot-peer-review-block-title">目标级评分</div>
          <PeerReviewAllocationSummary
            rawAverageByMember={rawAverageByMember}
            submission={submission}
            targets={targets}
          />
          {submission.metricScores && submission.metricScores.length > 0 && (
            <>
              <div className="orf-loot-peer-review-block-title">历史逐指标评分</div>
              <PeerReviewMetricScoreTable
                metricScores={submission.metricScores}
                targets={targets}
              />
            </>
          )}
        </div>
      )}
    </section>
  );
}

function PeerReviewAllocationSummary({
  rawAverageByMember,
  submission,
  targets,
}: {
  rawAverageByMember: Map<string, number>;
  submission: Extract<LocalSettlementSubmission, { status: "scored" }>;
  targets: ContributionAllocationTarget[];
}) {
  const allocationByMember = new Map(
    submission.allocations.map((allocation) => [
      contributionAllocationKey(allocation),
      allocation,
    ]),
  );
  return (
    <div className="orf-loot-peer-review-allocation-row">
      {targets.map((target) => {
        const targetKey = contributionTargetKey(target);
        const allocation = allocationByMember.get(targetKey);
        const rawAverage = rawAverageByMember.get(targetKey) ?? null;
        const rawDeviation =
          allocation && rawAverage !== null
            ? allocation.ratio - rawAverage
            : null;
        const rawDeviationWarning =
          rawDeviation !== null &&
          Math.abs(rawDeviation) > CONTRIBUTION_RATIO_WARNING_THRESHOLD;
        return (
          <div
            key={targetKey}
            data-warning={rawDeviationWarning ? "true" : undefined}
          >
            <span>{target.member}</span>
            <strong>
              {allocation ? formatRatioPercent(allocation.ratio) : "-"}
            </strong>
            {rawDeviation !== null && (
              <em className={rawDeviationWarning ? "orf-warning-text" : ""}>
                较均值 {formatSignedRatioPercent(rawDeviation)}
              </em>
            )}
          </div>
        );
      })}
    </div>
  );
}

function PeerReviewMetricScoreTable({
  metricScores,
  targets,
}: {
  metricScores: ContributionReviewMetricScore[];
  targets: ContributionAllocationTarget[];
}) {
  return (
    <div className="orf-loot-table-wrap">
      <table className="orf-loot-table orf-loot-peer-review-metric-table">
        <thead className="orf-surface-muted orf-text-secondary">
          <tr>
            <th>指标</th>
            {targets.map((target) => (
              <th key={contributionTargetKey(target)}>{target.member}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {metricScores.map((metric) => {
            const allocationByMember = new Map(
              metric.allocations.map((allocation) => [
                contributionAllocationKey(allocation),
                allocation,
              ]),
            );
            return (
              <tr className="orf-loot-mobile-kv-card" key={metric.metricId}>
                <td>
                  <div className="orf-loot-result-title">
                    {metric.metricTitle}
                  </div>
                  <div className="orf-loot-result-meta">
                    指标分 {metric.points ?? 0} · 权重{" "}
                    {formatContributionReviewPercent(metric.weightRatio * 100)}%
                  </div>
                </td>
                {targets.map((target) => {
                  const targetKey = contributionTargetKey(target);
                  const allocation = allocationByMember.get(targetKey);
                  return (
                    <td data-label={target.member} key={targetKey}>
                      {allocation ? formatRatioPercent(allocation.ratio) : "-"}
                    </td>
                  );
                })}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
