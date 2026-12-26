import { clsx } from "clsx";
import { ListFilter, UsersRound } from "lucide-react";
import { useState } from "react";
import { Dialog } from "../../../components/primitives/Dialog";
import { Tabs } from "../../../components/primitives/Tabs";
import { EmptyState } from "../../../components/ui";
import { UserAvatar } from "../../../components/UserAvatar";
import type { ChatPollOption, ChatPollParticipant } from "../../../types/orf";

type ChatPollDetailsProps = {
  currentUserId?: string;
  onClose: () => void;
  options: readonly ChatPollOption[];
  participants: readonly ChatPollParticipant[];
};

type ChatPollDetailsView = "option" | "participant";

export function ChatPollDetails({ currentUserId, onClose, options, participants }: ChatPollDetailsProps) {
  const [view, setView] = useState<ChatPollDetailsView>("option");
  const optionLabels = new Map(options.map((option) => [option.id, option.label]));

  return (
    <Dialog
      open
      title="投票明细"
      subtitle={`非匿名投票 · ${participants.length} 人参与`}
      closeLabel="关闭投票明细"
      onClose={onClose}
    >
      <Tabs<ChatPollDetailsView>
        ariaLabel="投票明细查看方式"
        items={[
          { value: "option", label: "按选项", icon: <ListFilter className="h-4 w-4" /> },
          { value: "participant", label: "按参与人", icon: <UsersRound className="h-4 w-4" /> },
        ]}
        value={view}
        onChange={setView}
      />
      <div role="tabpanel" aria-label={view === "option" ? "按选项" : "按参与人"}>
        {view === "option" ? options.map((option) => {
          const voters = participants.filter((participant) => participant.optionIds.includes(option.id));
          return (
            <article className="orf-chat-poll-detail-group" key={option.id}>
              <header><strong>{option.label}</strong><span>{voters.length} 票</span></header>
              {voters.length > 0 ? (
                <div className="orf-chat-poll-voter-list">
                  {voters.map((participant) => <ParticipantIdentity currentUserId={currentUserId} key={participant.userId} participant={participant} />)}
                </div>
              ) : <span>暂无投票</span>}
            </article>
          );
        }) : participants.length > 0 ? participants.map((participant) => (
          <article className="orf-chat-poll-participant-row" key={participant.userId}>
            <ParticipantIdentity currentUserId={currentUserId} participant={participant} />
            <ul>
              {participant.optionIds.map((optionId) => {
                const label = optionLabels.get(optionId);
                return label ? <li key={optionId}>{label}</li> : null;
              })}
            </ul>
          </article>
        )) : (
          <EmptyState title="没有参与记录" description="这次投票还没有人提交选择。" />
        )}
      </div>
    </Dialog>
  );
}

function ParticipantIdentity({ currentUserId, participant }: { currentUserId?: string; participant: ChatPollParticipant }) {
  const current = participant.userId === currentUserId;
  return (
    <div className={clsx("orf-chat-poll-participant", current && "is-current-user")}>
      <UserAvatar aria-hidden="true" avatarUrl={participant.avatarUrl} name={participant.name} size="sm" />
      <strong>{current ? `${participant.name}（你）` : participant.name}</strong>
    </div>
  );
}
