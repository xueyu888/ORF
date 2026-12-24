import { X } from "lucide-react";
import { clsx } from "clsx";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import { useDraggableFloating } from "../hooks/useDraggableFloating";
import {
  isObjectiveAssignedChallenger,
  isObjectiveChallenger,
} from "../domain/orfObjectiveParticipants";
import { useOrfDomainData, useUiFeedback, useUiFeedbackActions } from "../state/contexts";
import { Button, Field, IconButton } from "./ui";

function ModalFrame({ title, children, size = "md" }: { title: string; children: ReactNode; size?: "md" | "lg" }) {
  const { closeModal } = useUiFeedbackActions();
  const drag = useDraggableFloating<HTMLDivElement>({ resetKey: title });

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeModal();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [closeModal]);

  return (
    <div className="orf-modal-backdrop" role="presentation" onMouseDown={closeModal}>
      <div
        ref={drag.ref}
        style={drag.style}
        aria-label={title}
        aria-modal="true"
        className={clsx(
          "orf-card orf-draggable-floating orf-modal-dialog",
          size === "lg" ? "orf-modal-dialog-lg" : "orf-modal-dialog-md",
        )}
        onMouseDown={(event) => event.stopPropagation()}
        role="dialog"
      >
        <div className="orf-drag-handle orf-modal-header" {...drag.handleProps}>
          <div className="orf-text-primary orf-modal-title">{title}</div>
          <IconButton icon={X} label="关闭" onClick={closeModal} size="sm" />
        </div>
        <div className="orf-modal-body">{children}</div>
      </div>
    </div>
  );
}

export function GlobalModals() {
  const { modal } = useUiFeedback();

  if (modal.type === "newResult") return <NewResultModal objectiveId={modal.objectiveId} source={modal.source} />;
  if (modal.type === "recruitChallengers") return <AssignChallengersModal key={`${modal.objectiveId}:recruit`} mode="recruit" objectiveId={modal.objectiveId} />;
  if (modal.type === "reinforceChallengers") return <AssignChallengersModal key={`${modal.objectiveId}:reinforce`} mode="reinforce" objectiveId={modal.objectiveId} />;
  return null;
}

function AssignChallengersModal({ mode, objectiveId }: { mode: "recruit" | "reinforce"; objectiveId?: string }) {
  const { closeModal } = useUiFeedbackActions();
  const { state, recruitObjectiveChallengers, reinforceObjectiveChallengers } = useOrfDomainData();
  const objective = state.objectives.find((item) => item.id === objectiveId);
  const candidates = objective
    ? state.users.filter(
        (user) =>
          user.status === "active" &&
          user.role === "member" &&
          !isObjectiveChallenger(objective, user.id) &&
          !isObjectiveAssignedChallenger(objective, user.id),
      )
    : [];
  const [selectedMemberUserIds, setSelectedMemberUserIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);

  if (!objective) return null;
  const modalTitle = mode === "reinforce" ? "加派挑战者" : "征召挑战者";
  const submitLabel = mode === "reinforce" ? "确认加派" : "发送征召";
  const emptyLabel = mode === "reinforce" ? "没有可加派的成员。" : "没有可征召的成员。";
  const action = mode === "reinforce" ? reinforceObjectiveChallengers : recruitObjectiveChallengers;

  const toggleMember = (memberUserId: string) => {
    setSelectedMemberUserIds((items) =>
      items.includes(memberUserId) ? items.filter((item) => item !== memberUserId) : [...items, memberUserId],
    );
  };

  return (
    <ModalFrame title={modalTitle}>
      <form
        className="orf-modal-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (selectedMemberUserIds.length === 0 || submitting) return;
          setSubmitting(true);
          try {
            const ok = await action(objective.id, selectedMemberUserIds);
            if (ok) closeModal();
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <div className="orf-surface-muted orf-modal-summary-box">
          <div className="orf-modal-summary-title orf-text-primary">{objective.title}</div>
          <div className="orf-modal-summary-line orf-text-secondary">已接受：{objective.challengers.length > 0 ? objective.challengers.join("、") : "暂无"}</div>
          <div className="orf-modal-summary-line orf-text-secondary">待响应：{objective.assignedChallengers.length > 0 ? objective.assignedChallengers.join("、") : "暂无"}</div>
        </div>
        <div className="orf-modal-candidate-list">
          {candidates.map((user) => (
            <label key={user.id} className="orf-modal-candidate-row">
              <span>
                <span className="orf-modal-candidate-name orf-text-primary">{user.name}</span>
                <span className="orf-modal-candidate-email orf-text-muted">{user.email}</span>
              </span>
              <input aria-label={`${modalTitle} ${user.name}`} checked={selectedMemberUserIds.includes(user.id)} onChange={() => toggleMember(user.id)} type="checkbox" />
            </label>
          ))}
          {candidates.length === 0 && <div className="orf-modal-empty orf-text-secondary">{emptyLabel}</div>}
        </div>
        <div className="orf-modal-actions">
          <Button variant="secondary" type="button" onClick={closeModal}>取消</Button>
          <Button disabled={selectedMemberUserIds.length === 0 || submitting} type="submit">{submitLabel}</Button>
        </div>
      </form>
    </ModalFrame>
  );
}

function hasBlankRequiredValues(values: string[]) {
  return values.some((value) => value.trim().length === 0);
}

function NewResultModal({ objectiveId, source = "managerDefined" }: { objectiveId?: string; source?: "managerDefined" | "memberProposed" }) {
  const { closeModal, notify } = useUiFeedbackActions();
  const { state, createResult } = useOrfDomainData();
  const [selectedObjectiveId, setSelectedObjectiveId] = useState(objectiveId ?? state.objectives[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [submitting, setSubmitting] = useState(false);

  return (
    <ModalFrame title={source === "memberProposed" ? "提出指标" : "新增指标"}>
      <form
        className="orf-modal-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (hasBlankRequiredValues([selectedObjectiveId, title])) {
            notify("请填写所有必填字段");
            return;
          }
          if (submitting) return;
          setSubmitting(true);
          try {
            const ok = await createResult({ objectiveId: selectedObjectiveId, title: title.trim(), source });
            if (ok) closeModal();
          } finally {
            setSubmitting(false);
          }
        }}
      >
        <Field label="所属目标">
          <select className="orf-input orf-modal-input" required value={selectedObjectiveId} onChange={(event) => setSelectedObjectiveId(event.target.value)}>
            {state.objectives.map((objective) => <option key={objective.id} value={objective.id}>{objective.title}</option>)}
          </select>
        </Field>
        <Field label="指标标题">
          <input className="orf-input orf-modal-input" required value={title} onChange={(event) => setTitle(event.target.value)} />
        </Field>
        <div className="orf-modal-actions">
          <Button variant="secondary" type="button" onClick={closeModal}>取消</Button>
          <Button type="submit" disabled={submitting}>{source === "memberProposed" ? "提交指标" : "保存指标"}</Button>
        </div>
      </form>
    </ModalFrame>
  );
}
