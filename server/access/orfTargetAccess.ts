import { db } from "../db/client";
import { requireFeedbackReferenceProvider } from "../references/feedbackReferenceRegistry";
import { runtimeScope, type RuntimeScope } from "../repositories/runtimeScope";

export {
  canEditResultDuringReestimate,
  canMutateObjectiveWorkItem,
  resolveObjectiveIdForWorkItem,
  resolveRuntimeScopeForWorkItem,
  type ObjectiveWorkItemActor,
  type ObjectiveWorkItemMutationOutcome,
  type ObjectiveWorkItemTarget,
} from "../modules/objectives/authorization";

export async function resolveRuntimeScopeForFeedback(feedbackId: string): Promise<RuntimeScope | null> {
  const storageId = (await requireFeedbackReferenceProvider().findTeamId(db, feedbackId))?.trim();
  return storageId ? runtimeScope(storageId) : null;
}
