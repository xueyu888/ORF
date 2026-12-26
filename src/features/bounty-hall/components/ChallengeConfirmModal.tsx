import { Check, Send } from "lucide-react";
import { useState } from "react";
import { Dialog } from "../../../components/primitives";
import { Button } from "../../../components/ui";
import { BountyBadge } from "../BountyHallSkin";
import { bountyPointsLabel, resultCountLabel } from "../model/bountyHallItems";
import type { ChallengeConfirmTarget } from "../model/bountyHallTypes";

export function ChallengeConfirmModal({
  item,
  processing,
  onCancel,
  onConfirm,
}: {
  item: ChallengeConfirmTarget;
  processing: boolean;
  onCancel: () => void;
  onConfirm: (reason?: string) => void;
}) {
  const [reason, setReason] = useState("");
  const actionLabel = item.action === "accept" ? "接受挑战" : "申请挑战";
  const reasonRequired = !item.blocked && item.action === "apply";
  const reasonReady = !reasonRequired || reason.trim().length > 0;
  const title = item.blocked
    ? item.action === "accept"
      ? "指挥官不应该接受挑战"
      : "指挥官不应该申请挑战"
    : item.action === "accept"
      ? "接受后会进入你的挑战页"
      : "提交后等待指挥官确认";
  const description =
    item.blocked
      ? "指挥官可以完整查看悬赏大厅和操作区，但不能成为挑战者。这个动作不会提交，也不会改变申请、征召或挑战者关系。"
      : item.action === "accept"
      ? "接受挑战后会成为当前挑战者；目标进入重估，重估完成后由指挥官冻结。"
      : "写清你要承接这个目标的理由。提交后，所有人都能在悬赏大厅看到这条申请，指挥官确认后你的头像会挂到目标上。";

  return (
    <Dialog
      onClose={onCancel}
      title={title}
      subtitle={actionLabel}
      open
      mobileBottomSheet
      size="sm"
      footer={
        item.blocked ? (
          <Button onClick={onCancel}>我知道了</Button>
        ) : (
          <>
            <Button variant="secondary" onClick={onCancel} disabled={processing}>
              取消
            </Button>
            <Button onClick={() => onConfirm(reason)} loading={processing} disabled={!reasonReady}>
              {item.action === "accept" ? <Check className="h-4 w-4" /> : <Send className="h-4 w-4" />}
              {actionLabel}
            </Button>
          </>
        )
      }
    >
      <div className="bounty-confirm-summary">
        <h3>{item.item.objective.title}</h3>
        <span>{resultCountLabel(item.item)}</span>
        <BountyBadge tone="gold">{bountyPointsLabel(item.item)}</BountyBadge>
      </div>
      <p className="bounty-confirm-description">{description}</p>
      {reasonRequired && (
        <label className="bounty-application-reason-field">
          <span>申请理由</span>
          <textarea
            className="orf-input"
            data-autofocus="true"
            rows={4}
            maxLength={240}
            onChange={(event) => setReason(event.target.value)}
            placeholder="写明你为什么适合承接、准备如何推进、需要哪些协作..."
            value={reason}
          />
        </label>
      )}
    </Dialog>
  );
}
