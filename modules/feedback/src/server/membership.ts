import { isActiveFeedbackHuman, type FeedbackActorSnapshot, type FeedbackWebUser } from "../contracts";
import type { FeedbackUserDirectoryPort } from "./applicationPorts";
import type { FeedbackWriteActor, FeedbackWriteClient } from "./commands/types";

export function activeFeedbackActors(teamId: string, users: readonly FeedbackWebUser[]): FeedbackActorSnapshot[] {
  return users.filter(isActiveFeedbackHuman).map(({ id, authLinked, role, status }) => ({
    id, authLinked, role, status, teamId,
  }));
}

export async function checkFeedbackAssignmentMembers(
  tx: FeedbackWriteClient,
  actor: FeedbackWriteActor,
  assigneeIds: readonly (string | null)[] | "verification",
  listActiveMembers: FeedbackUserDirectoryPort["listActiveMembers"],
) {
  const teamId = actor.teamId.trim();
  if (!isActiveFeedbackHuman(actor)) return { status: "forbidden" } as const;
  const required = new Set([actor.id]);
  if (assigneeIds !== "verification") {
    for (const id of assigneeIds) if (id !== null) required.add(id);
  }
  const members = await listActiveMembers({ storageScopeId: teamId }, tx, assigneeIds === "verification" ? undefined : [...required]);
  const eligible = new Map(members
    .filter((user) => user.teamId === teamId && isActiveFeedbackHuman(user))
    .map((user) => [user.id, user]));
  const currentActor = eligible.get(actor.id);
  if (!currentActor) return { status: "forbidden" } as const;
  for (const id of required) {
    if (!eligible.has(id)) return { status: "invalidAssignee" } as const;
  }
  return { status: "ok", actor: currentActor, members: [...eligible.values()] } as const;
}
