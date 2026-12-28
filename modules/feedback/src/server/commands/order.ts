import { and, asc, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { FeedbackEditResult, FeedbackOrderInput } from "../../contracts";
import { deriveFeedbackCapabilities } from "../../domain";
import { entitySnapshot, feedbackSchedule } from "../../infrastructure/database/feedbackSnapshot";
import { feedback } from "../../infrastructure/database/schema";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import { feedbackListOrderBy } from "../queries/listFilters";
import { feedbackWriteActor, publishFeedbackChangedAfterCommit, type FeedbackApplicationActor } from "./applicationCoreCommands";
import { lockFeedbackRows } from "./shared";
import type { FeedbackWriteClient } from "./types";

type Rank = Pick<typeof feedback.$inferSelect, "id" | "sortOrder">;
type ManualRow = Pick<typeof feedback.$inferSelect, "id" | "sortOrder" | "issueNumber">;
type LocalizedRankOutcome =
  | { readonly status: "notFound" }
  | { readonly status: "conflict" }
  | { readonly status: "ranks"; readonly ranks: Array<{ id: string; sortOrder: bigint }> }
  | { readonly status: "fallback" };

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
  const fastRanks = fastRankBetween(id, left, right);
  if (fastRanks) return fastRanks;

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

function compareManualOrder(left: ManualRow, right: ManualRow) {
  if (left.id === right.id) return 0;
  if (left.sortOrder !== right.sortOrder) {
    if (left.sortOrder === null) return 1;
    if (right.sortOrder === null) return -1;
    return left.sortOrder < right.sortOrder ? -1 : 1;
  }
  if (left.issueNumber !== right.issueNumber) return right.issueNumber - left.issueNumber;
  return left.id < right.id ? 1 : -1;
}

function manualAfterCondition(row: ManualRow) {
  const later = sql`(${feedback.issueNumber}, ${feedback.id}) < (${row.issueNumber}, ${row.id})`;
  if (row.sortOrder === null) return and(isNull(feedback.sortOrder), later)!;
  const rank = row.sortOrder.toString();
  return or(
    isNull(feedback.sortOrder),
    sql`${feedback.sortOrder} > ${rank}::bigint`,
    and(sql`${feedback.sortOrder} = ${rank}::bigint`, later),
  )!;
}

function manualBeforeCondition(row: ManualRow) {
  const earlier = sql`(${feedback.issueNumber}, ${feedback.id}) > (${row.issueNumber}, ${row.id})`;
  if (row.sortOrder === null) {
    return or(isNotNull(feedback.sortOrder), and(isNull(feedback.sortOrder), earlier))!;
  }
  const rank = row.sortOrder.toString();
  return or(
    sql`${feedback.sortOrder} < ${rank}::bigint`,
    and(sql`${feedback.sortOrder} = ${rank}::bigint`, earlier),
  )!;
}

async function findAdjacentManualRow(
  tx: FeedbackWriteClient,
  teamId: string,
  excludeId: string,
  direction: "before" | "after",
  anchor: ManualRow,
): Promise<ManualRow | null> {
  const [row] = await tx
    .select({ id: feedback.id, sortOrder: feedback.sortOrder, issueNumber: feedback.issueNumber })
    .from(feedback)
    .where(and(
      eq(feedback.teamId, teamId),
      ne(feedback.id, excludeId),
      direction === "after" ? manualAfterCondition(anchor) : manualBeforeCondition(anchor),
    ))
    .orderBy(...(direction === "after"
      ? feedbackListOrderBy("manual")
      : [sql`${feedback.sortOrder} desc nulls first`, asc(feedback.issueNumber), asc(feedback.id)]))
    .limit(1);
  return row ?? null;
}

function fastRankBetween(
  feedbackId: string,
  left: bigint | null | undefined,
  right: bigint | null | undefined,
): Array<{ id: string; sortOrder: bigint }> | null {
  if (left != null && right != null && right - left >= 2n) {
    return [{ id: feedbackId, sortOrder: left + (right - left) / 2n }];
  }
  if (left === undefined && right != null && right >= minRank + step) {
    return [{ id: feedbackId, sortOrder: right - step }];
  }
  if ((right === undefined || right === null) && left != null && left <= maxRank - step) {
    return [{ id: feedbackId, sortOrder: left + step }];
  }
  return null;
}

async function resolveLocalizedRanks(
  tx: FeedbackWriteClient,
  teamId: string,
  feedbackId: string,
  input: FeedbackOrderInput,
): Promise<LocalizedRankOutcome> {
  const lookupIds = Array.from(new Set(
    [feedbackId, input.beforeIssueId, input.afterIssueId].filter((id): id is string => Boolean(id)),
  ));
  const fetched = await tx
    .select({ id: feedback.id, sortOrder: feedback.sortOrder, issueNumber: feedback.issueNumber })
    .from(feedback)
    .where(and(eq(feedback.teamId, teamId), sql`${feedback.id} = any(${sql.param(lookupIds)}::text[])`));
  const byId = new Map(fetched.map((row) => [row.id, row]));

  if (!byId.has(feedbackId)) return { status: "notFound" };
  if (input.beforeIssueId === feedbackId || input.afterIssueId === feedbackId) return { status: "conflict" };

  const beforeRow = input.beforeIssueId ? byId.get(input.beforeIssueId) : undefined;
  const afterRow = input.afterIssueId ? byId.get(input.afterIssueId) : undefined;
  if ((input.beforeIssueId && !beforeRow) || (input.afterIssueId && !afterRow)) return { status: "conflict" };
  if (beforeRow && afterRow && compareManualOrder(beforeRow, afterRow) >= 0) return { status: "conflict" };

  let left: bigint | null | undefined;
  let right: bigint | null | undefined;

  if (!input.filtered) {
    if (beforeRow && afterRow) {
      const successor = await findAdjacentManualRow(tx, teamId, feedbackId, "after", beforeRow);
      if (successor?.id !== afterRow.id) return { status: "conflict" };
      left = beforeRow.sortOrder;
      right = afterRow.sortOrder;
    } else if (afterRow) {
      const predecessor = await findAdjacentManualRow(tx, teamId, feedbackId, "before", afterRow);
      if (predecessor) return { status: "conflict" };
      left = undefined;
      right = afterRow.sortOrder;
    } else if (beforeRow) {
      const successor = await findAdjacentManualRow(tx, teamId, feedbackId, "after", beforeRow);
      if (successor) return { status: "conflict" };
      left = beforeRow.sortOrder;
      right = undefined;
    } else {
      return { status: "conflict" };
    }
  } else {
    const down = input.anchorMode === "after_before";
    const anchor = down ? beforeRow : afterRow;
    if (!anchor || (anchor.sortOrder?.toString() ?? null) !== input.expectedAnchorSortOrder) {
      return { status: "conflict" };
    }
    if (down) {
      const successor = await findAdjacentManualRow(tx, teamId, feedbackId, "after", anchor);
      left = anchor.sortOrder;
      right = successor ? successor.sortOrder : undefined;
    } else {
      const predecessor = await findAdjacentManualRow(tx, teamId, feedbackId, "before", anchor);
      left = predecessor ? predecessor.sortOrder : undefined;
      right = anchor.sortOrder;
    }
  }

  const fastRanks = fastRankBetween(feedbackId, left, right);
  return fastRanks ? { status: "ranks", ranks: fastRanks } : { status: "fallback" };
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
    const localized = await resolveLocalizedRanks(tx, teamId, feedbackId, input);
    if (localized.status === "notFound" || localized.status === "conflict") return { status: localized.status };

    let ranks: Array<{ id: string; sortOrder: bigint }>;
    if (localized.status === "ranks") {
      ranks = localized.ranks;
    } else {
      // Fallback to full-team rebalance only when midpoint precision collides or unranked prefixes must be ranked.
      const rows = await tx.select({ id: feedback.id, sortOrder: feedback.sortOrder }).from(feedback)
        .where(eq(feedback.teamId, teamId)).orderBy(...feedbackListOrderBy("manual"));
      const currentIndex = rows.findIndex(row => row.id === feedbackId);
      if (currentIndex < 0) return { status: "notFound" };
      rows.splice(currentIndex, 1);
      const index = insertionIndex(rows, input);
      if (index === null) return { status: "conflict" };
      ranks = assignRanks(rows, index, feedbackId);
    }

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
    return { status: "ok", changed: true, ...feedbackSchedule(current), stage: current.stage, version };
  });
  if (result.status === "ok") {
    await publishFeedbackChangedAfterCommit(ports, {
      actorUserId: actor.id,
      feedbackId,
      scope: actor.scope,
      affectsProjects: false,
    });
  }
  return result;
}
