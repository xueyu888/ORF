import { canReadWorkLog } from "../access/resourceAudience";
import { workLogVisibilityFilter } from "../workLogs/workLogAccess";
import { and, asc, desc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import type {
  IssueWorkLogSummary,
  WorkLogActivityItem,
  WorkLogCategoryOption,
  WorkLogClassificationDecisionOperation,
  WorkLogClassificationKind,
  WorkLogClassificationSuggestion,
  WorkLogEntry,
  WorkLogReport,
  WorkLogReportScope,
} from "@orf/contracts/types/orf";
import {
  canUseWorkLogCategories,
  doesWorkLogClassificationSuggestionMatch,
  findBuiltInWorkLogCategoryForInput,
  listBuiltInWorkLogCategoryOptions,
  workLogEntryClassification,
  type WorkLogEntryClassification,
  type WorkLogClassificationSelection,
} from "@orf/contracts/domain/orfWorkLogs";
import { normalizeWorkLogCategoryDisplayName, normalizeWorkLogEntryInput, workLogIssueSnapshot, type WorkLogDayEntryInput } from "../workLogs/workLogEntryInput";
import { requireFeedbackReferenceProvider } from "../references/feedbackReferenceRegistry";
import { findLegacyWorkLogObjective, legacySuggestionTarget } from "../workLogs/legacyWorkLogObjectives";
import { avatarUrlForUser } from "../users/avatar/avatarRepository";
import { db } from "../db/client";
import { commentThreads, teamMembers, users, workLogCategories, workLogClassificationDecisions, workLogEntries } from "../db/schema";
import { publishRealtimeReadModelInvalidation } from "../realtime/realtimeEventBus";
import type { AuthenticatedOrfUser } from "../auth/accessPolicy";
import type { RuntimeScope } from "./runtimeScope";
import { runtimeScopeStorageId } from "./runtimeScope";
import { reconcileWorkLogReminderState } from "../workLogs/workLogReminderState";
import { notifyTeamOfWorkLogSubmission } from "../workLogs/workLogSubmissionNotification";

export type WorkLogDaySaveOutcome =
  | { status: "ok"; entries: WorkLogEntry[] }
  | { status: "forbidden" }
  | { status: "notFound" }
  | {
      status: "invalid";
      reason:
        | "categoryForbidden"
        | "classificationConflict"
        | "emptyBody"
        | "estimateRequired"
        | "invalidCategory"
        | "invalidDuration"
        | "invalidEstimate"
        | "invalidIssue"
        | "invalidObjective"
        | "objectiveRequired";
    };

export type WorkLogActivityQuery = {
  entryId?: string;
  from?: string;
  limit?: number;
  objectiveId?: string;
  to?: string;
  userId?: string;
};

export type WorkLogReportQuery = {
  from: string;
  scope: WorkLogReportScope;
  to: string;
};

const nowIso = () => new Date().toISOString();
const makeWorkLogId = () => `worklog-${Date.now()}-${Math.random().toString(16).slice(2)}-${randomUUID()}`;
const makeWorkLogCategoryId = () => `worklog-category-${Date.now()}-${Math.random().toString(16).slice(2)}-${randomUUID()}`;
const makeWorkLogClassificationDecisionId = () => `worklog-classification-decision-${Date.now()}-${randomUUID()}`;

function normalizeWorkLogCategoryNameKey(value: string) {
  return normalizeWorkLogCategoryDisplayName(value).toLocaleLowerCase();
}

function toWorkLogEntry(row: typeof workLogEntries.$inferSelect): WorkLogEntry {
  return {
    id: row.id,
    authorUserId: row.authorUserId,
    authorNameSnapshot: row.authorNameSnapshot,
    workDate: row.workDate,
    issueId: row.issueId,
    issueKeySnapshot: row.issueKeySnapshot,
    issueTitleSnapshot: row.issueTitleSnapshot,
    objectiveId: row.objectiveId,
    objectiveIdSnapshot: row.objectiveIdSnapshot,
    objectiveTitleSnapshot: row.objectiveTitleSnapshot,
    categoryId: row.categoryId,
    categoryIdSnapshot: row.categoryIdSnapshot,
    categoryNameSnapshot: row.categoryNameSnapshot,
    bodyMarkdown: row.bodyMarkdown,
    remainingEstimatePercent: row.remainingEstimatePercent,
    durationMinutes: row.durationMinutes,
    sortOrder: row.sortOrder,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function reconcileReminderAfterWorkLogChange(teamId: string, userId: string) {
  void reconcileWorkLogReminderState({
    publishRealtime: true,
    teamId,
    userId,
  }).catch((error) => {
    console.warn("[work-log] reminder state reconciliation failed", { teamId, userId }, error);
  });
}

export async function listWorkLogCategoryOptions(
  scope: RuntimeScope,
  user: AuthenticatedOrfUser,
): Promise<WorkLogCategoryOption[]> {
  const builtInCategories = listBuiltInWorkLogCategoryOptions(user);
  if (!canUseWorkLogCategories(user)) return builtInCategories;

  const builtInNames = new Set(builtInCategories.map((category) => normalizeWorkLogCategoryNameKey(category.name)));
  const rows = await db
    .select({
      id: workLogCategories.id,
      name: workLogCategories.name,
      createdAt: workLogCategories.createdAt,
      updatedAt: workLogCategories.updatedAt,
    })
    .from(workLogCategories)
    .where(eq(workLogCategories.teamId, runtimeScopeStorageId(scope)))
    .orderBy(asc(workLogCategories.name), asc(workLogCategories.id));
  return [
    ...builtInCategories,
    ...rows
      .filter((row) => !builtInNames.has(normalizeWorkLogCategoryNameKey(row.name)))
      .map((row) => ({
        ...row,
        source: "managed" as const,
      })),
  ];
}

export async function listMyWorkLogDay(userId: string, scope: RuntimeScope, workDate: string): Promise<WorkLogEntry[]> {
  const rows = await db
    .select()
    .from(workLogEntries)
    .where(and(
      eq(workLogEntries.teamId, runtimeScopeStorageId(scope)),
      eq(workLogEntries.authorUserId, userId),
      eq(workLogEntries.workDate, workDate),
    ))
    .orderBy(asc(workLogEntries.sortOrder), asc(workLogEntries.createdAt), asc(workLogEntries.id));
  return rows.map(toWorkLogEntry);
}

async function getNextWorkLogSortOrder(scope: RuntimeScope, userId: string, workDate: string) {
  const rows = await db
    .select({ sortOrder: workLogEntries.sortOrder })
    .from(workLogEntries)
    .where(and(
      eq(workLogEntries.teamId, runtimeScopeStorageId(scope)),
      eq(workLogEntries.authorUserId, userId),
      eq(workLogEntries.workDate, workDate),
    ));
  return Math.max(-1, ...rows.map((row) => row.sortOrder)) + 1;
}

type ResolvedWorkLogCategory = {
  name: string;
  snapshotCategoryId: string | null;
  storageCategoryId: string | null;
};

async function findWorkLogCategoryById(scope: RuntimeScope, categoryId: string) {
  const [category] = await db
    .select({
      id: workLogCategories.id,
      name: workLogCategories.name,
    })
    .from(workLogCategories)
    .where(and(eq(workLogCategories.teamId, runtimeScopeStorageId(scope)), eq(workLogCategories.id, categoryId)))
    .limit(1);
  return category ?? null;
}

async function findWorkLogCategoryByName(scope: RuntimeScope, name: string) {
  const [category] = await db
    .select({
      id: workLogCategories.id,
      name: workLogCategories.name,
    })
    .from(workLogCategories)
    .where(and(eq(workLogCategories.teamId, runtimeScopeStorageId(scope)), eq(workLogCategories.normalizedName, normalizeWorkLogCategoryNameKey(name))))
    .limit(1);
  return category ?? null;
}

async function suggestedWorkLogClassificationSnapshot(input: {
  scope: RuntimeScope;
  suggestion: WorkLogClassificationSuggestion;
  user: AuthenticatedOrfUser;
}) {
  const { suggestion } = input;
  if (suggestion.kind === "objective") {
    return legacySuggestionTarget(input.scope, suggestion.objectiveId ?? "");
  }
  if (suggestion.kind === "category") {
    const categoryId = suggestion.categoryId ?? "";
    const builtInCategory = listBuiltInWorkLogCategoryOptions(input.user).find((category) => category.id === categoryId);
    const category = builtInCategory ?? (categoryId ? await findWorkLogCategoryById(input.scope, categoryId) : null);
    return { targetId: categoryId || null, targetName: category?.name ?? (categoryId || "未知分类") };
  }
  if (suggestion.kind === "newCategory") {
    const categoryName = normalizeWorkLogCategoryDisplayName(suggestion.categoryName ?? "");
    return { targetId: null, targetName: categoryName || "新分类" };
  }
  return { targetId: null, targetName: "未归类" };
}

async function buildWorkLogClassificationDecision(input: {
  bodyMarkdownSnapshot: string;
  createdAt: string;
  entryId: string;
  operation: WorkLogClassificationDecisionOperation;
  scope: RuntimeScope;
  selected: WorkLogClassificationSelection;
  suggestion?: WorkLogClassificationSuggestion | null;
  user: AuthenticatedOrfUser;
}) {
  if (!input.suggestion || !canUseWorkLogCategories(input.user)) return null;
  const suggestedTarget = await suggestedWorkLogClassificationSnapshot({
    scope: input.scope,
    suggestion: input.suggestion,
    user: input.user,
  });
  return {
    id: makeWorkLogClassificationDecisionId(),
    teamId: runtimeScopeStorageId(input.scope),
    entryId: input.entryId,
    operation: input.operation,
    suggestedKind: input.suggestion.kind,
    suggestedTargetId: suggestedTarget.targetId,
    suggestedTargetName: suggestedTarget.targetName,
    suggestedConfidence: input.suggestion.confidence,
    suggestedReason: input.suggestion.reason?.trim() || null,
    bodyMarkdownSnapshot: input.bodyMarkdownSnapshot,
    selectedKind: input.selected.kind,
    selectedTargetId: input.selected.targetId,
    selectedTargetName: input.selected.targetName,
    isMatch: doesWorkLogClassificationSuggestionMatch(input.suggestion, input.selected),
    createdAt: input.createdAt,
  };
}

async function resolveOrCreateWorkLogCategoryForInput(input: {
  categoryId: string | null;
  categoryName: string;
  scope: RuntimeScope;
  user: AuthenticatedOrfUser;
}): Promise<{ status: "ok"; category: ResolvedWorkLogCategory | null } | { status: "invalid"; reason: "invalidCategory" }> {
  const builtInCategory = findBuiltInWorkLogCategoryForInput(input.user, {
    categoryId: input.categoryId,
    categoryName: input.categoryName,
  });
  if (builtInCategory) {
    return {
      status: "ok",
      category: {
        name: builtInCategory.name,
        snapshotCategoryId: builtInCategory.id,
        storageCategoryId: null,
      },
    };
  }

  if (input.categoryId) {
    const category = await findWorkLogCategoryById(input.scope, input.categoryId);
    return category
      ? {
          status: "ok",
          category: {
            name: category.name,
            snapshotCategoryId: category.id,
            storageCategoryId: category.id,
          },
        }
      : { status: "invalid", reason: "invalidCategory" };
  }
  if (!input.categoryName) {
    return { status: "ok", category: null };
  }

  const existing = await findWorkLogCategoryByName(input.scope, input.categoryName);
  if (existing) {
    return {
      status: "ok",
      category: {
        name: existing.name,
        snapshotCategoryId: existing.id,
        storageCategoryId: existing.id,
      },
    };
  }

  const now = nowIso();
  const [created] = await db
    .insert(workLogCategories)
    .values({
      id: makeWorkLogCategoryId(),
      teamId: runtimeScopeStorageId(input.scope),
      name: input.categoryName,
      normalizedName: normalizeWorkLogCategoryNameKey(input.categoryName),
      createdByUserId: input.user.id,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing({ target: [workLogCategories.teamId, workLogCategories.normalizedName] })
    .returning({
      id: workLogCategories.id,
      name: workLogCategories.name,
    });
  if (created) {
    return {
      status: "ok",
      category: {
        name: created.name,
        snapshotCategoryId: created.id,
        storageCategoryId: created.id,
      },
    };
  }

  const raced = await findWorkLogCategoryByName(input.scope, input.categoryName);
  return raced
    ? {
        status: "ok",
        category: {
          name: raced.name,
          snapshotCategoryId: raced.id,
          storageCategoryId: raced.id,
        },
      }
    : { status: "invalid", reason: "invalidCategory" };
}

async function prepareWorkLogEntry(
  user: AuthenticatedOrfUser,
  scope: RuntimeScope,
  input: WorkLogDayEntryInput,
  existing?: WorkLogEntry,
) {
  const normalized = normalizeWorkLogEntryInput(user, input, existing);
  if (normalized.status !== "ok") return normalized;

  const { patch, newIssueId, newObjectiveId, categoryInput } = normalized;
  if (newIssueId) {
    const [issue] = await requireFeedbackReferenceProvider().getReferences(
      { storageScopeId: runtimeScopeStorageId(scope) }, [newIssueId],
    );
    if (!issue) return { status: "invalid" as const, reason: "invalidIssue" as const };
    Object.assign(patch, workLogIssueSnapshot(issue));
  }
  if (newObjectiveId) {
    const objective = await findLegacyWorkLogObjective(newObjectiveId, user, scope);
    if (!objective) return { status: "invalid" as const, reason: "invalidObjective" as const };
    patch.objectiveId = objective.id;
    patch.objectiveIdSnapshot = objective.id;
    patch.objectiveTitleSnapshot = objective.title;
  }
  if (categoryInput) {
    const result = await resolveOrCreateWorkLogCategoryForInput({ ...categoryInput, scope, user });
    if (result.status !== "ok") return result;
    patch.categoryId = result.category?.storageCategoryId ?? null;
    patch.categoryIdSnapshot = result.category?.snapshotCategoryId ?? null;
    patch.categoryNameSnapshot = result.category?.name ?? null;
  }

  const classification = workLogEntryClassification({ ...existing, ...patch });
  const selected: WorkLogClassificationSelection = {
    kind: classification.kind,
    targetId: classification.categoryId ?? classification.objectiveId,
    targetName: classification.title,
  };
  return { status: "ok" as const, patch, selected };
}

export async function createMyWorkLogEntry(
  user: AuthenticatedOrfUser,
  scope: RuntimeScope,
  workDate: string,
  input: WorkLogDayEntryInput,
): Promise<WorkLogDaySaveOutcome> {
  if (user.role !== "admin" && user.role !== "member") {
    return { status: "forbidden" };
  }

  const prepared = await prepareWorkLogEntry(user, scope, input);
  if (prepared.status !== "ok") return prepared;

  const storageScopeId = runtimeScopeStorageId(scope);
  const updatedAt = nowIso();
  const entryId = makeWorkLogId();
  const classificationDecision = await buildWorkLogClassificationDecision({
    bodyMarkdownSnapshot: prepared.patch.bodyMarkdown,
    createdAt: updatedAt,
    entryId,
    operation: "create",
    scope,
    selected: prepared.selected,
    suggestion: input.classificationSuggestion,
    user,
  });
  const sortOrder = await getNextWorkLogSortOrder(scope, user.id, workDate);
  const entryRow = {
    id: entryId,
    teamId: storageScopeId,
    authorUserId: user.id,
    authorNameSnapshot: user.name,
    workDate,
    ...prepared.patch,
    sortOrder,
    createdAt: updatedAt,
    updatedAt,
  };
  await db.transaction(async (tx) => {
    await tx.insert(workLogEntries).values(entryRow);
    if (classificationDecision) {
      await tx.insert(workLogClassificationDecisions).values(classificationDecision);
    }
  });

  publishRealtimeReadModelInvalidation(storageScopeId, {
    actorUserId: user.id,
    models: ["workLogs"],
    reason: "workLog.changed",
    target: { id: `${user.id}:${workDate}`, type: "workLog" },
  });
  reconcileReminderAfterWorkLogChange(storageScopeId, user.id);
  await notifyTeamOfWorkLogSubmission({
    authorName: user.name,
    authorUserId: user.id,
    classificationKind: prepared.selected.kind,
    classificationTitle: prepared.selected.targetName,
    entryId,
    teamId: storageScopeId,
    workDate,
  }).catch((error) => {
    console.warn("[work-log] submission notification failed", { entryId, teamId: storageScopeId }, error);
  });

  return { status: "ok", entries: await listMyWorkLogDay(user.id, scope, workDate) };
}

export async function updateMyWorkLogEntry(
  user: AuthenticatedOrfUser,
  scope: RuntimeScope,
  entryId: string,
  input: WorkLogDayEntryInput,
): Promise<WorkLogDaySaveOutcome> {
  if (user.role !== "admin" && user.role !== "member") {
    return { status: "forbidden" };
  }

  const storageScopeId = runtimeScopeStorageId(scope);
  const [existing] = await db
    .select()
    .from(workLogEntries)
    .where(and(eq(workLogEntries.teamId, storageScopeId), eq(workLogEntries.authorUserId, user.id), eq(workLogEntries.id, entryId)))
    .limit(1);
  if (!existing) {
    return { status: "notFound" };
  }

  const prepared = await prepareWorkLogEntry(user, scope, input, existing);
  if (prepared.status !== "ok") return prepared;

  const updatedAt = nowIso();
  const savedWorkDate = input.workDate?.trim() || existing.workDate;
  const savedSortOrder = savedWorkDate === existing.workDate
    ? existing.sortOrder
    : await getNextWorkLogSortOrder(scope, user.id, savedWorkDate);
  const classificationDecision = await buildWorkLogClassificationDecision({
    bodyMarkdownSnapshot: prepared.patch.bodyMarkdown,
    createdAt: updatedAt,
    entryId: existing.id,
    operation: "update",
    scope,
    selected: prepared.selected,
    suggestion: input.classificationSuggestion,
    user,
  });
  await db.transaction(async (tx) => {
    await tx
      .update(workLogEntries)
      .set({
        ...prepared.patch,
        sortOrder: savedSortOrder,
        updatedAt,
        workDate: savedWorkDate,
      })
      .where(eq(workLogEntries.id, existing.id));
    if (classificationDecision) {
      await tx.insert(workLogClassificationDecisions).values(classificationDecision);
    }
  });

  const invalidationDates = new Set([existing.workDate, savedWorkDate]);
  for (const invalidationDate of invalidationDates) {
    publishRealtimeReadModelInvalidation(storageScopeId, {
      actorUserId: user.id,
      models: ["workLogs"],
      reason: "workLog.changed",
      target: { id: `${user.id}:${invalidationDate}`, type: "workLog" },
    });
  }
  reconcileReminderAfterWorkLogChange(storageScopeId, user.id);

  return { status: "ok", entries: await listMyWorkLogDay(user.id, scope, savedWorkDate) };
}

export async function deleteMyWorkLogEntry(
  user: AuthenticatedOrfUser,
  scope: RuntimeScope,
  entryId: string,
): Promise<WorkLogDaySaveOutcome> {
  if (user.role !== "admin" && user.role !== "member") {
    return { status: "forbidden" };
  }

  const storageScopeId = runtimeScopeStorageId(scope);
  const [existing] = await db
    .select()
    .from(workLogEntries)
    .where(and(eq(workLogEntries.teamId, storageScopeId), eq(workLogEntries.authorUserId, user.id), eq(workLogEntries.id, entryId)))
    .limit(1);
  if (!existing) {
    return { status: "notFound" };
  }

  await db.transaction(async (tx) => {
    await tx.delete(commentThreads).where(and(eq(commentThreads.targetType, "workLog"), eq(commentThreads.targetId, existing.id)));
    await tx.delete(workLogEntries).where(eq(workLogEntries.id, existing.id));
  });

  publishRealtimeReadModelInvalidation(storageScopeId, {
    actorUserId: user.id,
    models: ["workLogs"],
    reason: "workLog.changed",
    target: { id: `${user.id}:${existing.workDate}`, type: "workLog" },
  });
  reconcileReminderAfterWorkLogChange(storageScopeId, user.id);

  return { status: "ok", entries: await listMyWorkLogDay(user.id, scope, existing.workDate) };
}

export async function listIssueWorkLogs(scope: RuntimeScope, viewerUserId: string, idOrKey: string): Promise<IssueWorkLogSummary[] | null> {
  const storageScopeId = runtimeScopeStorageId(scope);
  const [issue] = await requireFeedbackReferenceProvider().getReferences({ storageScopeId }, [idOrKey]);
  if (!issue) return null;
  return db.select({
    id: workLogEntries.id,
    authorUserId: workLogEntries.authorUserId,
    authorNameSnapshot: workLogEntries.authorNameSnapshot,
    workDate: workLogEntries.workDate,
    durationMinutes: workLogEntries.durationMinutes,
    bodyPreview: sql<string>`left(${workLogEntries.bodyMarkdown}, 240)`,
    createdAt: workLogEntries.createdAt,
    updatedAt: workLogEntries.updatedAt,
  }).from(workLogEntries).where(and(
    eq(workLogEntries.teamId, storageScopeId),
    eq(workLogEntries.issueId, issue.id),
    workLogVisibilityFilter(viewerUserId),
  )).orderBy(desc(workLogEntries.workDate), desc(workLogEntries.updatedAt), desc(workLogEntries.id));
}

export async function listWorkLogActivity(scope: RuntimeScope, viewerUserId: string, query: WorkLogActivityQuery = {}): Promise<WorkLogActivityItem[]> {
  const storageScopeId = runtimeScopeStorageId(scope);
  const filters = [eq(workLogEntries.teamId, storageScopeId), workLogVisibilityFilter(viewerUserId)];
  if (query.from) {
    filters.push(gte(workLogEntries.workDate, query.from));
  }
  if (query.to) {
    filters.push(lte(workLogEntries.workDate, query.to));
  }
  if (query.userId) {
    filters.push(eq(workLogEntries.authorUserId, query.userId));
  }
  if (query.objectiveId) {
    filters.push(eq(workLogEntries.objectiveIdSnapshot, query.objectiveId));
  }
  if (query.entryId) {
    filters.push(eq(workLogEntries.id, query.entryId));
  }

  const rows = await db
    .select({
      entry: workLogEntries,
      authorAvatarObjectKey: users.avatarObjectKey,
      authorAvatarUpdatedAt: users.avatarUpdatedAt,
      authorCurrentName: users.name,
    })
    .from(workLogEntries)
    .leftJoin(users, eq(workLogEntries.authorUserId, users.id))
    .where(and(...filters))
    .orderBy(desc(workLogEntries.workDate), desc(workLogEntries.updatedAt), desc(workLogEntries.createdAt), asc(workLogEntries.sortOrder))
    .limit(Math.max(1, Math.min(query.limit ?? 80, 160)));

  return rows.map((row) => ({
    ...toWorkLogEntry(row.entry),
    authorAvatarUrl: row.authorCurrentName
      ? avatarUrlForUser({
          id: row.entry.authorUserId,
          avatarObjectKey: row.authorAvatarObjectKey,
          avatarUpdatedAt: row.authorAvatarUpdatedAt,
        })
      : null,
    authorCurrentName: row.authorCurrentName,
  }));
}

type ReportClassificationAccumulator = WorkLogEntryClassification & {
  entryCount: number;
  latestEntryAt: string | null;
  latestRemainingEstimatePercent: number | null;
  totalDurationMinutes: number;
};

type ReportCellAccumulator = {
  userId: string;
  date: string;
  entryCount: number;
  entries: Array<{
    id: string;
    categoryId: string | null;
    classificationKind: WorkLogClassificationKind;
    classificationTitle: string;
    objectiveId: string | null;
    bodyMarkdown: string;
    durationMinutes: number | null;
    remainingEstimatePercent: number | null;
    createdAt: string;
    updatedAt: string;
  }>;
  latestEntryAt: string | null;
  latestRemainingEstimatePercent: number | null;
  classificationIds: Set<string>;
  classifications: Map<string, ReportClassificationAccumulator>;
  remainingValues: number[];
  totalDurationMinutes: number;
};

function dateRangeDays(from: string, to: string) {
  const days: string[] = [];
  const cursor = new Date(`${from}T00:00:00`);
  const end = new Date(`${to}T00:00:00`);
  while (!Number.isNaN(cursor.getTime()) && !Number.isNaN(end.getTime()) && cursor.getTime() <= end.getTime() && days.length <= 120) {
    days.push(dateOnlyString(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return days;
}

function dateOnlyString(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function averagePercent(values: number[]) {
  if (values.length === 0) return null;
  return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

function isLaterTimestamp(left: string | null, right: string) {
  return !left || new Date(right).getTime() >= new Date(left).getTime();
}

function workLogClassificationKey(classification: WorkLogEntryClassification) {
  if (classification.kind === "objective") {
    return `objective:${classification.objectiveId ?? classification.title}`;
  }
  if (classification.kind === "category") {
    return `category:${classification.categoryId ?? classification.title}`;
  }
  return "uncategorized";
}

export async function getWorkLogReport(
  user: AuthenticatedOrfUser,
  scope: RuntimeScope,
  query: WorkLogReportQuery,
): Promise<WorkLogReport> {
  const storageScopeId = runtimeScopeStorageId(scope);
  const userFilters = [
    eq(teamMembers.teamId, storageScopeId),
    eq(users.status, "active"),
    or(eq(teamMembers.role, "admin"), eq(teamMembers.role, "member")),
  ];
  if (query.scope === "mine") {
    userFilters.push(eq(users.id, user.id));
  }

  const allUserRows = await db
    .select({
      avatarObjectKey: users.avatarObjectKey,
      avatarUpdatedAt: users.avatarUpdatedAt,
      id: users.id,
      name: users.name,
      role: teamMembers.role,
    })
    .from(teamMembers)
    .innerJoin(users, eq(teamMembers.userId, users.id))
    .where(and(...userFilters))
    .orderBy(asc(users.name), asc(users.id));
  const userRows = allUserRows.filter((row) => canReadWorkLog(row.id, user.id));
  const userIds = userRows.map((row) => row.id);
  const days = dateRangeDays(query.from, query.to);
  const cellMap = new Map<string, ReportCellAccumulator>();
  const userRemainingValues = new Map<string, number[]>();
  const userDurationMinutes = new Map<string, number>();
  const totalRemainingValues: number[] = [];
  let totalDurationMinutes = 0;

  for (const row of userRows) {
    userRemainingValues.set(row.id, []);
    userDurationMinutes.set(row.id, 0);
    for (const date of days) {
      cellMap.set(`${row.id}:${date}`, {
        userId: row.id,
        date,
        entryCount: 0,
        entries: [],
        latestEntryAt: null,
        latestRemainingEstimatePercent: null,
        classificationIds: new Set(),
        classifications: new Map(),
        remainingValues: [],
        totalDurationMinutes: 0,
      });
    }
  }

  if (userIds.length > 0 && days.length > 0) {
    const entryFilters = [
      eq(workLogEntries.teamId, storageScopeId),
      gte(workLogEntries.workDate, query.from),
      lte(workLogEntries.workDate, query.to),
      inArray(workLogEntries.authorUserId, userIds),
    ];
    const entryRows = await db
      .select()
      .from(workLogEntries)
      .where(and(...entryFilters))
      .orderBy(asc(workLogEntries.workDate), asc(workLogEntries.sortOrder), asc(workLogEntries.createdAt), asc(workLogEntries.id));

    for (const entry of entryRows) {
      const key = `${entry.authorUserId}:${entry.workDate}`;
      const cell = cellMap.get(key);
      if (!cell) continue;

      const classification = workLogEntryClassification(entry);
      cell.entryCount += 1;
      cell.entries.push({
        id: entry.id,
        categoryId: classification.categoryId,
        classificationKind: classification.kind,
        classificationTitle: classification.title,
        objectiveId: classification.objectiveId,
        bodyMarkdown: entry.bodyMarkdown,
        durationMinutes: entry.durationMinutes,
        remainingEstimatePercent: entry.remainingEstimatePercent,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
      });
      cell.classificationIds.add(workLogClassificationKey(classification));
      if (isLaterTimestamp(cell.latestEntryAt, entry.updatedAt)) {
        cell.latestEntryAt = entry.updatedAt;
        cell.latestRemainingEstimatePercent = entry.remainingEstimatePercent;
      }
      if (entry.remainingEstimatePercent !== null) {
        cell.remainingValues.push(entry.remainingEstimatePercent);
        userRemainingValues.get(entry.authorUserId)?.push(entry.remainingEstimatePercent);
        totalRemainingValues.push(entry.remainingEstimatePercent);
      }
      if (entry.durationMinutes !== null) {
        cell.totalDurationMinutes += entry.durationMinutes;
        userDurationMinutes.set(entry.authorUserId, (userDurationMinutes.get(entry.authorUserId) ?? 0) + entry.durationMinutes);
        totalDurationMinutes += entry.durationMinutes;
      }

      const classificationKey = workLogClassificationKey(classification);
      const classificationItem = cell.classifications.get(classificationKey) ?? {
        ...classification,
        entryCount: 0,
        latestEntryAt: null,
        latestRemainingEstimatePercent: null,
        totalDurationMinutes: 0,
      };
      classificationItem.entryCount += 1;
      if (entry.durationMinutes !== null) {
        classificationItem.totalDurationMinutes += entry.durationMinutes;
      }
      if (isLaterTimestamp(classificationItem.latestEntryAt, entry.updatedAt)) {
        classificationItem.latestEntryAt = entry.updatedAt;
        classificationItem.latestRemainingEstimatePercent = entry.remainingEstimatePercent;
      }
      cell.classifications.set(classificationKey, classificationItem);
    }
  }

  const cells = Array.from(cellMap.values()).map((cell) => ({
    userId: cell.userId,
    date: cell.date,
    entryCount: cell.entryCount,
    classificationCount: cell.classificationIds.size,
    latestEntryAt: cell.latestEntryAt,
    latestRemainingEstimatePercent: cell.latestRemainingEstimatePercent,
    totalDurationMinutes: cell.totalDurationMinutes,
    entries: cell.entries,
    classifications: Array.from(cell.classifications.values())
      .sort((left, right) => right.entryCount - left.entryCount || left.title.localeCompare(right.title))
      .map((classification) => ({
        kind: classification.kind,
        objectiveId: classification.objectiveId,
        categoryId: classification.categoryId,
        title: classification.title,
        entryCount: classification.entryCount,
        latestRemainingEstimatePercent: classification.latestRemainingEstimatePercent,
        totalDurationMinutes: classification.totalDurationMinutes,
      })),
  }));
  const cellsByUser = new Map<string, typeof cells>();
  for (const cell of cells) {
    const items = cellsByUser.get(cell.userId) ?? [];
    items.push(cell);
    cellsByUser.set(cell.userId, items);
  }

  const usersWithEntries = new Set<string>();
  const activeDates = new Set<string>();
  const totalClassificationIds = new Set<string>();
  const usersReport = userRows.map((row) => {
    const role = row.role === "admin" ? "admin" as const : "member" as const;
    const userCells = cellsByUser.get(row.id) ?? [];
    const coveredClassificationIds = new Set<string>();
    let totalEntries = 0;
    let activeDays = 0;
    for (const cell of userCells) {
      totalEntries += cell.entryCount;
      if (cell.entryCount > 0) {
        activeDays += 1;
        usersWithEntries.add(row.id);
        activeDates.add(cell.date);
      }
      for (const classification of cell.classifications) {
        const key = `${classification.kind}:${classification.objectiveId ?? classification.categoryId ?? classification.title}`;
        coveredClassificationIds.add(key);
        totalClassificationIds.add(key);
      }
    }

    return {
      id: row.id,
      name: row.name,
      avatarUrl: avatarUrlForUser({
        id: row.id,
        avatarObjectKey: row.avatarObjectKey,
        avatarUpdatedAt: row.avatarUpdatedAt,
      }),
      role,
      totalEntries,
      activeDays,
      coveredClassificationCount: coveredClassificationIds.size,
      averageRemainingEstimatePercent: averagePercent(userRemainingValues.get(row.id) ?? []),
      totalDurationMinutes: userDurationMinutes.get(row.id) ?? 0,
    };
  });

  return {
    scope: query.scope,
    from: query.from,
    to: query.to,
    users: usersReport,
    cells,
    totals: {
      totalEntries: cells.reduce((sum, cell) => sum + cell.entryCount, 0),
      activeDays: activeDates.size,
      usersWithEntries: usersWithEntries.size,
      coveredClassificationCount: totalClassificationIds.size,
      averageRemainingEstimatePercent: averagePercent(totalRemainingValues),
      totalDurationMinutes,
    },
  };
}
