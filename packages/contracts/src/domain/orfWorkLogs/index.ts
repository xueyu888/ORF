import type {
  WorkLogCategoryOption,
  WorkLogClassificationKind,
  WorkLogClassificationSuggestion,
  WorkLogEntry,
} from "../../types/orf";
type WorkLogPermissionUser = {
  name?: string | null;
  role?: string | null;
  status?: string | null;
};

type WorkLogBuiltInCategoryPolicy = {
  id: string;
  name: string;
  audience: "allWritableUsers";
};

export type WorkLogClassificationSelection = {
  kind: WorkLogClassificationKind;
  targetId: string | null;
  targetName: string;
};

export type WorkLogEntryClassification = {
  categoryId: string | null;
  kind: WorkLogClassificationKind;
  objectiveId: string | null;
  title: string;
};

export function workLogEntryClassification(entry: Pick<WorkLogEntry,
  "objectiveIdSnapshot" | "objectiveTitleSnapshot" | "categoryIdSnapshot" | "categoryNameSnapshot"
>): WorkLogEntryClassification {
  // A category chosen later takes precedence without erasing the original goal or progress.
  if (entry.categoryIdSnapshot || entry.categoryNameSnapshot) {
    return {
      categoryId: entry.categoryIdSnapshot ?? null,
      kind: "category",
      objectiveId: null,
      title: entry.categoryNameSnapshot ?? entry.categoryIdSnapshot ?? "历史分类",
    };
  }
  if (entry.objectiveIdSnapshot || entry.objectiveTitleSnapshot) {
    return {
      categoryId: null,
      kind: "objective",
      objectiveId: entry.objectiveIdSnapshot ?? null,
      title: entry.objectiveTitleSnapshot ?? entry.objectiveIdSnapshot ?? "历史目标",
    };
  }
  return { categoryId: null, kind: "uncategorized", objectiveId: null, title: "未归类" };
}

// Repeated entryId query parameters must fit in one HTTP request line.
export const workLogCommentBatchSize = 48;
export const workLogBuiltInCategoryPolicies = [
  {
    id: "builtin:leave",
    name: "请假",
    audience: "allWritableUsers",
  },
] as const satisfies readonly WorkLogBuiltInCategoryPolicy[];
const workLogBuiltInCategoriesById = new Map<string, WorkLogBuiltInCategoryPolicy>(
  workLogBuiltInCategoryPolicies.map((category) => [category.id, category]),
);

function normalizedCategoryName(value: string | null | undefined) {
  return value?.replace(/\s+/g, " ").trim().toLocaleLowerCase() ?? "";
}

export function doesWorkLogClassificationSuggestionMatch(
  suggestion: WorkLogClassificationSuggestion,
  selected: WorkLogClassificationSelection,
) {
  if (suggestion.kind === "category") {
    return selected.kind === "category" && selected.targetId === suggestion.categoryId;
  }
  if (suggestion.kind === "newCategory") {
    return selected.kind === "category" &&
      normalizedCategoryName(selected.targetName) === normalizedCategoryName(suggestion.categoryName);
  }
  return selected.kind === "uncategorized";
}

function canWriteWorkLog(user: WorkLogPermissionUser | null | undefined) {
  if (!user) return false;
  if (user.status && user.status !== "active") return false;
  return user.role === "admin" || user.role === "member";
}

function canUseBuiltInWorkLogCategoryPolicy(
  user: WorkLogPermissionUser | null | undefined,
  policy: WorkLogBuiltInCategoryPolicy,
) {
  if (policy.audience === "allWritableUsers") return canWriteWorkLog(user);
  return false;
}

export function canUseWorkLogCategories(user: WorkLogPermissionUser | null | undefined) {
  return user?.role === "admin";
}

export function listBuiltInWorkLogCategoryOptions(user: WorkLogPermissionUser | null | undefined): WorkLogCategoryOption[] {
  return workLogBuiltInCategoryPolicies
    .filter((policy) => canUseBuiltInWorkLogCategoryPolicy(user, policy))
    .map((policy) => ({
      id: policy.id,
      name: policy.name,
      source: "builtIn" as const,
    }));
}

export function findBuiltInWorkLogCategoryForInput(
  user: WorkLogPermissionUser | null | undefined,
  input: { categoryId?: string | null; categoryName?: string | null },
) {
  const categoryById = input.categoryId ? workLogBuiltInCategoriesById.get(input.categoryId) : undefined;
  const categoryByName = input.categoryId
    ? undefined
    : workLogBuiltInCategoryPolicies.find(
        (policy) => normalizedCategoryName(policy.name) === normalizedCategoryName(input.categoryName),
      );
  const category = categoryById ?? categoryByName ?? null;
  if (!category || !canUseBuiltInWorkLogCategoryPolicy(user, category)) return null;
  return category;
}

export function canUseWorkLogCategoryInput(
  user: WorkLogPermissionUser | null | undefined,
  input: { categoryId?: string | null; categoryName?: string | null },
) {
  if (!input.categoryId && !input.categoryName) return true;
  if (findBuiltInWorkLogCategoryForInput(user, input)) return true;
  return canUseWorkLogCategories(user);
}

export function canSaveUnscopedWorkLog(user: WorkLogPermissionUser | null | undefined) {
  return canWriteWorkLog(user);
}
