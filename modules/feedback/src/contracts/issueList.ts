import { z } from "zod";
import { feedbackItemKindValues } from "./values";
import { feedbackNumberFromKey } from "./links";
import { orfRichTextMarkdownToPlainText } from "@orf/rich-text/markdown";
import type { FeedbackImpact, FeedbackItemKind, FeedbackPriority, FeedbackResolution, FeedbackStage } from "./index";
import type { FeedbackWebCommentThread, FeedbackWebIssue, FeedbackWebProject, FeedbackWebUser } from "./readModel";
import { feedbackImpactLabel, feedbackLifecycleLabel, feedbackPriorityLabel, feedbackResolutionLabel, feedbackStageLabel } from "./labels";

const issueDateFormatter = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});

export function issueLocalDate(at: Date) {
  return issueDateFormatter.format(at);
}

export function offsetIssueDate(date: string, days: number) {
  const result = new Date(`${date}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

export function issueDueWindow(now: Date, daysAhead = 7) {
  const today = issueLocalDate(now);
  return { today, through: offsetIssueDate(today, daysAhead) };
}

export const feedbackIssueListStates = [
  "all", "assigned", "open", "verification", "unread", "triage", "closed", "my_created", "my_subscribed", "legacy_review",
] as const;
export type FeedbackIssueListState = (typeof feedbackIssueListStates)[number];

export type FeedbackIssueProjectionViewer = {
  userId: string;
  subscribedIssueIds: ReadonlySet<string>;
  legacyMaxNumber: number;
};

export const feedbackIssueSortKeys = ["updated-desc", "created-desc", "priority", "manual", "start-asc", "due-asc"] as const;
export type FeedbackIssueSortKey = (typeof feedbackIssueSortKeys)[number];
export type FeedbackIssuePriorityFilter = "All" | "untriaged" | FeedbackPriority;

export const issueDatePresence = ["set", "none"] as const;
export const issueDueFilters = [...issueDatePresence, "soon", "overdue"] as const;

export function issueDateSortFields(sort: FeedbackIssueSortKey) {
  if (sort === "start-asc") return ["startDate", "dueDate"] as const;
  if (sort === "due-asc") return ["dueDate", "startDate"] as const;
}

export type FeedbackIssueListFilters = {
  kind: "All" | FeedbackItemKind;
  start: "All" | typeof issueDatePresence[number];
  completed: "All" | typeof issueDatePresence[number];
  due: "All" | typeof issueDueFilters[number];
  assigneeUserId: string;
  authorUserId: string;
  cause: string;
  impact: "All" | FeedbackImpact;
  listState: FeedbackIssueListState;
  priority: FeedbackIssuePriorityFilter;
  projectId: string;
  query: string;
  resolution: "All" | FeedbackResolution;
  sort: FeedbackIssueSortKey;
  stage: "All" | FeedbackStage;
};

export type FeedbackIssueListFilterInput = {
  kind?: string | readonly string[] | null;
  start?: string | readonly string[] | null;
  completed?: string | readonly string[] | null;
  due?: string | readonly string[] | null;
  assignee?: string | readonly string[] | null;
  author?: string | readonly string[] | null;
  impact?: string | readonly string[] | null;
  label?: string | readonly string[] | null;
  priority?: string | readonly string[] | null;
  project?: string | readonly string[] | null;
  q?: string | readonly string[] | null;
  resolution?: string | readonly string[] | null;
  sort?: string | readonly string[] | null;
  stage?: string | readonly string[] | null;
  state?: string | readonly string[] | null;
  view?: string | readonly string[] | null;
};

export type FeedbackIssueListPageInput = {
  cursor?: string | readonly string[] | null;
  limit?: string | readonly string[] | null;
};

export type FeedbackIssueListRequestInput = FeedbackIssueListFilterInput & FeedbackIssueListPageInput;

export type FeedbackIssueListPagination = {
  cursor: string | null;
  limit: number;
};

export type FeedbackIssueListLabel = FeedbackIssueLabel;

export type FeedbackIssueLabel = {
  key: string;
  name: string;
  tone: "accent" | "danger" | "gold" | "neutral" | "warning";
};

export type FeedbackIssuePerson = {
  avatarUrl: string | null;
  id: string | null;
  name: string;
};

export type FeedbackIssueListItem = {
  assigneeAvatarUrl: string | null;
  assigneeName: string;
  authorAvatarUrl: string | null;
  authorName: string;
  commentCount: number;
  feedback: FeedbackWebIssue;
  issueNumber: string;
  labels: FeedbackIssueListLabel[];
  lastActivityAt: string;
  preview: string;
  projectName: string | null;
  milestoneName?: string;
};

export type FeedbackIssueListCounts = Record<FeedbackIssueListState, number>;

export type FeedbackIssueListOption = {
  label: string;
  value: string;
};

export type FeedbackIssueListPageInfo = {
  cursor: string | null;
  hasMore: boolean;
  limit: number | null;
  nextCursor: string | null;
};

export type FeedbackIssueListProjection = {
  assigneeOptions: FeedbackIssueListOption[];
  authorOptions: FeedbackIssueListOption[];
  counts: FeedbackIssueListCounts;
  filters: FeedbackIssueListFilters;
  items: FeedbackIssueListItem[];
  labelOptions: FeedbackIssueListOption[];
  matchedCount: number;
  pageInfo: FeedbackIssueListPageInfo;
  totalCount: number;
};

export type FeedbackIssueListProjectionFacts = Pick<
  FeedbackIssueListProjection,
  "counts" | "matchedCount" | "pageInfo" | "totalCount"
> & {
  assigneeOptions?: readonly FeedbackIssueListOption[];
  authorOptions?: readonly FeedbackIssueListOption[];
  labelOptions?: readonly FeedbackIssueListOption[];
};

export type FeedbackIssueListRequest = {
  filters: FeedbackIssueListFilters;
  pagination: FeedbackIssueListPagination | null;
};

export type FeedbackIssueListCommentSummary = {
  commentCount: number;
  feedbackId: string;
  updatedAt: string | null;
};

const filterFields = {
  kind: "itemKind", start: "startDate", completed: "closedAt", due: "dueDate",
  assignee: "assigneeUserId", author: "createdBy", project: "projectId", milestone: "milestoneId",
  label: "causeCategories", impact: "impact", priority: "priority", resolution: "resolution", stage: "stage",
} as const;
type FilterKey = keyof typeof filterFields;
type IssueTerm = { key: FilterKey; value: string; negated: boolean };
type NamedEntry = { id: string; name: string };
type IssueDirectory = {
  users: readonly NamedEntry[];
  projects: readonly (NamedEntry & { milestones?: readonly NamedEntry[] })[];
};

export type ParsedFeedbackIssueListQuery = {
  terms: IssueTerm[];
  issueNumbers: number[];
  dueTerms: string[];
  sort: FeedbackIssueSortKey | null;
  requiresExtendedView: boolean;
  stateTerms: FeedbackIssueListState[];
  text: string;
};

const datePositionSchema = z.object({
  startDate: z.iso.date().nullable(),
  dueDate: z.iso.date().nullable(),
  issueNumber: z.int32().positive(),
});
export type FeedbackIssueDatePosition = z.infer<typeof datePositionSchema>;

export type FeedbackIssueListCursor = {
  position?: FeedbackIssueDatePosition;
  feedbackId: string;
  sort: FeedbackIssueSortKey;
};

const queryQualifierPattern = /(?:^|\s)(-?)(is|status|assignee|owner|author|label|impact|priority|project|milestone|resolution|sort|stage|kind|start|completed|due):("(?:\\.|[^"\\])+"|\S+)/gi;
export function canNegateIssueFilter(key: string) {
  return key === "owner" || Object.hasOwn(filterFields, key);
}
const impactValues = new Set<FeedbackImpact>(["low", "medium", "high", "critical"]);
export const feedbackIssueListDefaultPageLimit = 40;
const maxFeedbackIssueListPageLimit = 120;

export const defaultFeedbackIssueListFilters: FeedbackIssueListFilters = {
  kind: "All",
  start: "All",
  completed: "All",
  due: "All",
  assigneeUserId: "All",
  authorUserId: "All",
  cause: "All",
  impact: "All",
  listState: "open",
  priority: "All",
  projectId: "All",
  query: "",
  resolution: "All",
  sort: "priority",
  stage: "All",
};

export const emptyFeedbackIssueListProjection: FeedbackIssueListProjection = {
  assigneeOptions: [],
  authorOptions: [],
  counts: emptyFeedbackIssueListCounts(),
  filters: defaultFeedbackIssueListFilters,
  items: [],
  labelOptions: [],
  matchedCount: 0,
  pageInfo: emptyFeedbackIssueListPageInfo(),
  totalCount: 0,
};

export function feedbackIssueListRequestFromInput(input: FeedbackIssueListRequestInput): FeedbackIssueListRequest {
  return {
    filters: feedbackIssueListFiltersFromInput(input),
    pagination: feedbackIssueListPaginationFromInput(input),
  };
}

export function feedbackIssueListFiltersFromInput(input: FeedbackIssueListFilterInput): FeedbackIssueListFilters {
  return {
    kind: choiceFilter(input.kind, feedbackItemKindValues),
    start: choiceFilter(input.start, issueDatePresence),
    completed: choiceFilter(input.completed, issueDatePresence),
    due: choiceFilter(input.due, issueDueFilters),
    assigneeUserId: feedbackIssueListStringFilter(input.assignee, "All"),
    authorUserId: feedbackIssueListStringFilter(input.author, "All"),
    cause: feedbackIssueListStringFilter(input.label, "All"),
    impact: feedbackIssueListImpactFilter(input.impact),
    listState: feedbackIssueListStateFilter(input.view ?? input.state),
    priority: feedbackIssueListPriorityFilter(input.priority),
    projectId: feedbackIssueListStringFilter(input.project, "All"),
    query: feedbackIssueListInputValue(input.q),
    resolution: feedbackIssueListResolutionFilter(input.resolution),
    sort: feedbackIssueSortForQueryValue(feedbackIssueListInputValue(input.sort)) ?? defaultFeedbackIssueListFilters.sort,
    stage: feedbackIssueListStageFilter(input.stage),
  };
}

export function feedbackIssueListPaginationFromInput(input: FeedbackIssueListPageInput): FeedbackIssueListPagination | null {
  const cursor = feedbackIssueListInputValue(input.cursor);
  const limitValue = feedbackIssueListInputValue(input.limit);
  if (!cursor && !limitValue) return null;

  const parsedLimit = Number.parseInt(limitValue, 10);
  const limit = Number.isFinite(parsedLimit)
    ? Math.max(1, Math.min(maxFeedbackIssueListPageLimit, parsedLimit))
    : feedbackIssueListDefaultPageLimit;

  return {
    cursor: cursor || null,
    limit,
  };
}

export function buildFeedbackIssueListProjection(input: {
  commentSummaries?: readonly FeedbackIssueListCommentSummary[];
  comments?: readonly FeedbackWebCommentThread[];
  feedback: readonly FeedbackWebIssue[];
  filters: FeedbackIssueListFilters;
  pagination?: FeedbackIssueListPagination | null;
  projectionFacts?: FeedbackIssueListProjectionFacts;
  viewer?: FeedbackIssueProjectionViewer;
  projects?: readonly FeedbackWebProject[];
  users: readonly FeedbackWebUser[];
}): FeedbackIssueListProjection {
  const items = buildFeedbackIssueListItems(input);
  if (input.projectionFacts) {
    return {
      assigneeOptions: [...(input.projectionFacts.assigneeOptions ?? feedbackIssueAssigneeOptions(items))],
      authorOptions: [...(input.projectionFacts.authorOptions ?? feedbackIssueAuthorOptions(items))],
      counts: input.projectionFacts.counts,
      filters: input.filters,
      items,
      labelOptions: [...(input.projectionFacts.labelOptions ?? feedbackIssueLabelOptions(items))],
      matchedCount: input.projectionFacts.matchedCount,
      pageInfo: input.projectionFacts.pageInfo,
      totalCount: input.projectionFacts.totalCount,
    };
  }

  const directory = { users: input.users, projects: input.projects ?? itemDirectory(items).projects };
  const filteredItems = filterFeedbackIssueListItems(items, input.filters, input.viewer, directory);
  const effectiveSort = feedbackIssueListEffectiveSort(input.filters);
  const page = paginateFeedbackIssueListItems(filteredItems, input.pagination ?? null, effectiveSort);
  return {
    assigneeOptions: feedbackIssueAssigneeOptions(items),
    authorOptions: feedbackIssueAuthorOptions(items),
    counts: feedbackIssueListCountsForFilters(items, input.filters, input.viewer, directory),
    filters: input.filters,
    items: page.items,
    labelOptions: feedbackIssueLabelOptions(items),
    matchedCount: filteredItems.length,
    pageInfo: page.pageInfo,
    totalCount: items.length,
  };
}

export function buildFeedbackIssueListItems(input: {
  commentSummaries?: readonly FeedbackIssueListCommentSummary[];
  comments?: readonly FeedbackWebCommentThread[];
  feedback: readonly FeedbackWebIssue[];
  projects?: readonly FeedbackWebProject[];
  users: readonly FeedbackWebUser[];
}): FeedbackIssueListItem[] {
  const comments = input.comments ?? [];
  const threadsByFeedbackId = new Map<string, FeedbackWebCommentThread[]>();
  for (const thread of comments) {
    if (thread.targetType !== "feedback") continue;
    const threads = threadsByFeedbackId.get(thread.targetId) ?? [];
    threads.push(thread);
    threadsByFeedbackId.set(thread.targetId, threads);
  }

  const projectById = new Map((input.projects ?? []).map((project) => [project.id, project]));
  const commentSummaryByFeedbackId = new Map((input.commentSummaries ?? []).map((summary) => [summary.feedbackId, summary]));

  return input.feedback.map((feedback) => {
    const assignee = feedbackIssueAssignee(feedback, input.users);
    const author = feedbackIssueAuthor(feedback, input.users);
    const threads = threadsByFeedbackId.get(feedback.id) ?? [];
    const commentSummary = commentSummaryByFeedbackId.get(feedback.id) ?? null;
    const threadActivityAt = commentSummary?.updatedAt ?? latestText(threads.map((thread) => thread.updatedAt));

    return {
      assigneeAvatarUrl: assignee.avatarUrl,
      assigneeName: assignee.name,
      authorAvatarUrl: author.avatarUrl,
      authorName: author.name,
      commentCount: commentSummary?.commentCount ?? feedbackIssueCommentCount(comments, feedback.id),
      feedback,
      issueNumber: feedback.issueKey,
      labels: feedbackIssueLabels(feedback),
      lastActivityAt: latestText([feedback.updatedAt, threadActivityAt]) || feedback.updatedAt,
      preview: feedbackIssueBodyPreview(feedback.description),
      milestoneName: feedback.milestoneId && feedback.projectId
        ? projectById.get(feedback.projectId)?.milestones?.find(entry => entry.id === feedback.milestoneId)?.name : undefined,
      projectName: feedback.projectId ? projectById.get(feedback.projectId)?.name ?? null : null,
    };
  });
}

export function filterFeedbackIssueListItems(
  items: readonly FeedbackIssueListItem[], filters: FeedbackIssueListFilters, viewer?: FeedbackIssueProjectionViewer,
  directory?: IssueDirectory,
) {
  const parsedQuery = parseFeedbackIssueListQuery(filters.query);
  const sort = parsedQuery.sort ?? filters.sort;
  return filterFeedbackIssueListMatches(items, filters, parsedQuery, filters.listState, viewer, directory)
    .sort((left, right) => compareFeedbackIssueListItems(left, right, sort));
}

export function feedbackIssueListEffectiveSort(filters: FeedbackIssueListFilters) {
  return parseFeedbackIssueListQuery(filters.query).sort ?? filters.sort;
}

function paginateFeedbackIssueListItems(
  items: readonly FeedbackIssueListItem[],
  pagination: FeedbackIssueListPagination | null,
  sort: FeedbackIssueSortKey,
) {
  if (!pagination) {
    return {
      items: [...items],
      pageInfo: emptyFeedbackIssueListPageInfo(),
    };
  }

  const cursor = feedbackIssueListCursorFromText(pagination.cursor);
  let remaining = items;
  if (cursor?.sort === sort) {
    const fields = issueDateSortFields(sort);
    const { position, feedbackId } = cursor;
    remaining = fields && position
      ? items.filter(({ feedback }) => feedback.id !== feedbackId && compareDatePosition(feedback, position, fields) > 0)
      : items.slice(items.findIndex(item => item.feedback.id === feedbackId) + 1);
  }
  const pageItems = remaining.slice(0, pagination.limit);
  const hasMore = pagination.limit < remaining.length;
  const lastItem = pageItems.at(-1) ?? null;

  return {
    items: pageItems,
    pageInfo: {
      cursor: pagination.cursor,
      hasMore,
      limit: pagination.limit,
      nextCursor: hasMore && lastItem ? feedbackIssueListCursorForFeedback(lastItem.feedback, sort) : null,
    },
  };
}

export function feedbackIssueListCounts(items: readonly FeedbackIssueListItem[], viewer?: FeedbackIssueProjectionViewer) {
  const counts = emptyFeedbackIssueListCounts();
  for (const item of items) {
    for (const state of feedbackIssueListStates) {
      if (itemMatchesListState(item, state, viewer)) counts[state] += 1;
    }
  }
  return counts;
}

export function feedbackIssueListCountsForFilters(
  items: readonly FeedbackIssueListItem[], filters: FeedbackIssueListFilters, viewer?: FeedbackIssueProjectionViewer,
  directory?: IssueDirectory,
) {
  const parsedQuery = parseFeedbackIssueListQuery(filters.query);
  return feedbackIssueListCounts(filterFeedbackIssueListMatches(items, filters, parsedQuery, "all", viewer, directory), viewer);
}

export function feedbackIssueAssigneeOptions(items: readonly FeedbackIssueListItem[]) {
  return uniqueOptions(
    items.map((item) => ({
      label: item.assigneeName,
      value: item.feedback.assigneeUserId ?? "",
    })),
  );
}

export function feedbackIssueAuthorOptions(items: readonly FeedbackIssueListItem[]) {
  return uniqueOptions(
    items
      .filter((item) => Boolean(item.feedback.createdBy))
      .map((item) => ({
        label: item.authorName,
        value: item.feedback.createdBy ?? "",
      })),
  );
}

export function feedbackIssueLabelOptions(items: readonly FeedbackIssueListItem[]) {
  return uniqueOptions(items.flatMap((item) => item.feedback.causeCategories.map((cause) => ({ label: cause, value: cause }))));
}

function filterFeedbackIssueListMatches(
  items: readonly FeedbackIssueListItem[],
  filters: FeedbackIssueListFilters,
  parsedQuery: ParsedFeedbackIssueListQuery,
  listState: FeedbackIssueListState,
  viewer?: FeedbackIssueProjectionViewer,
  directory?: IssueDirectory,
) {
  const { today, through } = issueDueWindow(new Date());
  const resolved = resolveIssueTerms(filters, parsedQuery, directory ?? itemDirectory(items), viewer?.userId);
  if (resolved.unknown) return [];
  return items
    .filter((item) => itemMatchesListState(item, listState, viewer))
    .filter((item) => !parsedQuery.issueNumbers.length || parsedQuery.issueNumbers.some((number) => item.feedback.issueNumber === number))
    .filter((item) => parsedQuery.stateTerms.length === 0 || parsedQuery.stateTerms.some((state) => itemMatchesListState(item, state, viewer)))
    .filter(item => resolved.groups.every(term => {
      const field = term.field;
      if (field === "startDate" || field === "dueDate" || field === "closedAt") {
        const date = item.feedback[field];
        return term.matches.some(value => {
          if (value === "none") return date == null;
          if (value === "set") return date != null;
          if (!date || item.feedback.stage === "closed") return false;
          return value === "soon" ? date >= today && date <= through : date < today;
        }) !== term.negated;
      }
      const matches = field === "causeCategories"
        ? item.labels.some(label => term.matches.some(value => value !== null && normalizeSearchText(label.name).includes(value)))
        : term.matches.includes(item.feedback[field] ?? null);
      return matches !== term.negated;
    }))
    .filter((item) => textMatches(item, parsedQuery.text));
}

export function issueQueryQualifiers(query: string) {
  return Array.from(query.matchAll(queryQualifierPattern), (match) => ({
    qualifier: match[2].toLowerCase(), negated: Boolean(match[1]), value: unquoteQueryValue(match[3]),
    start: match.index, end: match.index + match[0].length, raw: match[0].trim(),
  })).filter(term => !term.negated || canNegateIssueFilter(term.qualifier));
}

export function parseFeedbackIssueListQuery(query: string): ParsedFeedbackIssueListQuery {
  const parsed: ParsedFeedbackIssueListQuery = {
    get dueTerms() { return this.terms.filter(term => term.key === "due" && !term.negated).map(term => term.value.toLowerCase()); },
    terms: [], issueNumbers: [], sort: null, requiresExtendedView: false, stateTerms: [], text: "",
  };
  const textParts: string[] = [];
  let lastIndex = 0;
  for (const { qualifier, negated, value, start, end } of issueQueryQualifiers(query)) {
    textParts.push(query.slice(lastIndex, start));
    lastIndex = end;
    const key = qualifier === "owner" ? "assignee" : qualifier;
    if (key === "sort") {
      parsed.sort = feedbackIssueSortForQueryValue(value) ?? parsed.sort;
      if (parsed.sort && (parsed.sort === "manual" || issueDateSortFields(parsed.sort))) parsed.requiresExtendedView = true;
    } else if (key === "is" && value.toLowerCase() === "unassigned") {
      parsed.terms.push({ key: "assignee", value: "none", negated: false });
    } else if (key === "is" || key === "status") {
      const state = feedbackIssueListStateForQueryValue(value);
      if (state) parsed.stateTerms.push(state);
    } else if (Object.hasOwn(filterFields, key)) {
      if (negated || key === "kind" || key === "start" || key === "completed" || (key === "due" && value.toLowerCase() === "set")
        || key === "milestone" || (key === "assignee" && isUnassigned(value))) parsed.requiresExtendedView = true;
      parsed.terms.push({ key: key as FilterKey, value, negated });
    }
  }

  textParts.push(query.slice(lastIndex));
  parsed.text = textParts.join(" ").split(/\s+/).filter((token) => {
    const number = feedbackNumberFromKey(token);
    if (number === null) return Boolean(token);
    parsed.issueNumbers.push(number);
    return false;
  }).join(" ");
  return parsed;
}

function itemMatchesListState(item: FeedbackIssueListItem, state: FeedbackIssueListState, viewer?: FeedbackIssueProjectionViewer) {
  if (state === "my_created") return viewer?.userId === item.feedback.createdBy;
  if (state === "my_subscribed") return viewer?.subscribedIssueIds.has(item.feedback.id) ?? false;
  if (state === "legacy_review") {
    return item.feedback.stage === "open" && item.feedback.priority === null && item.feedback.issueNumber <= (viewer?.legacyMaxNumber ?? 0);
  }
  if (state === "all") return true;
  if (state === "assigned") return item.feedback.requiresAction && (item.feedback.stage === "open" || item.feedback.stage === "in_progress");
  if (state === "closed") return !isFeedbackIssueOpen(item.feedback);
  if (state === "open") return activeIssueStages.includes(item.feedback.stage);
  if (state === "triage") return item.feedback.stage === "triage";
  if (state === "unread") return item.feedback.unread;
  return item.feedback.requiresAction && item.feedback.stage === "pending_verification";
}

export const activeIssueStages: readonly FeedbackStage[] = ["open", "in_progress", "pending_verification"];

export function isFeedbackIssueOpen(feedback: Pick<FeedbackWebIssue, "stage">) {
  return feedback.stage !== "closed";
}

export function feedbackIssueStateLabel(feedback: Pick<FeedbackWebIssue, "resolution" | "stage">) {
  return feedbackLifecycleLabel(feedback);
}

export function feedbackIssueDisplayId(value: string) {
  const normalized = value.replace(/^fb-/, "");
  return normalized.length > 8 ? normalized.slice(0, 8) : normalized;
}

export function feedbackIssueBodyPreview(value: string) {
  return orfRichTextMarkdownToPlainText(value, { attachmentText: "[附件]" });
}

export function feedbackIssueCommentCount(comments: readonly FeedbackWebCommentThread[], feedbackId: string) {
  const messages = comments
    .filter((thread) => thread.targetType === "feedback" && thread.targetId === feedbackId)
    .flatMap((thread) => thread.messages)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  return messages.length;
}

export function feedbackIssueLabels(feedback: Pick<FeedbackWebIssue, "causeCategories">): FeedbackIssueLabel[] {
  const causes = Array.from(new Set(feedback.causeCategories.map((cause) => cause.trim()).filter(Boolean)));
  return causes.map((cause) => ({
    key: `cause:${cause}`,
    name: cause,
    tone: causeLabelTone(cause),
  }));
}

export function feedbackIssueAssignee(feedback: Pick<FeedbackWebIssue, "assigneeUserId">, users: readonly FeedbackWebUser[]): FeedbackIssuePerson {
  const user = feedback.assigneeUserId ? users.find((item) => item.id === feedback.assigneeUserId) ?? null : null;
  return {
    avatarUrl: user?.avatarUrl ?? null,
    id: feedback.assigneeUserId || user?.id || null,
    name: user?.name ?? "未指派",
  };
}

export function feedbackIssueAuthor(feedback: Pick<FeedbackWebIssue, "createdBy">, users: readonly FeedbackWebUser[]): FeedbackIssuePerson {
  const user = users.find((item) => item.id === feedback.createdBy) ?? null;
  return {
    avatarUrl: user?.avatarUrl ?? null,
    id: user?.id ?? feedback.createdBy ?? null,
    name: user?.name ?? "未知成员",
  };
}

function compareDatePosition(
  left: FeedbackIssueDatePosition, right: FeedbackIssueDatePosition, fields: NonNullable<ReturnType<typeof issueDateSortFields>>,
) {
  for (const field of fields) {
    const a = left[field];
    const b = right[field];
    if (a !== b) return a == null ? 1 : b == null || a < b ? -1 : 1;
  }
  return compareNumber(left.issueNumber, right.issueNumber);
}

function compareFeedbackIssueListItems(left: FeedbackIssueListItem, right: FeedbackIssueListItem, sort: FeedbackIssueSortKey) {
  const dates = issueDateSortFields(sort);
  if (dates) return compareDatePosition(left.feedback, right.feedback, dates);
  if (sort === "manual") {
    const a = left.feedback.sortOrder;
    const b = right.feedback.sortOrder;
    const order = a == null ? (b == null ? 0 : 1) : b == null ? -1 : BigInt(a) - BigInt(b);
    return order < 0 ? -1 : order > 0 ? 1 : compareNumber(right.feedback.issueNumber, left.feedback.issueNumber)
      || compareTextDescending(left.feedback.id, right.feedback.id);
  }
  if (sort === "priority") {
    return compareNumber(priorityRank(left.feedback.priority), priorityRank(right.feedback.priority))
      || compareTextDescending(left.lastActivityAt, right.lastActivityAt)
      || compareTextDescending(left.feedback.createdAt, right.feedback.createdAt)
      || compareTextDescending(left.feedback.id, right.feedback.id);
  }
  if (sort === "created-desc") {
    return compareTextDescending(left.feedback.createdAt, right.feedback.createdAt) || compareTextDescending(left.feedback.id, right.feedback.id);
  }
  return compareTextDescending(left.lastActivityAt, right.lastActivityAt) || compareTextDescending(left.feedback.createdAt, right.feedback.createdAt) || compareTextDescending(left.feedback.id, right.feedback.id);
}

export function gitLabIssueSearch(token: string) {
  const match = /^([^\s#]*)#([1-9]\d*)$/.exec(token);
  if (!match || Number(match[2]) > 2147483647) return null;
  return { path: match[1].toLowerCase(), iid: Number(match[2]) };
}

function textMatches(item: FeedbackIssueListItem, text: string) {
  const normalizedText = normalizeSearchText(text);
  if (!normalizedText) return true;

  const searchable = normalizeSearchText([
    item.feedback.id,
    item.issueNumber,
    item.feedback.title,
    item.feedback.description,
  ].join(" "));
  return normalizedText.split(" ").every((token) => {
    const external = gitLabIssueSearch(token);
    const sync = item.feedback.gitlabSync;
    return searchable.includes(token) || (external && sync?.issueIid === external.iid &&
      sync.gitlabProjectPath.toLowerCase().includes(external.path));
  });
}

function itemDirectory(items: readonly FeedbackIssueListItem[]): IssueDirectory {
  const users: NamedEntry[] = [];
  const projects: { id: string; name: string; milestones: NamedEntry[] }[] = [];
  for (const { feedback, authorName, assigneeName, projectName, milestoneName } of items) {
    users.push({ id: feedback.createdBy, name: authorName });
    if (feedback.assigneeUserId) users.push({ id: feedback.assigneeUserId, name: assigneeName });
    if (feedback.projectId) projects.push({
      id: feedback.projectId, name: projectName ?? "",
      milestones: feedback.milestoneId ? [{ id: feedback.milestoneId, name: milestoneName ?? "" }] : [],
    });
  }
  return { users, projects };
}

function isUnassigned(value: string) {
  return ["none", "null", "unassigned", "未指派"].includes(normalizeSearchText(value));
}

function matchingIds(entries: readonly NamedEntry[], value: string) {
  const id = entries.find(entry => normalizeSearchText(entry.id) === value);
  return id ? [id.id] : entries.filter(entry => normalizeSearchText(entry.name) === value).map(entry => entry.id);
}

function matchingLabels(labels: Record<string, string>, value: string, nullAliases: string[] = []): (string | null)[] {
  const matches: (string | null)[] = Object.keys(labels).filter(key =>
    key.includes(value) || normalizeSearchText(labels[key]).includes(value));
  if (nullAliases.some(alias => alias.includes(value))) matches.push(null);
  return matches;
}

function termValues(key: FilterKey, value: string, directory: IssueDirectory, viewerId?: string): (string | null)[] {
  switch (key) {
    case "assignee":
    case "author":
      if (key === "assignee" && isUnassigned(value)) return [null];
      return value === "me" ? (viewerId ? [viewerId] : []) : matchingIds(directory.users, value);
    case "project": return ["unassigned", "none", "null", "未归属", "无项目"].includes(value)
      ? [null] : matchingIds(directory.projects, value);
    case "milestone": return ["none", "null", "无里程碑"].includes(value)
      ? [null] : matchingIds(directory.projects.flatMap(project => project.milestones ?? []), value);
    case "kind": return feedbackItemKindValues.filter(kind => kind === value);
    case "start":
    case "completed": return issueDatePresence.filter(term => term === value);
    case "due": return issueDueFilters.filter(term => term === value);
    case "label": return [value];
    case "stage": return matchingLabels(feedbackStageLabel, value);
    case "priority": return matchingLabels(feedbackPriorityLabel, value, ["untriaged", "none", "null", "未分诊", "无优先级"]);
    case "impact": return matchingLabels(feedbackImpactLabel, value);
    case "resolution": return matchingLabels(feedbackResolutionLabel, value, ["none", "null", "无结论"]);
  }
}

export function resolveIssueTerms(
  filters: FeedbackIssueListFilters, parsed: ParsedFeedbackIssueListQuery, directory: IssueDirectory, viewerId?: string,
) {
  const sources = [...parsed.terms];
  function add(key: FilterKey, value: string) {
    if (value !== "All") sources.push({ key, value, negated: false });
  }
  add("kind", filters.kind);
  add("start", filters.start);
  add("completed", filters.completed);
  add("due", filters.due);
  add("assignee", filters.assigneeUserId);
  add("author", filters.authorUserId);
  add("label", filters.cause);
  add("priority", filters.priority);
  add("stage", filters.stage);
  add("impact", filters.impact);
  add("resolution", filters.resolution);

  function resolve({ key, value, negated }: IssueTerm) {
    const normalized = normalizeSearchText(value);
    return { field: filterFields[key], value: normalized, negated,
      matches: normalized ? termValues(key, normalized, directory, viewerId) : [] };
  }
  const terms: ReturnType<typeof resolve>[] = [];
  // Combine alternatives before applying exclusions. Keep the original terms for chips and summaries.
  const groups: Pick<typeof terms[number], "field" | "negated" | "matches">[] = [];
  for (const key of Object.keys(filterFields) as FilterKey[]) {
    const alternatives = sources.filter(term => term.key === key).map(resolve);
    terms.push(...alternatives);
    for (const negated of [false, true]) {
      const matches = alternatives.filter(term => term.negated === negated);
      if (matches.length) groups.push({ field: filterFields[key], negated, matches: matches.flatMap(term => term.matches) });
    }
    // The page scope intersects the entire set of project alternatives from the query.
    if (key === "project" && filters.projectId !== "All") {
      const scope = resolve({ key, value: filters.projectId, negated: false });
      terms.push(scope);
      groups.push(scope);
    }
  }
  const unknown = terms.find(term => !term.matches.length);
  const conflict = groups.some(term => !term.negated && groups.some(other =>
    other.negated && term.field === other.field && term.matches.some(value => other.matches.includes(value))));
  const warning = unknown ? "未匹配到条件值 · " + unknown.value : conflict ? "筛选条件冲突" : null;
  return { terms, groups, unknown, warning };
}

function causeLabelTone(value: string): FeedbackIssueLabel["tone"] {
  if (/管理|流程|协作/.test(value)) return "gold";
  if (/技术|系统|质量|缺陷|bug/i.test(value)) return "accent";
  if (/风险|事故|阻塞/.test(value)) return "warning";
  return "neutral";
}

function feedbackIssueListInputValue(value: string | readonly string[] | null | undefined) {
  const raw = Array.isArray(value) ? value[0] ?? "" : value ?? "";
  return typeof raw === "string" ? raw.trim() : "";
}

function choiceFilter<T extends string>(value: FeedbackIssueListFilterInput["kind"], choices: readonly T[]): T | "All" {
  const normalized = feedbackIssueListInputValue(value).toLowerCase();
  return choices.find(option => option === normalized) ?? "All";
}

function feedbackIssueListStringFilter(value: string | readonly string[] | null | undefined, fallback: string) {
  return feedbackIssueListInputValue(value) || fallback;
}

function feedbackIssueListStateFilter(value: string | readonly string[] | null | undefined): FeedbackIssueListState {
  const state = feedbackIssueListStateForQueryValue(feedbackIssueListInputValue(value));
  return state ?? defaultFeedbackIssueListFilters.listState;
}

function feedbackIssueListImpactFilter(value: string | readonly string[] | null | undefined): "All" | FeedbackImpact {
  const normalized = feedbackIssueListInputValue(value).toLowerCase();
  return impactValues.has(normalized as FeedbackImpact) ? normalized as FeedbackImpact : "All";
}

function feedbackIssueListPriorityFilter(value: string | readonly string[] | null | undefined): FeedbackIssuePriorityFilter {
  const normalized = feedbackIssueListInputValue(value).toLowerCase();
  if (normalized === "untriaged" || normalized === "none" || normalized === "null" || normalized === "未分诊" || normalized === "无优先级") return "untriaged";
  return feedbackIssueListLabelKey(normalized, feedbackPriorityLabel) ?? "All";
}

function feedbackIssueListResolutionFilter(value: string | readonly string[] | null | undefined): "All" | FeedbackResolution {
  return feedbackIssueListLabelKey(feedbackIssueListInputValue(value), feedbackResolutionLabel) ?? "All";
}

function feedbackIssueListStageFilter(value: string | readonly string[] | null | undefined): "All" | FeedbackStage {
  return feedbackIssueListLabelKey(feedbackIssueListInputValue(value), feedbackStageLabel) ?? "All";
}

function feedbackIssueListLabelKey<T extends string>(value: string, labels: Record<T, string>): T | null {
  const normalized = normalizeSearchText(value);
  if (!normalized) return null;
  for (const key of Object.keys(labels) as T[]) {
    if (normalizeSearchText(key) === normalized || normalizeSearchText(labels[key]) === normalized) return key;
  }
  return null;
}

function emptyFeedbackIssueListCounts(): FeedbackIssueListCounts {
  return {
    all: 0,
    my_created: 0,
    my_subscribed: 0,
    legacy_review: 0,
    assigned: 0,
    closed: 0,
    open: 0,
    triage: 0,
    unread: 0,
    verification: 0,
  };
}

function emptyFeedbackIssueListPageInfo(): FeedbackIssueListPageInfo {
  return {
    cursor: null,
    hasMore: false,
    limit: null,
    nextCursor: null,
  };
}

export function feedbackIssueListCursorForFeedback(
  feedback: Pick<FeedbackWebIssue, "id"> & FeedbackIssueDatePosition, sort: FeedbackIssueSortKey,
) {
  const { id, startDate, dueDate, issueNumber } = feedback;
  const parts = issueDateSortFields(sort)
    ? ["v2", sort, id, startDate ?? "", dueDate ?? "", String(issueNumber)]
    : ["v1", sort, id];
  return parts.map(encodeURIComponent).join("|");
}

export function feedbackIssueListCursorFromText(value: string | null): FeedbackIssueListCursor | null {
  if (!value) return null;
  let parts: string[];
  try {
    parts = value.split("|").map(decodeURIComponent);
  } catch {
    return null;
  }
  const [version, sort, feedbackId, startDate, dueDate, number] = parts;
  const normalizedSort = sort ? feedbackIssueSortForQueryValue(sort) : null;
  if (!normalizedSort || !feedbackId) return null;
  if (version === "v1" && parts.length === 3) return { feedbackId, sort: normalizedSort };
  if (version !== "v2" || parts.length !== 6 || !issueDateSortFields(normalizedSort) || !/^[1-9][0-9]*$/.test(number)) return null;
  const position = datePositionSchema.safeParse({ startDate: startDate || null, dueDate: dueDate || null, issueNumber: Number(number) });
  return position.success ? { feedbackId, sort: normalizedSort, position: position.data } : null;
}

export function feedbackIssueListStateForQueryValue(value: string): FeedbackIssueListState | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === "my_assigned") return "assigned";
  if (normalized === "my_verification") return "verification";
  if (normalized === "my_created" || normalized === "my_subscribed" || normalized === "legacy_review") return normalized;
  if (normalized === "assigned" || normalized === "todo" || normalized === "work") return "assigned";
  if (normalized === "open" || normalized === "opened") return "open";
  if (normalized === "verification" || normalized === "verify" || normalized === "review") return "verification";
  if (normalized === "unread" || normalized === "new") return "unread";
  if (normalized === "triage" || normalized === "untriaged") return "triage";
  if (normalized === "closed" || normalized === "close") return "closed";
  if (normalized === "all") return "all";
  return null;
}

function feedbackIssueSortForQueryValue(value: string): FeedbackIssueSortKey | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === "updated") return "updated-desc";
  return feedbackIssueSortKeys.find(key => key === normalized) ?? null;
}

function unquoteQueryValue(value: string) {
  return value.trim().replace(/^"|"$/g, "").replace(/\\(["\\])/g, "$1");
}

function uniqueOptions(options: Array<{ label: string; value: string }>) {
  const byValue = new Map<string, { label: string; value: string }>();
  for (const option of options) {
    if (!option.value.trim() || byValue.has(option.value)) continue;
    byValue.set(option.value, option);
  }
  return [...byValue.values()].sort((left, right) => left.label.localeCompare(right.label, "zh-Hans-CN"));
}

function latestText(values: Array<string | null | undefined>) {
  let latest = "";
  for (const value of values) {
    if (!value) continue;
    if (!latest || timestamp(value) > timestamp(latest)) latest = value;
  }
  return latest;
}

function timestamp(value: string) {
  const dateValue = Date.parse(value);
  return Number.isFinite(dateValue) ? dateValue : 0;
}

function normalizeSearchText(value: string) {
  return value.trim().replace(/\s+/g, " ").toLocaleLowerCase();
}

function compareText(left: string, right: string) {
  if (left === right) return 0;
  return left > right ? 1 : -1;
}

function compareTextDescending(left: string, right: string) {
  return compareText(right, left);
}

function compareNumber(left: number, right: number) {
  return left === right ? 0 : left > right ? 1 : -1;
}

export function priorityRank(priority: FeedbackPriority | null) {
  if (priority === "p0") return 0;
  if (priority === "p1") return 1;
  if (priority === "p2") return 2;
  if (priority === "p3") return 3;
  return 4;
}
