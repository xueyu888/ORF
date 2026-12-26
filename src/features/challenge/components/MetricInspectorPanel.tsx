import { clsx } from "clsx";
import { MessageSquare, Pencil, Save } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../../components/ui";
import { Sheet } from "../../../components/primitives/Sheet";
import {
  normalizeResultDetails,
  normalizeResultDetailsInput,
  resultDetailText,
  resultDetailsEqual,
  type ResultDetailsInput,
} from "../../../domain/orfResultDetails";
import type { Result } from "../../../types/orf";
import type { MetricEditAccess } from "../model/orfFlowCapabilities";

type MetricInspectorPanelProps = {
  access: MetricEditAccess;
  objectiveTitle: string;
  open: boolean;
  onClose: () => void;
  onComment: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onDiscardPendingSelection: () => void;
  onSaveDetails: (details: ResultDetailsInput) => Promise<boolean>;
  onSavePendingSelection: () => void;
  onCancelPendingSelection: () => void;
  pendingSelectionTitle: string | null;
  result: Result;
};

export function MetricInspectorPanel({
  access,
  objectiveTitle,
  open,
  onClose,
  onComment,
  onDirtyChange,
  onDiscardPendingSelection,
  onSaveDetails,
  onSavePendingSelection,
  onCancelPendingSelection,
  pendingSelectionTitle,
  result,
}: MetricInspectorPanelProps) {
  const persistedDetails = useMemo(
    () => normalizeResultDetails(result),
    [result.id, result.detail],
  );
  const detailText = resultDetailText(result);
  const [draft, setDraft] = useState<ResultDetailsInput>(persistedDetails);
  const [editing, setEditing] = useState(false);
  const [savingDetails, setSavingDetails] = useState(false);
  const [detailsError, setDetailsError] = useState<string | null>(null);
  const detailInputRef = useRef<HTMLTextAreaElement | null>(null);
  const canEdit = access.status === "allowed";
  const normalizedDraft = useMemo(() => normalizeResultDetailsInput(draft), [draft]);
  const detailsDirty = editing && !resultDetailsEqual(normalizedDraft, persistedDetails);

  useEffect(() => {
    setDraft(persistedDetails);
    setEditing(false);
    setSavingDetails(false);
    setDetailsError(null);
  }, [result.id]);

  useEffect(() => {
    if (!editing) setDraft(persistedDetails);
  }, [editing, persistedDetails]);

  useEffect(() => {
    if (editing && !savingDetails) detailInputRef.current?.focus();
  }, [editing, savingDetails]);

  useEffect(() => {
    onDirtyChange(detailsDirty);
  }, [detailsDirty, onDirtyChange]);

  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);

  const beginEdit = () => {
    if (!canEdit || savingDetails) return;
    setDraft(persistedDetails);
    setDetailsError(null);
    setEditing(true);
  };

  const cancelEdit = () => {
    if (savingDetails) return;
    setDraft(persistedDetails);
    setDetailsError(null);
    setEditing(false);
  };

  const saveDetails = async () => {
    if (!canEdit || savingDetails) return false;
    const nextDetails = normalizeResultDetailsInput(draft);
    if (resultDetailsEqual(nextDetails, persistedDetails)) {
      setDetailsError(null);
      setEditing(false);
      return true;
    }

    setSavingDetails(true);
    setDetailsError(null);
    try {
      const saved = await onSaveDetails(nextDetails);
      if (saved) {
        setEditing(false);
        return true;
      }
      setDetailsError("保存失败，请稍后重试");
      return false;
    } finally {
      setSavingDetails(false);
    }
  };

  const saveAndSwitchPendingMetric = async () => {
    const saved = await saveDetails();
    if (saved) onSavePendingSelection();
  };

  return (
    <Sheet
      open={open}
      onClose={() => {
        if (savingDetails) return;
        if (detailsDirty) {
          setDetailsError("请先保存或取消指标详情修改");
          return;
        }
        onClose();
      }}
      side="right"
      responsiveBottomOnMobile
      initialFocus="panel"
      closeLabel="收起指标详情"
      title="指标详情"
      subtitle={objectiveTitle}
      footer={
        <Button onClick={onComment} size="sm" type="button" variant="ghost">
          <MessageSquare className="h-3.5 w-3.5" />
          评论
        </Button>
      }
    >
      <h3 className="orf-metric-inspector-title">{result.title}</h3>
      {pendingSelectionTitle && detailsDirty ? (
        <div className="orf-metric-inspector-pending">
          <div className="orf-metric-inspector-pending-title">当前详情未保存</div>
          <p>切换到「{pendingSelectionTitle}」前，请保存或放弃当前修改。</p>
          <div className="orf-metric-inspector-actions">
            <Button loading={savingDetails} onClick={() => void saveAndSwitchPendingMetric()} size="sm" type="button" variant="primary">
              <Save className="h-3.5 w-3.5" />
              保存并切换
            </Button>
            <Button disabled={savingDetails} onClick={onDiscardPendingSelection} size="sm" type="button" variant="secondary">
              放弃修改
            </Button>
            <Button disabled={savingDetails} onClick={onCancelPendingSelection} size="sm" type="button" variant="ghost">
              继续编辑
            </Button>
          </div>
        </div>
      ) : null}

      <section className="orf-metric-inspector-section">
        <div className="orf-metric-inspector-section-head">
          <div>
            <div className="orf-metric-inspector-label">指标说明</div>
            {detailsError ? <div role="alert" className="orf-metric-inspector-error">{detailsError}</div> : null}
          </div>
          {canEdit && !editing ? (
            <Button onClick={beginEdit} size="sm" type="button" variant="secondary">
              <Pencil className="h-3.5 w-3.5" />
              编辑
            </Button>
          ) : null}
        </div>

        {editing ? (
          <form
            className="orf-metric-inspector-editor"
            onSubmit={(event) => {
              event.preventDefault();
              void saveDetails();
            }}
          >
            <textarea
              ref={detailInputRef}
              aria-label="编辑指标详情"
              className="orf-metric-inspector-textarea"
              disabled={savingDetails}
              onChange={(event) => {
                setDetailsError(null);
                setDraft({ detail: event.target.value });
              }}
              rows={8}
              value={draft.detail}
            />
            <div className="orf-metric-inspector-actions">
              <Button loading={savingDetails} size="sm" type="submit" variant="primary">
                <Save className="h-3.5 w-3.5" />
                保存
              </Button>
              <Button disabled={savingDetails} onClick={cancelEdit} size="sm" type="button" variant="secondary">
                取消
              </Button>
            </div>
          </form>
        ) : (
          <div className={clsx("orf-metric-inspector-detail", !detailText && "orf-metric-inspector-detail-empty")}>
            {detailText || "未填写指标说明。"}
          </div>
        )}
      </section>
    </Sheet>
  );
}
