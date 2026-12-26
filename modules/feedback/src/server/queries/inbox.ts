import { and, eq, or, sql } from "drizzle-orm";
import { feedbackIssueKey, type FeedbackInboxItem } from "../../contracts";
import { feedback, feedbackActivityEvents as events, feedbackSubscriptions, feedbackUserViews } from "../../infrastructure/database/schema";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";

// Fetch only receipt targets. A generic digest or a deleted issue has no matching target.
async function inboxEvents(ports: FeedbackServerApplicationPorts, teamId: string, userId: string, issueId?: string) {
  const receipts = await ports.receipts.list(teamId, userId, issueId);
  if (!receipts.length) return [];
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
  const [issues, activity] = await Promise.all([
    ports.database.select({
      id: feedback.id, projectId: feedback.projectId, title: feedback.title, stage: feedback.stage, resolution: feedback.resolution, issueNumber: feedback.issueNumber,
      seen: feedbackUserViews.lastSeenSequence, mode: feedbackSubscriptions.mode,
    }).from(feedback)
      .leftJoin(feedbackUserViews, and(eq(feedbackUserViews.feedbackId, feedback.id),
        eq(feedbackUserViews.teamId, teamId), eq(feedbackUserViews.userId, userId)))
      .leftJoin(feedbackSubscriptions, and(eq(feedbackSubscriptions.feedbackId, feedback.id),
        eq(feedbackSubscriptions.teamId, teamId), eq(feedbackSubscriptions.userId, userId)))
      .where(and(eq(feedback.teamId, teamId), sql`${feedback.id} = any(${sql.param(ids)}::text[])`)),
    ports.database.select().from(groupedEvents).where(or(
      sql`${groupedEvents.id} = any(${sql.param(activityIds)}::text[])`,
      sql`${groupedEvents.commentId} = any(${sql.param(commentIds)}::text[])`,
    )),
  ]);
  const byIssue = new Map(issues.map((item) => [item.id, item]));
  const byEvent = new Map(activity.map((item) => [item.id, item]));
  const byComment = new Map(activity.filter((item) => item.commentId).map((item) => [item.commentId, item]));
  return receipts.flatMap((receipt) => {
    const issue = byIssue.get(receipt.targetId);
    if (!issue || receipt.actorUserId === userId) return [];
    const direct = receipt.deliveryClass !== "ordinary" || receipt.attentionLevel === "action_required"
      || receipt.kind === "comment.mention.created" || receipt.kind === "comment.reply.created";
    if (issue.mode === "muted" && !direct) return [];
    const event = receipt.activityId ? byEvent.get(receipt.activityId) : byComment.get(receipt.commentId);
    const sequence = event?.issueId === issue.id ? event.sequence : null;
    const unread = !receipt.readAt && (sequence === null || sequence > (issue.seen ?? 0));
    return [{ issue, receipt, sequence, unread }];
  });
}

export async function listInbox(ports: FeedbackServerApplicationPorts, teamId: string, userId: string, filter: "unread" | "all") {
  const groups = new Map<string, FeedbackInboxItem>();
  for (const { issue, receipt, unread } of await inboxEvents(ports, teamId, userId)) {
    if (filter === "unread" && !unread) continue;
    let item = groups.get(issue.id);
    if (!item) {
      item = {
        id: issue.id, projectId: issue.projectId, title: issue.title, issueKey: feedbackIssueKey(issue.issueNumber), issueNumber: issue.issueNumber,
        stage: issue.stage, resolution: issue.resolution, latestAt: receipt.deliveredAt.toISOString(), actorUserId: receipt.actorUserId,
        count: 0, unreadCount: 0, unread: false, kinds: [], reasons: [],
      };
      groups.set(issue.id, item);
    }
    item.count++;
    if (unread) {
      item.unread = true;
      item.unreadCount++;
    }
    if (!item.kinds.includes(receipt.kind)) item.kinds.push(receipt.kind);
    for (const reason of receipt.reasons) if (!item.reasons.includes(reason)) item.reasons.push(reason);
  }
  const items = [...groups.values()];
  if (items.some((item) => item.actorUserId)) {
    const users = await ports.userDirectory.listScopedUsers({ storageScopeId: teamId });
    const actors = new Map(users.map(({ id, name, avatarUrl }) => [id, { id, name, avatarUrl }]));
    for (const item of items) if (item.actorUserId) item.actor = actors.get(item.actorUserId);
  }
  return { items, unreadCount: items.filter((item) => item.unread).length };
}

export async function readInbox(ports: FeedbackServerApplicationPorts, teamId: string, userId: string, issueId?: string) {
  const rows = await inboxEvents(ports, teamId, userId, issueId);
  const cursors = new Map<string, number>();
  const eventIds: string[] = [];
  for (const { issue, receipt, sequence } of rows) {
    if (!receipt.readAt) eventIds.push(receipt.eventId);
    if (sequence && sequence > (issue.seen ?? 0)) cursors.set(issue.id, Math.max(sequence, cursors.get(issue.id) ?? 0));
  }
  if (!eventIds.length && !cursors.size) return { updated: 0 };
  // Advance only through captured activity. Concurrent deliveries remain unread.
  const readAt = new Date().toISOString();
  const updated = await ports.receipts.markRead({ teamId, userId, eventIds, readAt }, (token) =>
    ports.unitOfWork.use(token, async (tx) => {
      if (!cursors.size) return;
      await tx.insert(feedbackUserViews).values([...cursors].sort(([a], [b]) => a.localeCompare(b))
        .map(([feedbackId, lastSeenSequence]) => ({ teamId, userId, feedbackId, lastSeenSequence, updatedAt: readAt })))
        .onConflictDoUpdate({
          target: [feedbackUserViews.teamId, feedbackUserViews.feedbackId, feedbackUserViews.userId],
          set: { lastSeenSequence: sql`greatest(${feedbackUserViews.lastSeenSequence}, excluded.last_seen_sequence)`, updatedAt: readAt },
        });
    }));
  return { updated };
}
