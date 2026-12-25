import { ChevronDown, Minus, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "../../components/ui";
import { UserAvatar } from "../../components/UserAvatar";
import {
  CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT,
  formatContributionReviewPercent,
  type ContributionReviewMatrixCell,
  type ContributionReviewMatrixRow,
  type ContributionReviewMatrixSummary,
} from "../challenge/model/contributionReviewMatrix";
import type {
  LocalSettlementDraft,
  LocalSettlementReview,
} from "../../services/localSettlementClient";
import type { Result } from "../../types/orf";
import type { ContributionReviewFormSource } from "./types";
import type { ContributionReviewMatrixViewProps } from "./PeerEvaluationStage";

export const peerEvaluationMobileViewportQuery = "(max-width: 640px)";

function isPeerEvaluationMobileViewport() {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(peerEvaluationMobileViewportQuery).matches
  );
}

export function usePeerEvaluationMobileViewport() {
  const [mobile, setMobile] = useState(isPeerEvaluationMobileViewport);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return undefined;
    }
    const query = window.matchMedia(peerEvaluationMobileViewportQuery);
    const sync = () => setMobile(query.matches);
    sync();

    if (typeof query.addEventListener === "function") {
      query.addEventListener("change", sync);
      return () => query.removeEventListener("change", sync);
    }

    query.addListener(sync);
    return () => query.removeListener(sync);
  }, []);

  return mobile;
}

export function stepContributionPercentInput(
  currentInput: string,
  delta: number,
): string {
  const trimmed = currentInput.trim();
  const parsed = trimmed === "" ? 0 : Number(trimmed);
  const base = Number.isFinite(parsed)
    ? Math.max(
        0,
        Math.min(CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT, Math.round(parsed)),
      )
    : 0;
  const next = Math.max(
    0,
    Math.min(CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT, base + delta),
  );
  return String(next);
}

export type ContributionMobileTotalState = {
  badgeText: string;
  deltaPercent: number;
  hasInvalidCell: boolean;
  progressPercent: number;
  tone: "valid" | "warning" | "danger";
  totalPercent: number;
  totalText: string;
};

export function describeContributionMobileTotal(
  summary: ContributionReviewMatrixSummary,
): ContributionMobileTotalState {
  const primaryRow = summary.rows[0];
  const totalPercent = primaryRow?.totalPercent ?? summary.targetTotalPercent;
  const hasInvalidCell = summary.rows.some((row) =>
    row.cells.some((cell) => cell.percent === null),
  );
  const deltaPercent = totalPercent - CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT;
  const totalText = `总计 ${formatContributionReviewPercent(totalPercent)}%`;
  const progressPercent = Math.max(
    0,
    Math.min(CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT, totalPercent),
  );

  if (hasInvalidCell) {
    return {
      badgeText: "请检查无效数值",
      deltaPercent,
      hasInvalidCell: true,
      progressPercent,
      tone: "danger",
      totalPercent,
      totalText,
    };
  }

  if (deltaPercent < 0) {
    return {
      badgeText: `还差 ${formatContributionReviewPercent(-deltaPercent)}%`,
      deltaPercent,
      hasInvalidCell: false,
      progressPercent,
      tone: "warning",
      totalPercent,
      totalText,
    };
  }

  if (deltaPercent > 0) {
    return {
      badgeText: `超出 ${formatContributionReviewPercent(deltaPercent)}%`,
      deltaPercent,
      hasInvalidCell: false,
      progressPercent,
      tone: "danger",
      totalPercent,
      totalText,
    };
  }

  if (summary.valid) {
    return {
      badgeText: "已凑满 100%",
      deltaPercent: 0,
      hasInvalidCell: false,
      progressPercent: CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT,
      tone: "valid",
      totalPercent,
      totalText,
    };
  }

  return {
    badgeText: "检查合计",
    deltaPercent,
    hasInvalidCell: false,
    progressPercent,
    tone: "warning",
    totalPercent,
    totalText,
  };
}

export type PeerEvaluationDraftStatusState = {
  label: string;
  tone: "neutral" | "saved" | "warning";
};

function formatCompactClockTime(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function describePeerEvaluationDraftStatus(input: {
  draftSaveError: string;
  formSource: ContributionReviewFormSource;
  latestDraft: LocalSettlementDraft | null;
  latestReview: LocalSettlementReview | null;
  submitting: boolean;
}): PeerEvaluationDraftStatusState {
  if (input.submitting) {
    return { label: "正在提交匿名互评...", tone: "neutral" };
  }
  if (input.draftSaveError) {
    return { label: "草稿自动保存失败", tone: "warning" };
  }
  if (input.latestDraft) {
    const savedClock = formatCompactClockTime(input.latestDraft.updatedAt);
    return {
      label: savedClock ? `草稿已保存 ${savedClock}` : "草稿已自动保存",
      tone: "saved",
    };
  }
  if (input.formSource === "editing") {
    return { label: "正在自动保存草稿...", tone: "neutral" };
  }
  if (input.latestReview) {
    return { label: "已载入最新提交", tone: "neutral" };
  }
  return { label: "更改将自动保存草稿", tone: "neutral" };
}

export interface ContributionReviewMobileCardsProps
  extends ContributionReviewMatrixViewProps {
  canEdit: boolean;
  results: Result[];
}

export function ContributionReviewMobileCards({
  canEdit,
  currentMemberName,
  onChange,
  results,
  summary,
}: ContributionReviewMobileCardsProps) {
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const allCardKeys = summary.rows.flatMap((row) =>
    row.cells.map((cell) => `${row.id}:${cell.targetKey}`),
  );
  const allCollapsed =
    allCardKeys.length > 0 &&
    allCardKeys.every((key) => collapsedKeys.has(key));

  const toggleCard = (cardKey: string) => {
    setCollapsedKeys((current) => {
      const next = new Set(current);
      if (next.has(cardKey)) {
        next.delete(cardKey);
      } else {
        next.add(cardKey);
      }
      return next;
    });
  };

  const toggleAllCards = () => {
    setCollapsedKeys(allCollapsed ? new Set() : new Set(allCardKeys));
  };

  const totalState = describeContributionMobileTotal(summary);

  return (
    <div
      className="orf-loot-panel orf-loot-peer-review-matrix orf-loot-mobile-eval"
      data-mobile-view="true"
    >
      <div className="orf-loot-mobile-eval-head">
        <div className="orf-loot-mobile-eval-head-copy">
          <div className="orf-loot-panel-title orf-text-primary">
            目标贡献分配
          </div>
          <div className="orf-loot-panel-subtitle orf-text-secondary">
            按目标整体逐位调整每位挑战者的整数贡献比例，合计必须为 100%。
          </div>
        </div>
        <div className="orf-loot-mobile-eval-head-meta">
          <span
            className="orf-loot-mobile-status-pill"
            data-tone={totalState.tone}
            aria-live="polite"
          >
            {totalState.badgeText}
          </span>
          {allCardKeys.length > 1 && (
            <button
              type="button"
              className="orf-loot-mobile-collapse-all"
              onClick={toggleAllCards}
            >
              {allCollapsed ? "全部展开" : "全部折叠"}
            </button>
          )}
        </div>
      </div>

      {results.length > 0 && (
        <details className="orf-loot-mobile-criteria">
          <summary className="orf-loot-mobile-criteria-summary">
            <span>参考验收指标（{results.length} 项）</span>
            <ChevronDown
              className="orf-loot-mobile-criteria-chevron"
              size={16}
              aria-hidden="true"
            />
          </summary>
          <ul className="orf-loot-mobile-criteria-list">
            {results.map((result) => (
              <li className="orf-loot-mobile-criteria-item" key={result.id}>
                <strong>{result.title}</strong>
                {result.detail && <p>{result.detail}</p>}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="orf-loot-mobile-eval-groups">
        {summary.rows.map((row) => (
          <ContributionReviewMobileRowGroup
            key={row.id}
            canEdit={canEdit}
            collapsedKeys={collapsedKeys}
            currentMemberName={currentMemberName}
            onChange={onChange}
            onToggleCard={toggleCard}
            row={row}
            showRowHeader={summary.rows.length > 1 || Boolean(row.detail)}
          />
        ))}
      </div>
    </div>
  );
}

function ContributionReviewMobileRowGroup({
  canEdit,
  collapsedKeys,
  currentMemberName,
  onChange,
  onToggleCard,
  row,
  showRowHeader,
}: {
  canEdit: boolean;
  collapsedKeys: Set<string>;
  currentMemberName: string;
  onChange: (rowId: string, targetKey: string, value: string) => void;
  onToggleCard: (cardKey: string) => void;
  row: ContributionReviewMatrixRow;
  showRowHeader: boolean;
}) {
  const remainingPercent =
    CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT - row.totalPercent;

  return (
    <section
      className="orf-loot-mobile-eval-group"
      aria-label={`${row.title} 贡献分配`}
    >
      {showRowHeader && (
        <div className="orf-loot-mobile-eval-row-header">
          <div>
            <div className="orf-loot-result-title">{row.title}</div>
            {row.detail && (
              <div className="orf-loot-result-detail">{row.detail}</div>
            )}
          </div>
          <span
            className={
              row.valid
                ? "orf-loot-total-pill"
                : "orf-loot-total-pill orf-loot-total-pill-warning"
            }
          >
            {formatContributionReviewPercent(row.totalPercent)}%
          </span>
        </div>
      )}

      <div className="orf-loot-mobile-eval-card-list">
        {row.cells.map((cell) => {
          const cardKey = `${row.id}:${cell.targetKey}`;
          const expanded = !collapsedKeys.has(cardKey);
          return (
            <ContributionReviewMobileChallengerCard
              key={cardKey}
              canEdit={canEdit}
              cell={cell}
              currentMemberName={currentMemberName}
              expanded={expanded}
              onChange={(value) => onChange(row.id, cell.targetKey, value)}
              onToggle={() => onToggleCard(cardKey)}
              remainingPercent={remainingPercent}
              rowTitle={row.title}
            />
          );
        })}
      </div>
    </section>
  );
}

function ContributionReviewMobileChallengerCard({
  canEdit,
  cell,
  currentMemberName,
  expanded,
  onChange,
  onToggle,
  remainingPercent,
  rowTitle,
}: {
  canEdit: boolean;
  cell: ContributionReviewMatrixCell;
  currentMemberName: string;
  expanded: boolean;
  onChange: (value: string) => void;
  onToggle: () => void;
  remainingPercent: number;
  rowTitle: string;
}) {
  const isCurrentMember = cell.member === currentMemberName;
  const isInvalid = cell.percent === null;
  const currentPercent = cell.percent ?? 0;
  const progressWidth = Math.max(
    0,
    Math.min(CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT, currentPercent),
  );
  const canFillRemaining =
    canEdit &&
    remainingPercent > 0 &&
    currentPercent + remainingPercent <=
      CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT;
  const canTrimExcess = canEdit && remainingPercent < 0 && currentPercent > 0;
  const trimAmount = Math.min(currentPercent, -remainingPercent);

  return (
    <article
      className="orf-loot-mobile-eval-card"
      data-expanded={expanded ? "true" : "false"}
      data-invalid={isInvalid ? "true" : "false"}
    >
      <button
        type="button"
        className="orf-loot-mobile-eval-card-header"
        aria-expanded={expanded}
        onClick={onToggle}
      >
        <span className="orf-loot-mobile-eval-identity">
          <UserAvatar frame={false} name={cell.member} size="sm" />
          <span className="orf-loot-mobile-eval-name-wrap">
            <strong className="orf-loot-mobile-eval-name">{cell.member}</strong>
            {isCurrentMember && (
              <span className="orf-loot-mobile-self-tag">你</span>
            )}
          </span>
        </span>
        <span className="orf-loot-mobile-eval-header-right">
          <span
            className="orf-loot-mobile-percent-badge"
            data-state={
              isInvalid ? "invalid" : currentPercent > 0 ? "assigned" : "zero"
            }
          >
            {isInvalid
              ? cell.input.trim()
                ? "需整数"
                : "待填写"
              : `${formatContributionReviewPercent(currentPercent)}%`}
          </span>
          <ChevronDown
            className="orf-loot-mobile-eval-chevron"
            size={18}
            aria-hidden="true"
          />
        </span>
      </button>

      <div className="orf-loot-mobile-card-bar" aria-hidden="true">
        <span
          className="orf-loot-mobile-card-bar-fill"
          data-invalid={isInvalid ? "true" : "false"}
          style={{ width: `${progressWidth}%` }}
        />
      </div>

      {expanded && (
        <div className="orf-loot-mobile-eval-card-body">
          <div className="orf-loot-mobile-stepper-row">
            <button
              type="button"
              className="orf-loot-mobile-stepper-btn"
              aria-label={`减少 ${cell.member} 5% 贡献比例`}
              disabled={!canEdit || (!isInvalid && currentPercent <= 0)}
              onClick={() =>
                onChange(stepContributionPercentInput(cell.input, -5))
              }
            >
              <Minus size={16} aria-hidden="true" />
              <span>5%</span>
            </button>

            <div className="orf-loot-mobile-percent-field">
              <input
                aria-label={`${rowTitle} ${cell.member} 贡献百分比`}
                className="orf-input orf-loot-mobile-percent-input"
                type="number"
                min="0"
                max="100"
                step="1"
                inputMode="numeric"
                disabled={!canEdit}
                value={cell.input}
                onChange={(event) => onChange(event.target.value)}
              />
              <span className="orf-loot-mobile-percent-unit" aria-hidden="true">
                %
              </span>
            </div>

            <button
              type="button"
              className="orf-loot-mobile-stepper-btn"
              aria-label={`增加 ${cell.member} 5% 贡献比例`}
              disabled={
                !canEdit ||
                (!isInvalid &&
                  currentPercent >= CONTRIBUTION_REVIEW_MATRIX_TOTAL_PERCENT)
              }
              onClick={() =>
                onChange(stepContributionPercentInput(cell.input, 5))
              }
            >
              <Plus size={16} aria-hidden="true" />
              <span>5%</span>
            </button>
          </div>

          {(canFillRemaining || canTrimExcess || (canEdit && currentPercent > 0)) && (
            <div className="orf-loot-mobile-quick-actions">
              {canFillRemaining && (
                <button
                  type="button"
                  className="orf-loot-mobile-quick-chip orf-loot-mobile-quick-chip-accent"
                  onClick={() =>
                    onChange(String(currentPercent + remainingPercent))
                  }
                >
                  补齐剩余（+{formatContributionReviewPercent(remainingPercent)}%）
                </button>
              )}
              {canTrimExcess && (
                <button
                  type="button"
                  className="orf-loot-mobile-quick-chip orf-loot-mobile-quick-chip-warning"
                  onClick={() =>
                    onChange(String(Math.max(0, currentPercent - trimAmount)))
                  }
                >
                  扣减超出（-{formatContributionReviewPercent(trimAmount)}%）
                </button>
              )}
              {canEdit && currentPercent > 0 && (
                <button
                  type="button"
                  className="orf-loot-mobile-quick-chip"
                  onClick={() => onChange("0")}
                >
                  设为 0%
                </button>
              )}
            </div>
          )}

          {isInvalid && (
            <div className="orf-loot-mobile-field-error" role="alert">
              请输入 0 到 100 的整数贡献百分比
            </div>
          )}
        </div>
      )}
    </article>
  );
}

export interface PeerEvaluationMobileStickyBarProps {
  canEditForm: boolean;
  draftSaveError: string;
  formSource: ContributionReviewFormSource;
  latestDraft: LocalSettlementDraft | null;
  latestReview: LocalSettlementReview | null;
  onCancel: () => void;
  submitLabel: string;
  submitting: boolean;
  summary: ContributionReviewMatrixSummary;
}

export function PeerEvaluationMobileStickyBar({
  canEditForm,
  draftSaveError,
  formSource,
  latestDraft,
  latestReview,
  onCancel,
  submitLabel,
  submitting,
  summary,
}: PeerEvaluationMobileStickyBarProps) {
  const totalState = describeContributionMobileTotal(summary);
  const draftStatus = describePeerEvaluationDraftStatus({
    draftSaveError,
    formSource,
    latestDraft,
    latestReview,
    submitting,
  });
  const submitDisabled = submitting || !canEditForm || !summary.valid;

  return (
    <div
      className="orf-loot-mobile-sticky-bar"
      role="region"
      aria-label="匿名互评合计与提交栏"
      data-tone={totalState.tone}
    >
      <div className="orf-loot-mobile-sticky-summary">
        <div className="orf-loot-mobile-sticky-total-row">
          <strong className="orf-loot-mobile-sticky-total">
            {totalState.totalText}
          </strong>
          <span
            className="orf-loot-mobile-status-pill"
            data-tone={totalState.tone}
            aria-live="polite"
          >
            {totalState.badgeText}
          </span>
        </div>
        <span
          className="orf-loot-mobile-draft-status"
          data-tone={draftStatus.tone}
        >
          {draftStatus.label}
        </span>
      </div>

      <div className="orf-loot-mobile-sticky-track" aria-hidden="true">
        <span
          className="orf-loot-mobile-sticky-fill"
          data-tone={totalState.tone}
          style={{ width: `${totalState.progressPercent}%` }}
        />
      </div>

      <div className="orf-loot-mobile-sticky-actions">
        <Button
          type="button"
          variant="secondary"
          className="orf-loot-mobile-sticky-cancel"
          onClick={onCancel}
        >
          取消
        </Button>
        <Button
          type="submit"
          className="orf-loot-mobile-sticky-submit"
          disabled={submitDisabled}
        >
          {submitLabel}
        </Button>
      </div>
    </div>
  );
}
