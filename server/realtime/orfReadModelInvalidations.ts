import type { OrfReadModelInvalidation } from "@orf/contracts/types/realtime";
import { publishRealtimeReadModelInvalidation } from "./realtimeEventBus";

export type OrfDataInvalidationReason = OrfReadModelInvalidation["reason"];

export function publishOrfDataInvalidation({
  teamId,
  ...event
}: Omit<OrfReadModelInvalidation, "createdAt" | "id"> & { teamId: string }) {
  publishRealtimeReadModelInvalidation(teamId, event);
}
