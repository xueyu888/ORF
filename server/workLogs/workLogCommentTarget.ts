import { resolveWorkLogAccess, workLogTargetVisibleSql } from "./workLogAccess";
import { workLogEntryClassification } from "@orf/contracts/domain/orfWorkLogs";
import { sqlText } from "../access/resourceAudience";
import { and, eq, sql } from "drizzle-orm";
import {
  listCommentThreads,
  registerCommentTargetAdapter,
  type CommentTargetAccess,
  type CommentTargetActor,
  type CommentTargetAdapter,
  type CommentTargetSnapshot,
} from "../modules/comments";
import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import { db } from "../db/client";
import { resolveUnitOfWork } from "../db/unitOfWork";
import { workLogEntries } from "../db/schema";

let registered = false;

function actorScopeId(actor: CommentTargetActor) {
  return actor.scope?.storageScopeId.trim() ?? "";
}

async function canUseWorkLogCommentTarget(actor: CommentTargetActor, target: CommentTargetSnapshot): Promise<CommentTargetAccess> {
  const storageScopeId = actorScopeId(actor);
  if (!storageScopeId || storageScopeId !== target.storageScopeId) {
    return "notFound";
  }
  if (!await resolveWorkLogAccess(storageScopeId, target.targetId, actor.id)) return "notFound";
  return actor.role === "admin" || actor.role === "member" ? "allowed" : "forbidden";
}

export function listWorkLogComments(teamId: string, viewerId: string, entryIds: string[]) {
  return listCommentThreads({
    teamId,
    targetTypes: ["workLog"],
    targetIds: entryIds,
    visible: sql.raw(workLogTargetVisibleSql(
      "comment_threads.target_id",
      "comment_threads.team_id",
      sqlText(viewerId),
    )),
  });
}

async function resolveWorkLogCommentTarget(targetId: string): Promise<CommentTargetSnapshot | null> {
  const [entry] = await db
    .select({
      id: workLogEntries.id,
      teamId: workLogEntries.teamId,
      authorNameSnapshot: workLogEntries.authorNameSnapshot,
      workDate: workLogEntries.workDate,
      objectiveIdSnapshot: workLogEntries.objectiveIdSnapshot,
      objectiveTitleSnapshot: workLogEntries.objectiveTitleSnapshot,
      categoryIdSnapshot: workLogEntries.categoryIdSnapshot,
      categoryNameSnapshot: workLogEntries.categoryNameSnapshot,
    })
    .from(workLogEntries)
    .where(eq(workLogEntries.id, targetId))
    .limit(1);

  return entry
    ? {
        storageScopeId: entry.teamId,
        targetId: entry.id,
        targetType: "workLog",
        title: `${entry.authorNameSnapshot} · ${entry.workDate} · ${workLogEntryClassification(entry).title}`,
      }
    : null;
}

async function lockWorkLogCommentTarget(unitOfWork: OrfUnitOfWorkToken, target: CommentTargetSnapshot) {
  const database = resolveUnitOfWork(unitOfWork);
  const [entry] = await database
    .select({ id: workLogEntries.id })
    .from(workLogEntries)
    .where(and(eq(workLogEntries.teamId, target.storageScopeId), eq(workLogEntries.id, target.targetId)))
    .limit(1)
    .for("update");
  return Boolean(entry);
}

const workLogCommentTargetAdapter: CommentTargetAdapter = {
  invalidationModel: "workLogs",
  protocolVersion: 1,
  type: "workLog",
  canComment: async (actor, target) => canUseWorkLogCommentTarget(actor, target),
  canRead: async (actor, target) => canUseWorkLogCommentTarget(actor, target),
  async mentionableUserIds(actor, target) {
    const access = await resolveWorkLogAccess(target.storageScopeId, target.targetId, actor.id);
    return access ? access.audience?.readerUserIds ?? null : [];
  },
  href(targetId, commentId) {
    const query = new URLSearchParams({ entry: targetId, view: "today" });
    if (commentId?.trim()) {
      query.set("comment", commentId.trim());
    }
    return `/work-logs?${query.toString()}`;
  },
  lockForComment: lockWorkLogCommentTarget,
  resolve: resolveWorkLogCommentTarget,
};

export function registerWorkLogCommentTargetAdapter() {
  if (registered) return;
  registerCommentTargetAdapter(workLogCommentTargetAdapter);
  registered = true;
}
