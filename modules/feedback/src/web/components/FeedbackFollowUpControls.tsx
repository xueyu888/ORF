import { useFeedbackWebHost } from "../runtime";
import { FeedbackSelect } from "./controls";
import type { FeedbackCommandResolution } from "../../contracts";
import { feedbackResolutionLabel } from "../../contracts/labels";
import type { FeedbackAssigneeOption } from "../model/assigneeOptions";
import type { FeedbackFollowUpLifecycleChoice, FeedbackFollowUpLifecycleOption } from "../model/followUp";

const resolutionOptions: FeedbackCommandResolution[] = ["resolved", "not_needed", "cannot_resolve", "duplicate"];

export function FeedbackFollowUpControls({
  adminReason,
  administrativeTakeoverRequired,
  assigneeOptions,
  assigneeValue,
  canChangeAssignee,
  claimOnly,
  duplicateTargetFeedbackId,
  duplicateTargets,
  lifecycleChoice,
  lifecycleOptions,
  onAdminReasonChange,
  onAssigneeChange,
  onDuplicateTargetChange,
  onLifecycleChange,
  onResolutionChange,
  resolution,
}: {
  readonly adminReason: string;
  readonly administrativeTakeoverRequired: boolean;
  readonly assigneeOptions: readonly FeedbackAssigneeOption[];
  readonly assigneeValue: string;
  readonly canChangeAssignee: boolean;
  readonly claimOnly: boolean;
  readonly duplicateTargetFeedbackId: string;
  readonly duplicateTargets: readonly { readonly id: string; readonly title: string }[];
  readonly lifecycleChoice: FeedbackFollowUpLifecycleChoice;
  readonly lifecycleOptions: readonly FeedbackFollowUpLifecycleOption[];
  readonly onAdminReasonChange: (value: string) => void;
  readonly onAssigneeChange: (value: string) => void;
  readonly onDuplicateTargetChange: (value: string) => void;
  readonly onLifecycleChange: (value: FeedbackFollowUpLifecycleChoice) => void;
  readonly onResolutionChange: (value: FeedbackCommandResolution) => void;
  readonly resolution: FeedbackCommandResolution;
}) {
  const { SelectMenu } = useFeedbackWebHost().components;
  const showAdminReason = administrativeTakeoverRequired &&
    ["accept_verification", "reject_verification", "withdraw", "reopen"].includes(lifecycleChoice);

  return (
    <div className="feedback-follow-up-controls" aria-label="本次跟进设置">
      <SelectMenu
        ariaLabel="设置本次跟进状态"
        value={lifecycleChoice}
        options={[...lifecycleOptions]}
        onChange={onLifecycleChange}
      />
      {canChangeAssignee && (
        <SelectMenu
          ariaLabel="设置本次跟进负责人"
          searchable
          value={assigneeValue}
          options={[
            { value: "unchanged", label: "保持负责人" },
            ...(!claimOnly ? [{ value: "unassigned", label: "未指派" }] : []),
            ...assigneeOptions.map((item) => ({ value: item.id, label: item.name })),
          ]}
          onChange={onAssigneeChange}
        />
      )}
      {lifecycleChoice === "submit_verification" && (
        <FeedbackSelect
          label="处理结论"
          value={resolution}
          options={resolutionOptions.map((value) => ({ value, label: feedbackResolutionLabel[value] }))}
          onChange={onResolutionChange}
        />
      )}
      {lifecycleChoice === "submit_verification" && resolution === "duplicate" && (
        <FeedbackSelect
          label="重复问题"
          searchable
          value={duplicateTargetFeedbackId}
          options={[
            { value: "", label: "选择已关联问题" },
            ...duplicateTargets.map((target) => ({ value: target.id, label: target.title })),
          ]}
          onChange={onDuplicateTargetChange}
        />
      )}
      {showAdminReason && (
        <label>
          <span>代操作原因</span>
          <input value={adminReason} onChange={(event) => onAdminReasonChange(event.target.value)} placeholder="填写原因" />
        </label>
      )}
    </div>
  );
}
