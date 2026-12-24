import type { ChatChannel, ChatMessage } from "@orf/contracts/types/orf";
import { publishChatMessageMutationRealtime } from "../../chat/chatMessageRealtime";
import { closeChatPoll, replaceChatPollVote } from "../../chat/chatPollRepository";
import { pool } from "../../db/client";
import { withPgTransaction } from "../../db/unitOfWork";
import {
  type ChatActor,
  type Outcome,
  nowIso,
  ok,
  storageTeamId,
} from "../../repositories/chatRepositoryModel";
import {
  createChatMessageAcknowledgementRequestRows,
  getChannelRecipientIds,
  getMessageById,
  getRawMessage,
  getVisibleChannel,
  hasReadableChannel,
} from "./shared";

async function chatPollMutationResponse(
  input: { channelId: string; messageId: string },
  actor: ChatActor,
  mutation: Awaited<ReturnType<typeof replaceChatPollVote>>,
): Promise<Outcome<{ channel: ChatChannel; message: ChatMessage }>> {
  if (mutation.status !== "ok") return mutation;
  const [message, channel, recipientUserIds] = await Promise.all([
    getMessageById(actor, input.messageId),
    getVisibleChannel(actor, input.channelId),
    getChannelRecipientIds(storageTeamId(actor), input.channelId),
  ]);
  if (!message || !channel) return { status: "notFound" };
  publishChatMessageMutationRealtime({
    actorUserId: mutation.visibility === "anonymous" ? null : actor.id,
    channelId: input.channelId,
    eventType: "message.updated",
    messageId: input.messageId,
    recipientUserIds,
    rootMessageId: mutation.rootMessageId,
    teamId: storageTeamId(actor),
  });
  return ok({ channel, message });
}

export async function setChatPollVote(
  input: { channelId: string; messageId: string; optionIds: string[] },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel; message: ChatMessage }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const mutation = await replaceChatPollVote({
    actorUserId: actor.id,
    channelId: input.channelId,
    messageId: input.messageId,
    optionIds: input.optionIds,
    teamId: storageTeamId(actor),
  });
  return chatPollMutationResponse(input, actor, mutation);
}

export async function endChatPoll(
  input: { channelId: string; messageId: string },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel; message: ChatMessage }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const mutation = await closeChatPoll({
    actorUserId: actor.id,
    channelId: input.channelId,
    messageId: input.messageId,
    teamId: storageTeamId(actor),
  });
  return chatPollMutationResponse(input, actor, mutation);
}

export async function requestChatMessageAcknowledgement(
  input: { channelId: string; messageId: string },
  actor: ChatActor,
): Promise<Outcome<{ channel: ChatChannel; message: ChatMessage }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const channel = await getVisibleChannel(actor, input.channelId);
  if (!channel) return { status: "notFound" };
  if (channel.archivedAt || channel.systemKind) return { status: "forbidden" };
  const message = await getRawMessage(actor, input.messageId);
  if (!message || message.channel_id !== input.channelId || message.deleted_at) return { status: "notFound" };
  if (message.source === "system" || message.root_message_id !== null) return { status: "invalid" };
  if (message.author_user_id !== actor.id) return { status: "forbidden" };

  const teamId = storageTeamId(actor);
  const now = nowIso();
  await withPgTransaction(async (client) => {
    await createChatMessageAcknowledgementRequestRows(client, {
      channelId: input.channelId,
      messageId: input.messageId,
      requestedAt: now,
      requestedByUserId: actor.id,
      teamId,
    });
  });

  const updated = await getMessageById(actor, input.messageId);
  const updatedChannel = await getVisibleChannel(actor, input.channelId);
  if (!updated || !updatedChannel) return { status: "notFound" };
  const recipients = await getChannelRecipientIds(teamId, input.channelId);
  publishChatMessageMutationRealtime({
    eventType: "message.updated",
    teamId,
    channelId: input.channelId,
    actorUserId: actor.id,
    messageId: input.messageId,
    rootMessageId: null,
    recipientUserIds: recipients,
  });
  return ok({ channel: updatedChannel, message: updated });
}

export async function setChatReaction(
  input: { channelId: string; emojiName: string; messageId: string; reacting: boolean },
  actor: ChatActor,
): Promise<Outcome<{ message: ChatMessage; reactionChanged: boolean }>> {
  if (!actor.canRead || !actor.canWrite) return { status: "forbidden" };
  const emojiName = input.emojiName.trim().slice(0, 80);
  if (!emojiName) return { status: "invalid" };
  if (!(await hasReadableChannel(actor, input.channelId))) return { status: "notFound" };
  const message = await getRawMessage(actor, input.messageId);
  if (!message || message.channel_id !== input.channelId || message.deleted_at) return { status: "notFound" };

  const mutation = input.reacting
    ? await pool.query(
      `
        INSERT INTO chat_message_reactions (message_id, user_id, emoji_name, created_at)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (message_id, user_id, emoji_name) DO NOTHING
      `,
      [input.messageId, actor.id, emojiName, nowIso()],
    )
    : await pool.query("DELETE FROM chat_message_reactions WHERE message_id = $1 AND user_id = $2 AND emoji_name = $3", [
      input.messageId,
      actor.id,
      emojiName,
    ]);
  const reactionChanged = mutation.rowCount === 1;

  const updated = await getMessageById(actor, input.messageId);
  if (!updated) return { status: "notFound" };
  if (reactionChanged) {
    const recipients = await getChannelRecipientIds(storageTeamId(actor), input.channelId);
    publishChatMessageMutationRealtime({
      eventType: "reaction.changed",
      teamId: storageTeamId(actor),
      channelId: input.channelId,
      actorUserId: actor.id,
      messageId: input.messageId,
      rootMessageId: updated.rootMessageId ?? null,
      recipientUserIds: recipients,
    });
  }
  return ok({ message: updated, reactionChanged });
}
