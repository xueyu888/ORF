import { CheckCircle2, Send, UserPlus } from "lucide-react";
import type { FormEvent, ReactNode } from "react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { Button, actionButtonClassName } from "../../../components/ui";
import {
  canRequestObjectiveAlignment,
  latestOpenObjectiveAlignmentRequest,
  objectiveAlignmentNeedsWorkActionLabel,
  objectiveAlignmentNeedsWorkFeedback,
  objectiveAlignmentRequestActionLabel,
  objectiveAlignmentRequestKindLabel,
  objectiveAlignmentRequestStatusLabel,
} from "../../../domain/orfAlignment";
import { canPublishObjectiveByFlow, type objectiveFreezeReadinessAfterReestimate } from "../../../domain/orfLifecycle";
import type { ObjectiveAlignmentRequest, ObjectiveAlignmentRequestKind, OrfUser } from "../../../types/orf";
import type { ObjectiveNode } from "../model/types";
import { EmptySlot } from "./ChallengeTreeCells";
import type { AvatarStackPerson, RowHandlers } from "./treeShared";

export type AlignmentAction = {
  kind: ObjectiveAlignmentRequestKind;
  label: string;
};

export function alignmentActionForObjective(
  objective: ObjectiveNode["objective"],
  currentUser: OrfUser | null,
  requests: ObjectiveAlignmentRequest[],
): AlignmentAction | null {
  const kind =
    objective.flowStatus === "reestimating"
      ? "reestimateCompletion"
      : objective.flowStatus === "submitted"
        ? "acceptance"
        : objective.flowStatus === "frozen"
          ? "frozenReestimate"
          : null;
  if (!kind) return null;

  const existing = latestOpenObjectiveAlignmentRequest(objective.id, kind, requests);
  if (!canRequestObjectiveAlignment(objective, currentUser, kind, existing)) return null;

  return { kind, label: objectiveAlignmentRequestActionLabel(kind) };
}

export function AlignmentActionButton({
  action,
  objectiveId,
  onRequestAlignment,
}: {
  action: AlignmentAction;
  objectiveId: string;
  onRequestAlignment: RowHandlers["onRequestAlignment"];
}) {
  return (
    <button
      className={actionButtonClassName({ className: "orf-row-loot-action", size: "sm", variant: "secondary" })}
      type="button"
      title="申请与指挥官对齐，请约时间并定好会议室"
      onClick={() =>
        void onRequestAlignment(objectiveId, {
          kind: action.kind,
          note: "请和指挥官约时间，并定好会议室。",
        })
      }
    >
      {action.label}
    </button>
  );
}

export function ObjectiveFlowAction({
  disabled = false,
  freezeReadiness,
  group,
  handlers,
}: {
  disabled?: boolean;
  freezeReadiness: ReturnType<typeof objectiveFreezeReadinessAfterReestimate>;
  group: ObjectiveNode;
  handlers: RowHandlers;
}) {
  const objective = group.objective;
  if (!handlers.canManageFlow) return <EmptySlot />;

  const actions: ReactNode[] = [];

  if (handlers.canPublishObjective(objective) && canPublishObjectiveByFlow(objective)) {
    actions.push(
      <Button size="sm" variant="secondary" disabled={disabled} type="button" title={disabled ? "完成目标标题后可发布" : "发布到悬赏大厅"} onClick={() => void handlers.onPublishObjective(objective.id)}>
        <Send className="h-3.5 w-3.5" />
        发布
      </Button>,
    );
  }

  if (handlers.canRecruitObjective(objective)) {
    actions.push(
      <Button size="sm" variant="secondary" disabled={disabled} type="button" title={disabled ? "完成目标标题后可征召" : "征召挑战者"} onClick={() => handlers.onRecruitObjective(objective.id)}>
        <UserPlus className="h-3.5 w-3.5" />
        征召
      </Button>,
    );
  }

  if (handlers.canReinforceObjective(objective)) {
    actions.push(
      <Button size="sm" variant="secondary" disabled={disabled} type="button" title={disabled ? "完成目标标题后可加派" : "加派挑战者"} onClick={() => handlers.onReinforceObjective(objective.id)}>
        <UserPlus className="h-3.5 w-3.5" />
        加派
      </Button>,
    );
  }

  if (freezeReadiness.status === "ready") {
    actions.push(
      <Button size="sm" disabled={disabled} type="button" title={disabled ? "完成目标标题后可冻结" : "重估完成并冻结目标"} onClick={() => void handlers.onFreezeObjective(objective.id)}>
        <CheckCircle2 className="h-3.5 w-3.5" />
        冻结
      </Button>,
    );
  }

  if (actions.length === 0) return <EmptySlot />;

  return <div className="orf-flow-action-group">{actions.map((action, index) => <span key={index}>{action}</span>)}</div>;
}

export function ObjectiveReviewStrips({
  assignedChallengers,
  freezeReadiness,
  freezeUnavailableMessage,
  frozenReestimateAction,
  group,
  handlers,
  now,
  openAlignmentRequests,
  pendingApplications,
  showApplicationReview,
}: {
  assignedChallengers: AvatarStackPerson[];
  freezeReadiness: ReturnType<typeof objectiveFreezeReadinessAfterReestimate>;
  freezeUnavailableMessage: string | undefined;
  frozenReestimateAction: AlignmentAction | null;
  group: ObjectiveNode;
  handlers: RowHandlers;
  now: Date;
  openAlignmentRequests: ObjectiveAlignmentRequest[];
  pendingApplications: ObjectiveNode["objective"]["challengeApplications"];
  showApplicationReview: boolean;
}) {
  return (
    <>
      {frozenReestimateAction ? (
        <FrozenReestimateRequestStrip
          action={frozenReestimateAction}
          objectiveId={group.objective.id}
          onRequestAlignment={handlers.onRequestAlignment}
        />
      ) : null}

      {showApplicationReview && (
        <div className="orf-objective-admin-strip">
          <span className="orf-objective-admin-strip-label">挑战申请</span>
          {pendingApplications.map((application) => (
            <span key={application.id} className="orf-objective-application-pill">
              <span className="orf-objective-application-main">
                <span className="orf-admin-strip-strong orf-text-primary">{application.applicant}</span>
                {application.reason && <span className="orf-objective-application-reason">{application.reason}</span>}
              </span>
              <span className="orf-objective-application-actions">
                <button type="button" className={actionButtonClassName({ size: "sm", variant: "primary" })} onClick={() => void handlers.onApproveApplication(group.objective.id, application.id)}>
                  通过
                </button>
                <button type="button" className={actionButtonClassName({ size: "sm", variant: "danger" })} onClick={() => void handlers.onRejectApplication(group.objective.id, application.id)}>
                  拒绝
                </button>
              </span>
            </span>
          ))}
        </div>
      )}

      {assignedChallengers.length > 0 && (
        <div className="orf-objective-admin-strip">
          <span className="orf-objective-admin-strip-label">待响应征召</span>
          {assignedChallengers.map((person) => (
            <span key={person.userId ?? person.name} className="orf-objective-application-pill orf-objective-readonly-pill">
              <span className="orf-objective-application-main">
                <span className="orf-admin-strip-strong orf-text-primary">{person.name}</span>
                <span className="orf-objective-application-reason">已征召，等待接受</span>
              </span>
            </span>
          ))}
        </div>
      )}

      {handlers.canManageFlow && openAlignmentRequests.length > 0 && (
        <div className="orf-objective-admin-strip">
          <span className="orf-objective-admin-strip-label">阶段对齐</span>
          {openAlignmentRequests.map((request) => (
            <span key={request.id} className="orf-objective-application-pill">
              <span className="orf-objective-application-main">
                <span className="orf-admin-strip-strong orf-text-primary">{objectiveAlignmentRequestKindLabel(request.kind)}</span>
                <span className="orf-objective-application-reason">
                  {request.requestedBy} · {objectiveAlignmentRequestStatusLabel(request.status)}
                  {request.meetingRoom ? ` · ${request.meetingRoom}` : " · 约时间并定会议室"}
                  {request.note ? ` · ${request.note}` : ""}
                </span>
              </span>
              <span className="orf-objective-application-actions">
                {request.kind === "reestimateCompletion" ? (
                  <button
                    type="button"
                    className={actionButtonClassName({ size: "sm", variant: "primary" })}
                    disabled={freezeReadiness.status !== "ready"}
                    title={freezeReadiness.status === "ready" ? "重估完成并冻结目标" : freezeUnavailableMessage}
                    onClick={() => void handlers.onReviewAlignment(group.objective.id, request.id, { status: "completed" })}
                  >
                    完成并冻结
                  </button>
                ) : request.kind === "frozenReestimate" ? (
                  <FrozenReestimateApprovalControl
                    now={now}
                    objective={group.objective}
                    onReviewAlignment={handlers.onReviewAlignment}
                    request={request}
                  />
                ) : (
                  <Link className={actionButtonClassName({ size: "sm", variant: "primary" })} to={`/tasks/objectives/${group.objective.id}/loot`}>
                    去验收
                  </Link>
                )}
                <button
                  type="button"
                  className={actionButtonClassName({ size: "sm", variant: "danger" })}
                  onClick={() =>
                    void handlers.onReviewAlignment(group.objective.id, request.id, {
                      status: "needsWork",
                      commanderFeedback: objectiveAlignmentNeedsWorkFeedback(request.kind),
                    })
                  }
                >
                  {objectiveAlignmentNeedsWorkActionLabel(request.kind)}
                </button>
              </span>
            </span>
          ))}
        </div>
      )}
    </>
  );
}

function FrozenReestimateRequestStrip({
  action,
  objectiveId,
  onRequestAlignment,
}: {
  action: AlignmentAction;
  objectiveId: string;
  onRequestAlignment: RowHandlers["onRequestAlignment"];
}) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const trimmedReason = reason.trim();

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!trimmedReason || submitting) return;

    setSubmitting(true);
    try {
      const requested = await onRequestAlignment(objectiveId, {
        kind: action.kind,
        note: trimmedReason,
      });
      if (requested) setReason("");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="orf-objective-admin-strip orf-objective-reestimate-request-strip" data-no-row-edit="true">
      <span className="orf-objective-admin-strip-label">重新重估</span>
      <form className="orf-objective-reestimate-request-form" onSubmit={(event) => void submit(event)}>
        <input
          aria-label="重新重估理由"
          className="orf-objective-reestimate-reason-input"
          maxLength={200}
          onChange={(event) => setReason(event.target.value)}
          placeholder="说明需要重新重估的原因"
          type="text"
          value={reason}
        />
        <button
          className={actionButtonClassName({ size: "sm", variant: "secondary" })}
          disabled={!trimmedReason || submitting}
          type="submit"
        >
          {submitting ? "提交中" : objectiveAlignmentRequestActionLabel(action.kind)}
        </button>
      </form>
    </div>
  );
}

function FrozenReestimateApprovalControl({
  now,
  objective,
  onReviewAlignment,
  request,
}: {
  now: Date;
  objective: ObjectiveNode["objective"];
  onReviewAlignment: RowHandlers["onReviewAlignment"];
  request: ObjectiveAlignmentRequest;
}) {
  const [value, setValue] = useState(() =>
    request.confirmationDueAt ? isoToDateTimeLocalInput(request.confirmationDueAt) : defaultFrozenReestimateDueAtInput(objective.finalDueAt, now),
  );
  const max = finalDueAtDateTimeLocalMax(objective.finalDueAt);
  const disabled = !value;

  return (
    <span className="orf-objective-reestimate-approval">
      <input
        className="orf-objective-reestimate-due-input"
        max={max}
        min={dateToDateTimeLocalInput(now)}
        onChange={(event) => setValue(event.target.value)}
        type="datetime-local"
        value={value}
        aria-label="新的重估截止时间"
        title="新的重估截止时间，不能超过目标验收截止时间"
      />
      <button
        type="button"
        className={actionButtonClassName({ size: "sm", variant: "primary" })}
        disabled={disabled}
        title={disabled ? "先设置新的重估截止时间" : "批准并重新进入重估"}
        onClick={() => {
          const confirmationDueAt = dateTimeLocalInputToIso(value);
          void onReviewAlignment(objective.id, request.id, {
            status: "completed",
            confirmationDueAt,
          });
        }}
      >
        批准重开
      </button>
    </span>
  );
}

function padDateTimePart(value: number) {
  return String(value).padStart(2, "0");
}

function dateToDateTimeLocalInput(value: Date) {
  return [
    value.getFullYear(),
    "-",
    padDateTimePart(value.getMonth() + 1),
    "-",
    padDateTimePart(value.getDate()),
    "T",
    padDateTimePart(value.getHours()),
    ":",
    padDateTimePart(value.getMinutes()),
  ].join("");
}

function isoToDateTimeLocalInput(value: string | null | undefined) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "" : dateToDateTimeLocalInput(date);
}

function finalDueAtDateTimeLocalMax(finalDueAt: string | null | undefined) {
  return finalDueAt ? `${finalDueAt}T23:59` : undefined;
}

function defaultFrozenReestimateDueAtInput(finalDueAt: string | null | undefined, now: Date) {
  const maxDate = finalDueAt ? new Date(`${finalDueAt}T23:59:00`) : null;
  if (!maxDate || Number.isNaN(maxDate.getTime()) || maxDate.getTime() <= now.getTime()) return "";

  const proposed = new Date(now.getTime() + 60 * 60 * 1000);
  return dateToDateTimeLocalInput(proposed.getTime() <= maxDate.getTime() ? proposed : maxDate);
}

function dateTimeLocalInputToIso(value: string) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
