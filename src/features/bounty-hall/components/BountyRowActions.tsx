import { ArrowRight, Check, Send } from "lucide-react";
import type { ChallengeApplicationStatus } from "../../../types/orf";
import { Button } from "../../../components/ui";

export function BountyRowActions({
  canApply,
  currentApplicationStatus,
  isCurrentChallenger,
  isRecruitment,
  openable,
  processing,
  onAccept,
  onApply,
  onOpenChallengeWork,
  onOpenObjective,
}: {
  canApply: boolean;
  currentApplicationStatus: ChallengeApplicationStatus | null;
  isCurrentChallenger: boolean;
  isRecruitment: boolean;
  openable: boolean;
  processing: boolean;
  onAccept: () => void;
  onApply: () => void;
  onOpenChallengeWork: () => void;
  onOpenObjective: () => void;
}) {
  if (isRecruitment) {
    return (
      <Button onClick={onAccept} loading={processing} disabled={!canApply}>
        <Check aria-hidden="true" />
        接受挑战
      </Button>
    );
  }

  if (isCurrentChallenger || currentApplicationStatus === "approved") {
    return (
      <Button variant="primary" onClick={onOpenChallengeWork} disabled={processing}>
        <ArrowRight aria-hidden="true" />
        进入目标
      </Button>
    );
  }

  if (currentApplicationStatus === "pending") {
    return <span className="bounty-action-note">申请中</span>;
  }

  const declined = currentApplicationStatus === "declined";
  return (
    <>
      {declined && <span className="bounty-action-note">未通过</span>}
      {canApply ? (
        <Button onClick={onApply} loading={processing}>
          <Send aria-hidden="true" />
          {declined ? "再次申请" : "申请挑战"}
        </Button>
      ) : openable ? (
        <Button variant="secondary" onClick={onOpenObjective} disabled={processing}>
          <ArrowRight aria-hidden="true" />
          查看目标
        </Button>
      ) : !declined && <span className="bounty-action-note">暂无操作</span>}
    </>
  );
}
