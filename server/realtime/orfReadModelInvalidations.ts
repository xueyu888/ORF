import type { OrfReadModelInvalidation } from "@orf/contracts/types/realtime";
import { publishRealtimeReadModelInvalidation } from "./realtimeEventBus";

export type OrfDataInvalidationReason = OrfReadModelInvalidation["reason"];

export function publishOrfDataInvalidation({
  teamId,
  ...event
}: Omit<OrfReadModelInvalidation, "createdAt" | "id"> & { teamId: string }) {
  publishRealtimeReadModelInvalidation(teamId, event);
}

export function publishObjectiveInvalidation(input: {
  actorUserId?: string | null;
  reason: Extract<OrfDataInvalidationReason, `objective.${string}`>;
  objectiveId: string;
  teamId: string;
}) {
  publishOrfDataInvalidation({
    actorUserId: input.actorUserId,
    models: ["taskManagement", "bountyHall"],
    reason: input.reason,
    target: { id: input.objectiveId, type: "objective" },
    teamId: input.teamId,
  });
}
