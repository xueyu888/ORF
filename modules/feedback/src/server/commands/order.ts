import { and, eq, sql } from "drizzle-orm";
import type { FeedbackEditResult, FeedbackOrderInput } from "../../contracts";
import { deriveFeedbackCapabilities } from "../../domain";
import { entitySnapshot } from "../../infrastructure/database/feedbackSnapshot";
import { feedback } from "../../infrastructure/database/schema";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import { feedbackListOrderBy } from "../queries/listFilters";
import { feedbackWriteActor, publishFeedbackChangedAfterCommit, type FeedbackApplicationActor } from "./applicationCoreCommands";
import { lockFeedbackRows } from "./shared";

type Rank = Pick<typeof feedback.$inferSelect, "id" | "sortOrder">;
const step = 1024n;
const minRank = -(1n << 63n);
const maxRank = (1n << 63n) - 1n;

export function insertionIndex(rows: readonly Rank[], input: FeedbackOrderInput) {
  const before = input.beforeIssueId ? rows.findIndex(row => row.id === input.beforeIssueId) : -1;
  const after = input.afterIssueId ? rows.findIndex(row => row.id === input.afterIssueId) : rows.length;
  if ((input.beforeIssueId && before < 0) || (input.afterIssueId && after < 0) || before >= after) return null;
  if (!input.filtered) return before + 1 === after ? after : null;
  const down = input.anchorMode === "after_before";
  const anchor = rows[down ? before : after];
  if (!anchor || (anchor.sortOrder?.toString() ?? null) !== input.expectedAnchorSortOrder) return null;
  return down ? before + 1 : after;
}

// Keep the global order of hidden issues. A NULL predecessor requires ranking
// the unranked prefix up to the gap, but the remaining NULL tail can stay put.
export function assignRanks(rows: Rank[], index: number, id: string) {
  const left = rows[index - 1]?.sortOrder;
  const right = rows[index]?.sortOrder;
  if (left != null && right != null && right - left >= 2n) {
    return [{ id, sortOrder: left + (right - left) / 2n }];
  }
  if (left === undefined && right != null && right >= minRank + step) return [{ id, sortOrder: right - step }];
  if (right === undefined && left != null && left <= maxRank - step) return [{ id, sortOrder: left + step }];

  rows.splice(index, 0, { id, sortOrder: null });
  let start = Math.max(0, index - 1);
  let end = Math.min(rows.length, index + 2);
  while (start > 0 && rows[start - 1].sortOrder === null) start--;
  for (;;) {
    const lower = rows[start - 1]?.sortOrder;
    const upper = rows[end]?.sortOrder;
    const length = BigInt(end - start);
    const first = lower != null ? lower + step : upper != null && upper <= step * length ? upper - step * length : step;
    const last = first + (length - 1n) * step;
    if (first >= minRank && last <= maxRank && (upper == null || last < upper)) {
      return rows.slice(start, end).map((row, i) => ({ id: row.id, sortOrder: first + BigInt(i) * step }));
    }
    if (last > maxRank && start > 0) start--;
    else end++;
  }
}

export async function updateIssueOrder(
  ports: FeedbackServerApplicationPorts, feedbackId: string, input: FeedbackOrderInput, actor: FeedbackApplicationActor,
): Promise<FeedbackEditResult> {
  const writer = feedbackWriteActor(actor);
  const { teamId } = writer;
  if ((!input.beforeIssueId && !input.afterIssueId) ||
    (input.filtered && (!input.anchorMode || input.expectedAnchorSortOrder === undefined ||
      !(input.anchorMode === "after_before" ? input.beforeIssueId : input.afterIssueId)))) {
    return { status: "invalid", message: "请指定有效的排序邻居与锚点" };
  }
  const result = await ports.database.transaction(async (tx): Promise<FeedbackEditResult> => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('feedback_sort:' || ${teamId}))`);
    const rows = await tx.select({ id: feedback.id, sortOrder: feedback.sortOrder }).from(feedback)
      .where(eq(feedback.teamId, teamId)).orderBy(...feedbackListOrderBy("manual"));
    const currentIndex = rows.findIndex(row => row.id === feedbackId);
    if (currentIndex < 0) return { status: "notFound" };
    rows.splice(currentIndex, 1);
    const index = insertionIndex(rows, input);
    if (index === null) return { status: "conflict" };
    const ranks = assignRanks(rows, index, feedbackId);
    const locked = await lockFeedbackRows(tx, teamId, ranks.map(row => row.id));
    const current = locked.get(feedbackId);
    if (!current || locked.size !== ranks.length || current.version !== input.expectedVersion) return { status: "conflict" };
    if (!deriveFeedbackCapabilities({ actor: writer, feedback: entitySnapshot(current) }).canSetPriority) {
      return { status: "forbidden" };
    }
    const version = current.version + 1;
    const neighbors = ranks.filter(rank => rank.id !== feedbackId && rank.sortOrder !== locked.get(rank.id)?.sortOrder);
    if (neighbors.length) {
      const values = neighbors.map(row => ({ id: row.id, rank: row.sortOrder.toString() }));
      await tx.execute(sql`update ${feedback} as issue set sort_order = ranks.rank
        from jsonb_to_recordset(${JSON.stringify(values)}::jsonb) as ranks(id text, rank bigint)
        where issue.team_id = ${teamId} and issue.id = ranks.id`);
    }
    const { sortOrder } = ranks.find(rank => rank.id === feedbackId)!;
    await tx.update(feedback).set({ version, sortOrder })
      .where(and(eq(feedback.id, feedbackId), eq(feedback.teamId, teamId)));
    return { status: "ok", changed: true, stage: current.stage, version };
  });
  if (result.status === "ok") {
    await publishFeedbackChangedAfterCommit(ports, { actorUserId: actor.id, feedbackId, scope: actor.scope });
  }
  return result;
}
