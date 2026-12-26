import { and, eq } from "drizzle-orm";
import { objectives } from "../../db/schema";
import { resolveUnitOfWork } from "../../db/unitOfWork";
import { runtimeScope } from "../../repositories/runtimeScope";
import { registerCommentTargetAdapter, type CommentTargetActor, type CommentTargetSnapshot } from "../comments/targetRegistry";
import {
  canMutateObjectiveComment,
  canReadObjectiveComment,
  resolveObjectiveWorkItemTarget,
  type ObjectiveWorkItemTarget,
} from "./authorization";

const challengeAnchors = {
  objective: "objective",
  result: "bounty",
  task: "action",
  subtask: "subAction",
} satisfies Record<ObjectiveWorkItemTarget["type"], string>;

export const legacyCommentTargetTypes = Object.keys(challengeAnchors) as readonly (keyof typeof challengeAnchors)[];

function objectiveActor(actor: CommentTargetActor) {
  return { ...actor, scope: actor.scope ? runtimeScope(actor.scope.storageScopeId) : null };
}

function parentObjectiveId(target: CommentTargetSnapshot) {
  if (!("objectiveId" in target) || typeof target.objectiveId !== "string") {
    throw new Error("Missing objective for legacy comment target");
  }
  return target.objectiveId;
}

let registered = false;

export function registerLegacyCommentTargets() {
  if (registered) return;
  for (const type of legacyCommentTargetTypes) {
    registerCommentTargetAdapter({
      protocolVersion: 1,
      type,
      invalidationModel: "taskManagement",
      async resolve(targetId) {
        const item = await resolveObjectiveWorkItemTarget({ type, id: targetId });
        return item && { ...item, targetId, targetType: type };
      },
      canRead: (actor, target) => canReadObjectiveComment(objectiveActor(actor), parentObjectiveId(target)),
      canComment: (actor, target) => canMutateObjectiveComment(objectiveActor(actor), parentObjectiveId(target)),
      async lockForComment(unitOfWork, target) {
        const [row] = await resolveUnitOfWork(unitOfWork)
          .select({ id: objectives.id })
          .from(objectives)
          .where(and(eq(objectives.teamId, target.storageScopeId), eq(objectives.id, parentObjectiveId(target))))
          .for("update");
        return Boolean(row);
      },
      href(targetId, commentId) {
        const query = commentId?.trim() ? `?comment=${encodeURIComponent(commentId.trim())}` : "";
        return `/tasks${query}#${challengeAnchors[type]}:${encodeURIComponent(targetId)}`;
      },
    });
  }
  registered = true;
}
