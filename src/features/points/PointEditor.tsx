import { useEffect, useState, type FormEvent } from "react";
import type { FeedbackWebIssue } from "@orf/feedback-module/contracts";
import {
  isPointValue, MAX_POINT_VALUE, POINT_GRADE_VALUES, SPECIAL_POINT_CATEGORY_PRESETS,
  type PointGrade, type PointRecordEntry, type PointsReportData,
} from "@orf/contracts/domain/pointsLeaderboard";
import { useConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog, Sheet } from "../../components/primitives";
import { Button, Field } from "../../components/ui";
import { deletePointRecord, savePointRecord } from "../../state/api";
import { useUiFeedbackActions } from "../../state/OrfProvider";

export type EditorTarget =
  | { kind: "edit"; record: PointRecordEntry }
  | { kind: "issue"; issue: Pick<FeedbackWebIssue, "id" | "issueKey" | "title" | "assigneeUserId"> }
  | { kind: "special" };

type Props = {
  target: EditorTarget;
  data: PointsReportData;
  month: string;
  onClose: () => void;
  onSaved: () => void;
};

export function PointEditor({ target, data, month, onClose, onSaved }: Props) {
  const confirm = useConfirmDialog();
  const { notify } = useUiFeedbackActions();
  const [viewport] = useState(() => window.matchMedia("(max-width: 640px)"));
  const [mobile, setMobile] = useState(viewport.matches);
  useEffect(() => {
    const sync = () => setMobile(viewport.matches);
    viewport.addEventListener("change", sync);
    return () => viewport.removeEventListener("change", sync);
  }, [viewport]);
  const Overlay = mobile ? Sheet : Dialog;
  const record = target.kind === "edit" ? target.record : undefined;
  const issue = target.kind === "issue" ? target.issue : record?.sourceKind === "issue"
    ? { id: record.issueId, issueKey: record.issueKey, title: record.issueTitle } : null;
  const members = data.assignableMembers;
  const assignee = target.kind === "issue" ? target.issue.assigneeUserId : null;
  const [billingMonth, setMonth] = useState(record?.billingMonth ?? month);
  const [userId, setUser] = useState(record?.userId ?? members.find(m => m.id === assignee)?.id ?? "");
  const [grade, setGrade] = useState<PointGrade | null>(record?.sourceKind === "issue" ? record.grade : null);
  const [points, setPoints] = useState(record?.points.toFixed(2) ?? "");
  const [note, setNote] = useState(record?.note ?? "");
  const [category, setCategory] = useState(record?.sourceKind === "special" ? record.specialCategory : "");
  const [busy, setBusy] = useState<"saving" | "deleting" | null>(null);
  const [error, setError] = useState("");
  const title = record ? "编辑积分" : issue ? "Issue 记分" : "新增特殊分";
  const originalMember = record && data.userProfiles.find(p => p.id === record.userId);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const value = Number(points);
    if (!isPointValue(value)) return setError("请输入非零积分，最多两位小数");
    if (!issue && (!category.trim() || !note.trim())) return setError("请填写分类和事由");
    const fields = { billingMonth, userId, points: value, note };
    setBusy("saving");
    try {
      await savePointRecord(issue
        ? { ...fields, sourceKind: "issue", issueId: issue.id, grade }
        : { ...fields, sourceKind: "special", specialCategory: category }, record?.id);
      notify("积分已保存");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
      setBusy(null);
    }
  }

  async function remove() {
    if (!record || !await confirm({
      title: "删除积分记录？", tone: "danger", confirmLabel: "确认删除",
      description: `将删除 ${originalMember?.name} 在 ${record.billingMonth} 的 ${record.points.toFixed(2)} 分，删除后无法恢复。`,
    })) return;
    setBusy("deleting");
    try {
      await deletePointRecord(record.id);
      notify("积分已删除");
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
      setBusy(null);
    }
  }

  return (
    <Overlay open className="points-editor" title={title} onClose={() => { if (!busy) onClose(); }}
      subtitle={issue && issue.issueKey + " · " + issue.title}
      footer={<div className="points-form-actions">
        {record && <Button variant="danger" disabled={!!busy} loading={busy === "deleting"} onClick={remove}>删除</Button>}
        <Button variant="secondary" disabled={!!busy} onClick={onClose}>取消</Button>
        <Button type="submit" form="point-entry" disabled={!!busy} loading={busy === "saving"}>保存</Button>
      </div>}>
      <form id="point-entry" className="points-form" onSubmit={submit}>
        <Field label="归属月份">
          <input type="month" className="orf-input" value={billingMonth} onChange={e => setMonth(e.target.value)} required />
        </Field>
        <Field label="成员">
          <select className="orf-input" value={userId} onChange={e => setUser(e.target.value)} required>
            <option value="">请选择成员</option>
            {originalMember && !members.some(m => m.id === originalMember.id) &&
              <option value={originalMember.id}>{originalMember.name}（未启用）</option>}
            {members.map(m => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
        </Field>
        {issue ? <Field label="等级（选填）">
          <select className="orf-input" value={grade ?? ""} onChange={e => setGrade(POINT_GRADE_VALUES.find(g => g === e.target.value) ?? null)}>
            <option value="">不定级</option>
            {POINT_GRADE_VALUES.map(value => <option key={value}>{value}</option>)}
          </select>
        </Field> : <div className="points-category">
          <Field label="分类">
            <input className="orf-input" value={category} maxLength={40} placeholder="选择或输入分类" required
              onChange={e => setCategory(e.target.value)} />
          </Field>
          <div className="points-line">{SPECIAL_POINT_CATEGORY_PRESETS.map(name =>
            <Button size="sm" type="button" variant="secondary" key={name} onClick={() => setCategory(name)}>{name}</Button>)}</div>
        </div>}
        <Field label="积分">
          <input type="number" className="orf-input" step="0.01" min={-MAX_POINT_VALUE} max={MAX_POINT_VALUE}
            placeholder={issue ? "填写最终分值" : "可填负数扣分"} value={points} onChange={e => setPoints(e.target.value)} required />
        </Field>
        <Field label={issue ? "备注（选填）" : "事由"}>
          <textarea className="orf-input" rows={3} value={note} onChange={e => setNote(e.target.value)} required={!issue} />
        </Field>
        {error && <p className="points-error" role="alert">{error}</p>}
      </form>
    </Overlay>
  );
}
