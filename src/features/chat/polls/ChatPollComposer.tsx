import { CircleDot, ListChecks, Plus, ShieldCheck, UsersRound, X } from "lucide-react";
import { useState } from "react";
import { Dialog } from "../../../components/primitives/Dialog";
import { Button, IconButton } from "../../../components/ui";
import { CHAT_POLL_INPUT_CONTRACT } from "../../../domain/chatPollContract";
import {
  addChatPollDraftOption,
  chatPollDraftValidationMessage,
  chatPollSelectionModeLabel,
  chatPollVisibilityLabel,
  createInitialChatPollDraft,
  removeChatPollDraftOption,
  toChatPollCreateInput,
  updateChatPollDraftOption,
  type ChatPollCreateInput,
  type ChatPollDraft,
} from "./chatPollModel";

type ChatPollComposerProps = {
  onClose: () => void;
  onCreate: (input: ChatPollCreateInput) => Promise<void>;
};

export function ChatPollComposer({ onClose, onCreate }: ChatPollComposerProps) {
  const [draft, setDraft] = useState<ChatPollDraft>(createInitialChatPollDraft);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState(false);

  const submit = async () => {
    const validationMessage = chatPollDraftValidationMessage(draft);
    const input = toChatPollCreateInput(draft);
    if (validationMessage || !input) {
      setError(validationMessage ?? "投票内容无效");
      return;
    }
    setSubmitting(true);
    setError("");
    try {
      await onCreate(input);
      onClose();
    } catch (submitError) {
      setError(submitError instanceof Error ? submitError.message : "创建投票失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open
      size="md"
      title="创建投票"
      subtitle="提交前隐藏结果，投票后即可查看实时结果。结束前可以修改选择。"
      bodyClassName="orf-chat-poll-compose-body"
      closeLabel="关闭创建投票"
      closeOnEscape={!submitting}
      closeOnBackdropClick={!submitting}
      showCloseButton={!submitting}
      onClose={onClose}
      footer={(
        <>
          <Button type="button" variant="secondary" disabled={submitting} onClick={onClose}>取消</Button>
          <Button type="button" loading={submitting} onClick={() => void submit()}>创建投票</Button>
        </>
      )}
    >
      <label className="orf-chat-poll-question-field">
        <span>投票问题</span>
        <input
          className="orf-input"
          data-autofocus="true"
          type="text"
          maxLength={CHAT_POLL_INPUT_CONTRACT.maximumQuestionLength}
          value={draft.question}
          placeholder="想让大家决定什么？"
          onChange={(event) => setDraft((current) => ({ ...current, question: event.target.value }))}
        />
        <small>{draft.question.length}/{CHAT_POLL_INPUT_CONTRACT.maximumQuestionLength}</small>
      </label>

      <div className="orf-chat-poll-settings">
        <fieldset>
          <legend>选择方式</legend>
          <div className="orf-segmented-control">
            {(["single", "multiple"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                className="orf-segmented-option"
                aria-pressed={draft.selectionMode === mode}
                onClick={() => setDraft((current) => ({ ...current, selectionMode: mode }))}
              >
                {mode === "single" ? <CircleDot className="h-4 w-4" /> : <ListChecks className="h-4 w-4" />}
                {chatPollSelectionModeLabel(mode)}
              </button>
            ))}
          </div>
          <small>{draft.selectionMode === "single" ? "每人选择一项" : "每人可选择多项"}</small>
        </fieldset>

        <fieldset>
          <legend>结果可见性</legend>
          <div className="orf-segmented-control">
            {(["named", "anonymous"] as const).map((visibility) => (
              <button
                key={visibility}
                type="button"
                className="orf-segmented-option"
                aria-pressed={draft.visibility === visibility}
                onClick={() => setDraft((current) => ({ ...current, visibility }))}
              >
                {visibility === "named" ? <UsersRound className="h-4 w-4" /> : <ShieldCheck className="h-4 w-4" />}
                {chatPollVisibilityLabel(visibility)}
              </button>
            ))}
          </div>
          <small>{draft.visibility === "named" ? "投票后可查看人员明细" : "结束后也不显示人员"}</small>
        </fieldset>
      </div>

      <fieldset>
        <legend>选项</legend>
        {draft.options.map((option, index) => (
          <div className="orf-chat-poll-draft-option" key={option.id}>
            <span>{index + 1}</span>
            <input
              className="orf-input"
              type="text"
              maxLength={CHAT_POLL_INPUT_CONTRACT.maximumOptionLabelLength}
              value={option.label}
              placeholder={`选项 ${index + 1}`}
              aria-label={`选项 ${index + 1}`}
              onChange={(event) => setDraft((current) => updateChatPollDraftOption(current, option.id, event.target.value))}
            />
            <IconButton
              type="button"
              icon={X}
              label={`删除选项 ${index + 1}`}
              disabled={draft.options.length <= CHAT_POLL_INPUT_CONTRACT.minimumOptionCount}
              onClick={() => setDraft((current) => removeChatPollDraftOption(current, option.id))}
            />
          </div>
        ))}
        <Button
          type="button"
          variant="secondary"
          disabled={draft.options.length >= CHAT_POLL_INPUT_CONTRACT.maximumOptionCount}
          onClick={() => setDraft(addChatPollDraftOption)}
        >
          <Plus className="h-4 w-4" />
          添加选项
          <small>{draft.options.length}/{CHAT_POLL_INPUT_CONTRACT.maximumOptionCount}</small>
        </Button>
      </fieldset>

      {error && <div className="orf-chat-poll-error" role="alert">{error}</div>}
    </Dialog>
  );
}
