import { CircleDashed, ChartPie } from "lucide-react";
import { Button, Card, Field } from "../../components/ui";
import {
  formatContributionReviewPercent,
  type ContributionReviewMatrixSummary,
} from "../challenge/model/contributionReviewMatrix";
import type {
  LocalSettlementDraft,
  LocalSettlementReview,
} from "../../services/localSettlementClient";
import {
  ContributionReviewMobileCards,
  PeerEvaluationMobileStickyBar,
  usePeerEvaluationMobileViewport,
} from "./ContributionReviewMobileCards";
import { formatAllocationInline, formatSummaryTime } from "./shared";
import type {
  ContributionReviewFormSource,
  PeerEvaluationStageProps,
} from "./types";
import { usePeerEvaluationState } from "./usePeerEvaluationState";

export interface ContributionReviewMatrixViewProps {
  currentMemberName: string;
  onChange: (rowId: string, targetKey: string, value: string) => void;
  summary: ContributionReviewMatrixSummary;
}

export function PeerEvaluationStage({
  canPeerReview,
  currentMemberName,
  objectiveId,
  objectiveTitle,
  results,
  settlementEventKind = null,
  targets,
  onCancel,
  onSubmitted,
  submitContributionReview,
}: PeerEvaluationStageProps) {
  const isMobileViewport = usePeerEvaluationMobileViewport();
  const peerState = usePeerEvaluationState({
    canPeerReview,
    objectiveId,
    objectiveTitle,
    results,
    settlementEventKind,
    targets,
    onSubmitted,
    submitContributionReview,
  });
  const showMobileScoreStickyBar =
    isMobileViewport &&
    peerState.canEditForm &&
    peerState.peerReviewMode === "score";

  return (
    <Card className="orf-card-padding">
      <form
        className="orf-loot-form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void peerState.submit();
        }}
      >
        <div className="orf-loot-intro-copy orf-text-secondary">
          评价当前目标挑战者的贡献比例，草稿和提交都会通过 ORF 代理保存到匿名互评服务；再次提交会作为最新评价参与汇总。
        </div>
        <div className="orf-loot-mode-group" role="radiogroup" aria-label="互评方式">
          <label className="orf-loot-mode-option">
            <input
              type="radio"
              name="peerReviewMode"
              disabled={!peerState.canEditForm}
              checked={peerState.peerReviewMode === "score"}
              onChange={() => peerState.selectMode("score")}
            />
            <ChartPie size={18} aria-hidden="true" />
            <span>
              <strong>分配贡献比例</strong>
              了解分工，按贡献填写百分比
            </span>
          </label>
          <label className="orf-loot-mode-option">
            <input
              type="radio"
              name="peerReviewMode"
              disabled={!peerState.canEditForm}
              checked={peerState.peerReviewMode === "abstain"}
              onChange={() => peerState.selectMode("abstain")}
            />
            <CircleDashed size={18} aria-hidden="true" />
            <span>
              <strong>提交弃权说明</strong>
              参与较少或不了解整体贡献
            </span>
          </label>
        </div>
        <LatestContributionReviewNotice
          draft={peerState.latestDraft}
          loading={peerState.loadingLatest}
          review={peerState.latestReview}
          source={peerState.formSource}
          error={peerState.loadError}
        />
        {peerState.draftSaveError && (
          <div className="orf-loot-peer-review-notice orf-loot-peer-review-notice-warning">
            草稿自动保存失败：{peerState.draftSaveError}
          </div>
        )}
        {!peerState.canEditForm ? null : peerState.peerReviewMode === "score" ? (
          isMobileViewport ? (
            <ContributionReviewMobileCards
              canEdit={peerState.canEditForm && !peerState.submitting}
              currentMemberName={currentMemberName}
              onChange={peerState.updateMatrixInput}
              results={results}
              summary={peerState.matrixSummary}
            />
          ) : (
            <ContributionReviewMatrixTable
              currentMemberName={currentMemberName}
              referenceMetricTitle={results.length === 1 ? results[0].title : undefined}
              summary={peerState.matrixSummary}
              onChange={peerState.updateMatrixInput}
            />
          )
        ) : (
          <Field label="弃权说明">
            <textarea
              className="orf-input orf-loot-textarea orf-loot-textarea-lg"
              placeholder="简述你大概做了什么，以及为什么无法判断其他人的贡献比例"
              value={peerState.abstentionReason}
              onChange={(event) =>
                peerState.updateAbstentionReason(event.target.value)
              }
            />
          </Field>
        )}
        {peerState.error && (
          <div className="orf-loot-error orf-danger-text">{peerState.error}</div>
        )}
        {showMobileScoreStickyBar ? (
          <PeerEvaluationMobileStickyBar
            canEditForm={peerState.canEditForm}
            draftSaveError={peerState.draftSaveError}
            formSource={peerState.formSource}
            latestDraft={peerState.latestDraft}
            latestReview={peerState.latestReview}
            onCancel={onCancel}
            submitLabel={peerState.submitLabel}
            submitting={peerState.submitting}
            summary={peerState.matrixSummary}
          />
        ) : (
          <div className="orf-loot-form-actions">
            <Button type="button" variant="secondary" onClick={onCancel}>
              取消
            </Button>
            <Button
              type="submit"
              disabled={peerState.submitting || !peerState.canEditForm}
            >
              {peerState.submitLabel}
            </Button>
          </div>
        )}
      </form>
    </Card>
  );
}

function LatestContributionReviewNotice({
  draft,
  error,
  loading,
  review,
  source,
}: {
  draft: LocalSettlementDraft | null;
  error: string;
  loading: boolean;
  review: LocalSettlementReview | null;
  source: ContributionReviewFormSource;
}) {
  if (loading) {
    return (
      <div className="orf-loot-peer-review-notice">
        正在读取你对这个目标的服务器最新匿名互评；这里只会读取你的提交，不显示其他人的评价。
      </div>
    );
  }

  if (error) {
    return (
      <div className="orf-loot-peer-review-notice orf-loot-peer-review-notice-warning">
        服务器最新匿名互评读取失败：{error}
      </div>
    );
  }

  if (draft) {
    const updatedAt = formatSummaryTime(draft.updatedAt);
    return (
      <div className="orf-loot-peer-review-notice">
        {source === "serverDraft" ? "已回填" : "检测到"}你在 {updatedAt} 自动保存的服务器草稿；提交后这份草稿会清空。
      </div>
    );
  }

  if (!review) {
    return (
      <div className="orf-loot-peer-review-notice">
        暂未找到你对这个目标提交过的匿名互评；挑战者页面只显示自己的评价状态。
      </div>
    );
  }

  const submittedAt = formatSummaryTime(review.submittedAt);
  if (review.status === "abstained") {
    return (
      <div className="orf-loot-peer-review-notice">
        {source === "submittedReview" ? "已回填" : "检测到"}你在 {submittedAt} 提交的最新弃权说明；这里只显示你自己的最新提交。
      </div>
    );
  }

  return (
    <div className="orf-loot-peer-review-notice">
      {source === "submittedReview" ? "已回填" : "检测到"}你在 {submittedAt} 提交的服务器最新目标贡献评价；再次提交会成为新的最新评价。
      <span className="orf-loot-peer-review-notice-inline">
        最新目标比例：{formatAllocationInline(review.allocations)}
      </span>
    </div>
  );
}

export function ContributionReviewMatrixTable({
  currentMemberName,
  onChange,
  referenceMetricTitle,
  summary,
}: ContributionReviewMatrixViewProps & { referenceMetricTitle?: string }) {
  return (
    <div className="orf-loot-panel orf-loot-peer-review-matrix">
      <div className="orf-loot-panel-heading">
        <div>
          <div className="orf-loot-panel-title orf-text-primary">
            目标贡献分配
          </div>
          <div className="orf-loot-panel-subtitle orf-text-secondary">
            按目标整体填写每位挑战者的整数贡献比例（0 到 100），合计必须为 100%。验收指标仅作参考。
          </div>
        </div>
        <span
          className={
            summary.valid
              ? "orf-loot-total-pill"
              : "orf-loot-total-pill orf-loot-total-pill-warning"
          }
        >
          {summary.valid ? "可提交" : "检查合计"}
        </span>
      </div>
      <div className="orf-loot-table-wrap">
        <table className="orf-loot-table orf-loot-peer-review-table">
          <thead className="orf-surface-muted orf-text-secondary">
            <tr>
              <th>目标</th>
              {summary.targetCells.map((target) => (
                <th key={target.targetKey}>
                  {target.member}
                  {target.member === currentMemberName ? "（你）" : ""}
                </th>
              ))}
              <th>合计</th>
            </tr>
          </thead>
          <tbody>
            {summary.rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <div className="orf-loot-result-title">目标整体</div>
                  <div className="orf-loot-result-meta">
                    {referenceMetricTitle ? <>参考指标 · <span>{referenceMetricTitle}</span></> : row.title}
                  </div>
                  {row.detail && (
                    <div className="orf-loot-result-detail">{row.detail}</div>
                  )}
                </td>
                {row.cells.map((cell) => (
                  <td key={cell.targetKey}>
                    <input
                      aria-label={`${referenceMetricTitle || row.title} ${cell.member} 贡献百分比`}
                      className="orf-input orf-loot-percent-input"
                      type="number"
                      min="0"
                      max="100"
                      step="1"
                      inputMode="numeric"
                      value={cell.input}
                      onChange={(event) =>
                        onChange(row.id, cell.targetKey, event.target.value)
                      }
                    />
                  </td>
                ))}
                <td>
                  <span
                    className={
                      row.valid
                        ? "orf-loot-total-pill"
                        : "orf-loot-total-pill orf-loot-total-pill-warning"
                    }
                  >
                    {formatContributionReviewPercent(row.totalPercent)}%
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
