import type { Objective, OrfUser } from "../../../types/orf";
import { isObjectiveChallenger } from "../../../domain/orfObjectiveParticipants";

export function canViewObjectiveRecord(objective: Objective | undefined, currentUser: OrfUser | null | undefined) {
  if (!currentUser) return false;
  if (currentUser.role === "admin") return true;
  if (!objective) return false;
  return isObjectiveChallenger(objective, currentUser.id);
}
