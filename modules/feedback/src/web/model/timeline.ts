import type {
  FeedbackWebActivityItem,
  FeedbackWebCommentMessage,
  FeedbackWebCommentThread,
} from "../types";

export type FeedbackTimelineCommentEntry = {
  readonly message: FeedbackWebCommentMessage;
  readonly thread: FeedbackWebCommentThread;
};

export type FeedbackTimelineEntry =
  | {
      readonly activities: readonly FeedbackWebActivityItem[];
      readonly kind: "activity";
    }
  | {
      readonly activities: readonly FeedbackWebActivityItem[];
      readonly comment: FeedbackTimelineCommentEntry;
      readonly kind: "comment";
    };

export function feedbackIssueTimelineEntries(
  activities: readonly FeedbackWebActivityItem[],
  comments: readonly FeedbackTimelineCommentEntry[],
): FeedbackTimelineEntry[] {
  const commentIds = new Set(comments.map(({ message }) => message.id));
  const groupedActivities = new Map<string, FeedbackWebActivityItem[]>();
  const standaloneActivities: FeedbackWebActivityItem[] = [];

  for (const activity of activities) {
    if (activity.activityType === "feedback.created" || activity.activityType === "feedback.comment.created") continue;
    const followUpId = feedbackActivityFollowUpId(activity);
    if (!followUpId) {
      standaloneActivities.push(activity);
      continue;
    }
    const group = groupedActivities.get(followUpId) ?? [];
    group.push(activity);
    groupedActivities.set(followUpId, group);
  }

  const items: FeedbackTimelineEntry[] = [
    ...standaloneActivities.map((activity) => ({ activities: [activity], kind: "activity" as const })),
    ...[...groupedActivities.entries()]
      .filter(([followUpId]) => !commentIds.has(followUpId))
      .map(([, entries]) => ({ activities: entries, kind: "activity" as const })),
    ...comments.map((comment) => ({
      activities: groupedActivities.get(comment.message.id) ?? [],
      comment,
      kind: "comment" as const,
    })),
  ];

  return items.sort((left, right) => {
    const leftAt = feedbackTimelineEntryAt(left);
    const rightAt = feedbackTimelineEntryAt(right);
    const byTime = leftAt.localeCompare(rightAt);
    if (byTime !== 0) return byTime;
    if (left.kind === "activity" && right.kind === "activity") {
      return (left.activities[0]?.sequence ?? 0) - (right.activities[0]?.sequence ?? 0);
    }
    return left.kind === "comment" ? -1 : 1;
  });
}

function feedbackActivityFollowUpId(activity: FeedbackWebActivityItem) {
  const followUpId = activity.payload.followUpId;
  return typeof followUpId === "string" ? followUpId.trim() : "";
}

export type FeedbackTimelineRow = FeedbackTimelineEntry | {
  readonly kind: "reportChanges";
  readonly activities: readonly FeedbackWebActivityItem[];
};

function standaloneReportChange(entry: FeedbackTimelineEntry) {
  if (entry.kind !== "activity" || entry.activities.length !== 1) return;
  const [activity] = entry.activities;
  if (activity.activityType === "feedback.report.changed" && !feedbackActivityFollowUpId(activity)) return activity;
}

export function feedbackTimelineRows(entries: readonly FeedbackTimelineEntry[]): FeedbackTimelineRow[] {
  const rows: FeedbackTimelineRow[] = [];
  let index = 0;
  while (index < entries.length) {
    const entry = entries[index++];
    const first = standaloneReportChange(entry);
    if (!first) {
      rows.push(entry);
      continue;
    }
    const changes = [first];
    while (index < entries.length) {
      const next = standaloneReportChange(entries[index]);
      if (!next || next.actorUserId !== first.actorUserId || next.payload.source !== first.payload.source) break;
      changes.push(next);
      index++;
    }
    rows.push(changes.length === 1 ? entry : { kind: "reportChanges", activities: changes });
  }
  return rows;
}

export function feedbackTransitionNote(activity: FeedbackWebActivityItem) {
  const command = activity.payload.command;
  return command && typeof command === "object" && "note" in command && typeof command.note === "string" ? command.note : "";
}

function feedbackTimelineEntryAt(entry: FeedbackTimelineEntry) {
  return entry.kind === "comment"
    ? entry.comment.message.createdAt
    : entry.activities[0]?.at ?? "";
}
