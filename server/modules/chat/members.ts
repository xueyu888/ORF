import type { ChatChannel, ChatUser } from "@orf/contracts/types/orf";
import { publishChatChannelRealtime } from "../../chat/chatChannelRealtime";
import { pool } from "../../db/client";
import {
  type ChatActor,
  type Outcome,
  ok,
  storageTeamId,
} from "../../repositories/chatRepositoryModel";
import {
  addChannelMembersInternal,
  canManageChannel,
  getChannelRecipientIds,
  getVisibleChannel,
  listActiveTeamUsers,
  loadUsersByIds,
} from "./shared";

export async function listChatUsers(actor: ChatActor): Promise<ChatUser[]> {
  if (!actor.canRead) {
    return [];
  }
  return listActiveTeamUsers(storageTeamId(actor));
}

export async function addChatChannelMembers(
  channelId: string,
  memberUserIds: string[],
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, channelId);
  if (!channel) return { status: "notFound" };
  if (channel.systemKind) return { status: "forbidden" };
  if (channel.type !== "private") return { status: "forbidden" };
  if (!(await canManageChannel(actor, channelId))) return { status: "forbidden" };

  await addChannelMembersInternal({ channelId, memberUserIds, teamId: storageTeamId(actor) });
  const updated = await getVisibleChannel(actor, channelId);
  if (!updated) return { status: "notFound" };
  const recipients = await getChannelRecipientIds(storageTeamId(actor), channelId);
  publishChatChannelRealtime({
    eventType: "member.changed",
    teamId: storageTeamId(actor),
    channelId,
    actorUserId: actor.id,
    recipientUserIds: recipients,
  });
  return ok({ channel: updated });
}

export async function removeChatChannelMember(
  channelId: string,
  userId: string,
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel | null }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, channelId);
  if (!channel) return { status: "notFound" };
  if (channel.systemKind) return { status: "forbidden" };
  if (channel.type !== "private") return { status: "forbidden" };
  const selfLeave = userId === actor.id;
  if (!selfLeave && !(await canManageChannel(actor, channelId))) return { status: "forbidden" };

  const target = channel.members.find((member) => member.userId === userId);
  if (!target) return { status: "notFound" };
  if (target.role === "owner" && channel.members.filter((member) => member.role === "owner").length <= 1 && !selfLeave) {
    return { status: "forbidden" };
  }

  await pool.query("DELETE FROM chat_channel_members WHERE channel_id = $1 AND user_id = $2", [channelId, userId]);
  const recipients = Array.from(new Set([...(await getChannelRecipientIds(storageTeamId(actor), channelId)), userId]));
  const updated = selfLeave ? null : await getVisibleChannel(actor, channelId);
  publishChatChannelRealtime({
    eventType: "member.changed",
    teamId: storageTeamId(actor),
    channelId,
    actorUserId: actor.id,
    recipientUserIds: recipients,
  });
  return ok({ channel: updated });
}

export async function listChatMentionableUsers(
  channelId: string,
  actor: ChatActor,
): Promise<Outcome<{ users: ChatUser[] }>> {
  if (!actor.canRead) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, channelId);
  if (!channel) return { status: "notFound" };
  if (channel.type === "public") {
    return ok({ users: await listActiveTeamUsers(storageTeamId(actor)) });
  }
  const memberIds = channel.members.map((member) => member.userId);
  const usersById = await loadUsersByIds(storageTeamId(actor), memberIds);
  return ok({ users: memberIds.map((id) => usersById.get(id)).filter((user): user is ChatUser => Boolean(user)) });
}
