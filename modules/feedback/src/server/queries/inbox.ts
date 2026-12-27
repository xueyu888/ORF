import { and, eq, inArray, isNotNull, lt, lte, or, sql } from "drizzle-orm";
import { feedbackIssueKey, type FeedbackInboxCounts, type FeedbackInboxFilter, type FeedbackInboxItem } from "../../contracts";
import { feedback, feedbackActivityEvents as events, feedbackSubscriptions, feedbackUserViews as views } from "../../infrastructure/database/schema";
import { domainResolution } from "../../infrastructure/database/feedbackSnapshot";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import type { FeedbackWriteClient } from "../commands/types";

type Delivery = { deliveryClass: string; attentionLevel: string; kind: string; actorUserId: string | null; deliveredAt: Date };

function isDirect(receipt: Delivery) {
  return receipt.deliveryClass !== "ordinary" || receipt.attentionLevel === "action_required"
    || receipt.kind === "comment.mention.created" || receipt.kind === "comment.reply.created";
}

const viewKey = [views.teamId, views.feedbackId, views.userId];
const clearReminder = { snoozedUntil: null, snoozedAt: null };
function viewer(teamId: string, userId: string, issueId?: string) {
  return and(eq(views.teamId, teamId), eq(views.userId, userId), issueId === undefined ? undefined : eq(views.feedbackId, issueId));
}

export async function wakeInbox(database: Pick<FeedbackWriteClient, "update">, input: Delivery & { teamId: string; userId: string; issueId: string }) {
  if (input.actorUserId === input.userId || !isDirect(input)) return;
  await database.update(views).set(clearReminder).where(and(
    viewer(input.teamId, input.userId, input.issueId), lt(views.snoozedAt, input.deliveredAt.toISOString()),
  ));
}

export async function snoozeInbox(
  ports: FeedbackServerApplicationPorts, teamId: string, userId: string, issueId: string, until: string | null,
) {
  if (until === null) {
    await ports.database.update(views).set(clearReminder).where(viewer(teamId, userId, issueId));
  } else {
    const snoozedAt = new Date().toISOString();
    const reminder = { snoozedAt, snoozedUntil: until };
    await ports.database.insert(views).values({ teamId, userId, feedbackId: issueId, updatedAt: snoozedAt, ...reminder })
      .onConflictDoUpdate({ target: viewKey, set: reminder });
  }
  return { snoozedUntil: until };
}

const INBOX_READ_HISTORY_LIMIT = 500;

async function inboxEvents(
  ports: FeedbackServerApplicationPorts,
  teamId: string,
  userId: string,
  issueId?: string,
  options?: { readonly unreadOnly?: boolean; readonly limit?: number },
) {
  const receipts = await ports.receipts.list(teamId, userId, issueId, options);
  const ids = [...new Set(receipts.map((item) => item.targetId))];
  const activityIds = receipts.flatMap(({ activityId }) => activityId ? [activityId] : []);
  const commentIds = receipts.flatMap(({ commentId }) => commentId ? [commentId] : []);
  // A comment, reassignment and transition in one follow-up have one receipt.
  // Compute its end before filtering to the primary event referenced by that receipt.
  const groupedEvents = ports.database.select({
    id: events.id, issueId: events.feedbackId,
    commentId: sql<string | null>`case when ${events.activityType} = 'feedback.comment.created'
      then ${events.payload}->>'commentMessageId' end`.as("comment_id"),
    sequence: sql`max(${events.sequence}) over (
      partition by ${events.feedbackId}, coalesce(${events.payload}->>'followUpId', ${events.id})
    )`.mapWith(Number).as("last_sequence"),
  }).from(events).where(and(eq(events.teamId, teamId),
    sql`${events.feedbackId} = any(${sql.param(ids)}::text[])`)).as("grouped_events");
  const reminders = ports.database.select({ id: views.feedbackId }).from(views)
    .where(and(viewer(teamId, userId), isNotNull(views.snoozedUntil)));
  const [issues, activity] = await Promise.all([
    ports.database.select({
      id: feedback.id, projectId: feedback.projectId, title: feedback.title, stage: feedback.stage, resolution: feedback.resolution, issueNumber: feedback.issueNumber,
      seen: views.lastSeenSequence, mode: feedbackSubscriptions.mode,
      snoozedAt: views.snoozedAt, snoozedUntil: views.snoozedUntil,
    }).from(feedback)
      .leftJoin(views, and(eq(views.feedbackId, feedback.id),
        eq(views.teamId, teamId), eq(views.userId, userId)))
      .leftJoin(feedbackSubscriptions, and(eq(feedbackSubscriptions.feedbackId, feedback.id),
        eq(feedbackSubscriptions.teamId, teamId), eq(feedbackSubscriptions.userId, userId)))
      .where(and(eq(feedback.teamId, teamId), or(
        sql`${feedback.id} = any(${sql.param(ids)}::text[])`, issueId ? undefined : inArray(feedback.id, reminders),
      ))),
    !receipts.length ? [] : ports.database.select().from(groupedEvents).where(or(
      sql`${groupedEvents.id} = any(${sql.param(activityIds)}::text[])`,
      sql`${groupedEvents.commentId} = any(${sql.param(commentIds)}::text[])`,
    )),
  ]);
  const byIssue = new Map(issues.map((item) => [item.id, item]));
  const byEvent = new Map(activity.map((item) => [item.id, item]));
  const byComment = new Map(activity.filter((item) => item.commentId).map((item) => [item.commentId, item]));
  const rows = receipts.flatMap((receipt) => {
    const issue = byIssue.get(receipt.targetId);
    if (!issue || receipt.actorUserId === userId) return [];
    const direct = isDirect(receipt);
    if (issue.mode === "muted" && !direct) return [];
    // Derive wake-up even if the delivery and the snooze were committed out of order.
    if (direct && issue.snoozedAt && receipt.deliveredAt.getTime() > Date.parse(issue.snoozedAt)) {
      issue.snoozedUntil = null;
    }
    const event = receipt.activityId ? byEvent.get(receipt.activityId) : byComment.get(receipt.commentId);
    const sequence = event?.issueId === issue.id ? event.sequence : null;
    const unread = !receipt.readAt && (sequence === null || sequence > (issue.seen ?? 0));
    const commentId = receipt.commentId ?? (event?.issueId === issue.id ? event.commentId : null) ?? null;
    return [{ issue, receipt, sequence, unread, commentId }];
  });
  return { rows, issues };
}

async function projectInbox(ports: FeedbackServerApplicationPorts, teamId: string, userId: string, filter: FeedbackInboxFilter) {
  const receiptOptions = filter === "unread"
    ? { unreadOnly: true as const }
    : { limit: INBOX_READ_HISTORY_LIMIT };
  const { rows, issues } = await inboxEvents(ports, teamId, userId, undefined, receiptOptions);
  const now = Date.now();
  const groups = new Map<string, FeedbackInboxItem>();
  const unreadCommentSet = new Set<string>();
  for (const issue of issues) {
    const snoozedUntil = issue.snoozedUntil ? new Date(issue.snoozedUntil).toISOString() : null;
    groups.set(issue.id, {
      id: issue.id, projectId: issue.projectId, title: issue.title, issueKey: feedbackIssueKey(issue.issueNumber), issueNumber: issue.issueNumber,
      stage: issue.stage, resolution: domainResolution(issue), snoozedUntil,
      snoozeDue: !!snoozedUntil && Date.parse(snoozedUntil) <= now,
      latestAt: snoozedUntil ?? "", actorUserId: null, focusCommentId: null, count: 0, unreadCount: 0, unread: false, kinds: [], reasons: [],
    });
  }
  for (const { issue, receipt, unread, commentId } of rows) {
    if (filter === "unread" && !unread) continue;
    const item = groups.get(issue.id)!;
    if (!item.count) {
      item.latestAt = receipt.deliveredAt.toISOString();
      item.actorUserId = receipt.actorUserId;
    }
    if (commentId) {
      if (unread && !unreadCommentSet.has(issue.id)) {
        item.focusCommentId = commentId;
        unreadCommentSet.add(issue.id);
      } else if (!item.focusCommentId) {
        item.focusCommentId = commentId;
      }
    }
    item.count++;
    if (unread) {
      item.unread = true;
      item.unreadCount++;
    }
    if (!item.kinds.includes(receipt.kind)) item.kinds.push(receipt.kind);
    for (const reason of receipt.reasons) if (!item.reasons.includes(reason)) item.reasons.push(reason);
  }
  const counts: FeedbackInboxCounts = { unreadCount: 0, activeCount: 0, snoozeDueCount: 0, snoozedCount: 0, nextWakeAt: null };
  const items: FeedbackInboxItem[] = [];
  for (const item of groups.values()) {
    if (item.snoozedUntil && !item.snoozeDue) {
      counts.snoozedCount++;
      if (!counts.nextWakeAt || item.snoozedUntil < counts.nextWakeAt) counts.nextWakeAt = item.snoozedUntil;
      if (filter !== "unread") items.push(item);
      continue;
    }
    if (item.unread) counts.unreadCount++;
    if (item.snoozeDue) counts.snoozeDueCount++;
    const active = item.unread || item.snoozeDue;
    if (active) counts.activeCount++;
    if ((filter === "all" && item.count) || (filter !== "snoozed" && active)) items.push(item);
  }
  return { items, counts };
}

export async function inboxCounts(ports: FeedbackServerApplicationPorts, teamId: string, userId: string) {
  return (await projectInbox(ports, teamId, userId, "unread")).counts;
}

export async function listInbox(ports: FeedbackServerApplicationPorts, teamId: string, userId: string, filter: FeedbackInboxFilter) {
  const { items, counts } = await projectInbox(ports, teamId, userId, filter);
  items.sort((a, b) => filter === "snoozed" ? a.snoozedUntil!.localeCompare(b.snoozedUntil!)
    : Number(b.snoozeDue) - Number(a.snoozeDue) || b.latestAt.localeCompare(a.latestAt));
  if (items.some((item) => item.actorUserId)) {
    const users = await ports.userDirectory.listScopedUsers({ storageScopeId: teamId });
    const actors = new Map(users.map(({ id, name, avatarUrl }) => [id, { id, name, avatarUrl }]));
    for (const item of items) if (item.actorUserId) item.actor = actors.get(item.actorUserId);
  }
  return { items, ...counts };
}

export async function readInbox(ports: FeedbackServerApplicationPorts, teamId: string, userId: string, issueId?: string) {
  const { rows } = await inboxEvents(ports, teamId, userId, issueId, { unreadOnly: true });
  const cursors = new Map<string, number>();
  const eventIds: string[] = [];
  for (const { issue, receipt, sequence } of rows) {
    if (!receipt.readAt) eventIds.push(receipt.eventId);
    if (sequence && sequence > (issue.seen ?? 0)) cursors.set(issue.id, Math.max(sequence, cursors.get(issue.id) ?? 0));
  }
  // Advance only through captured activity. Concurrent deliveries remain unread.
  const readAt = new Date().toISOString();
  const updated = await ports.receipts.markRead({ teamId, userId, eventIds, readAt }, (token) =>
    ports.unitOfWork.use(token, async (tx) => {
      await tx.update(views).set(clearReminder).where(and(viewer(teamId, userId, issueId),
        issueId ? isNotNull(views.snoozedUntil) : lte(views.snoozedUntil, readAt)));
      if (!cursors.size) return;
      await tx.insert(views).values([...cursors].sort(([a], [b]) => a.localeCompare(b))
        .map(([feedbackId, lastSeenSequence]) => ({ teamId, userId, feedbackId, lastSeenSequence, updatedAt: readAt })))
        .onConflictDoUpdate({
          target: viewKey,
          set: { lastSeenSequence: sql`greatest(${views.lastSeenSequence}, excluded.last_seen_sequence)`, updatedAt: readAt },
        });
    }));
  return { updated };
}
