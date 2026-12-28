import { issueQueryQualifiers, type FeedbackIssueSortKey } from "../../contracts/issueList";
import { dateFieldNames, issueKindLabels } from "./issue";
import type { WorkbenchLocation, QueryChanges } from "./workbench";

export const sortOptions: Record<FeedbackIssueSortKey, string> = {
  manual: "手动", priority: "优先级", "updated-desc": "最近更新", "created-desc": "最近创建",
  "start-asc": "开始时间先后", "due-asc": "预期时间先后",
};

export const filterOptions = {
  kind: issueKindLabels,
  start: { set: "已设开始时间", none: "未设开始时间" },
  due: { set: "已设预期时间", soon: "7 天内到期", overdue: "已逾期", none: "未设预期时间" },
  completed: { set: "已完成（有完成时间）", none: "未完成（完成时间为空）" },
};

export const filterNames = {
  kind: "类型",
  stage: "阶段", priority: "优先级", assignee: "负责人", author: "创建人", project: "项目", milestone: "里程碑",
  label: "标签", start: dateFieldNames.startDate, due: dateFieldNames.dueDate, completed: dateFieldNames.closedAt, resolution: "结论", impact: "历史影响", q: "搜索",
};
export type Dimension = keyof typeof filterNames;
export type FilterChip = { id: string; key: Dimension; value: string; negated: boolean };
type Qualifier = ReturnType<typeof issueQueryQualifiers>[number];

export function isDateFilter(key: Dimension) {
  return key === "start" || key === "due" || key === "completed";
}

function chip(key: Dimension, value: string, negated = false): FilterChip {
  return { id: JSON.stringify([key, negated, value]), key, value, negated };
}

function termChip(term: Qualifier) {
  if (term.qualifier === "is" && term.value.toLowerCase() === "unassigned") return chip("assignee", "none");
  const key = term.qualifier === "owner" ? "assignee" : term.qualifier;
  if (!Object.hasOwn(filterNames, key)) return null;
  return chip(key as Dimension, term.value, term.negated);
}

function without(query: string, exclude: (term: Qualifier) => boolean) {
  for (const term of issueQueryQualifiers(query).reverse()) {
    if (exclude(term)) query = query.slice(0, term.start) + " " + query.slice(term.end);
  }
  return query.trim();
}

export function freeQuery(query: string) {
  return without(query, () => true);
}

export function activeFilters(state: WorkbenchLocation) {
  const params = new URLSearchParams(state.query);
  const text = state.filters.query;
  const terms = issueQueryQualifiers(text).map(termChip);
  const chips = new Map<string, FilterChip>();
  for (const key of Object.keys(filterNames) as Dimension[]) {
    if (key === "q") continue;
    if (!state.projectId || (key !== "project" && key !== "kind")) {
      for (const value of params.getAll(key)) {
        const item = chip(key, value);
        chips.set(item.id, item);
      }
    }
    for (const item of terms) if (item?.key === key) chips.set(item.id, item);
  }
  for (const term of issueQueryQualifiers(text)) {
    if (!termChip(term) && term.qualifier !== "sort") {
      const item = chip("q", term.raw);
      chips.set(item.id, item);
    }
  }
  const rest = freeQuery(text);
  if (rest) {
    const item = chip("q", rest);
    chips.set(item.id, item);
  }
  return [...chips.values()];
}

function qualifierText(key: Dimension, value: string, negated: boolean) {
  if (key === "assignee" && !negated && value === "none") return "is:unassigned";
  const encoded = /[\s"\\]/.test(value) ? '"' + value.replace(/["\\]/g, '\\$&') + '"' : value;
  return (negated ? "-" : "") + key + ":" + encoded;
}

// A chip may originate in a legacy URL field or in q. Edit exactly its identity
// and keep all other terms, including the opposite operator, intact.
export function editFilter(
  state: WorkbenchLocation, key: Dimension, value: string | null, negated: boolean, original?: FilterChip,
): QueryChanges {
  if (key === "q") {
    if (original && value === null && original.value !== freeQuery(state.filters.query)) {
      return { q: without(state.filters.query, term => term.raw === original.value) };
    }
    return changeFilter(state, key, value);
  }
  const changes: QueryChanges = {};
  const structured = key !== "project" || !state.projectId ? new URLSearchParams(state.query).get(key) : null;
  let rest = state.filters.query;
  if (original) {
    if (!original.negated && structured === original.value) changes[key] = null;
    rest = without(rest, term => termChip(term)?.id === original.id);
  }
  if (value && !negated && key === "kind") {
    return { kind: value, q: without(rest, term => term.qualifier === "kind" && !term.negated) };
  }
  if (value && !negated && isDateFilter(key)) {
    // Keep a single choice in the URL field. Additional choices share the query's OR semantics.
    if (!structured && !issueQueryQualifiers(rest).some(term => term.qualifier === key && !term.negated)) {
      return { [key]: value, q: rest };
    }
  }
  if (value) {
    const duplicate = activeFilters(state).some(item => item.id !== original?.id && item.id === chip(key, value, negated).id);
    if (!duplicate) rest = (rest + " " + qualifierText(key, value, negated)).trim();
  }
  return { ...changes, q: rest };
}

export function changeFilter(state: WorkbenchLocation, key: Dimension | "sort", value: string | null): QueryChanges {
  const query = state.filters.query;
  if (key === "q") {
    const terms = issueQueryQualifiers(query).map(term => term.raw);
    const text = [...terms, value?.trim()].filter(Boolean).join(" ");
    // A typed kind replaces the toolbar choice, including the implicit project default.
    const kinds = new Set<string>();
    const rest = without(text, term => {
      const kind = term.value.toLowerCase();
      if (term.qualifier !== "kind" || term.negated || !Object.hasOwn(issueKindLabels, kind)) return false;
      kinds.add(kind);
      return true;
    });
    if (!kinds.size) return { q: text };
    return { q: rest, kind: kinds.size === 1 ? [...kinds][0] : state.projectId ? "all" : null };
  }
  const rest = without(query, term => key === "sort" ? term.qualifier === "sort" : termChip(term)?.key === key && (key === "kind" || !term.negated));
  if (key === "milestone") return { q: value ? (rest + " " + qualifierText(key, value, false)).trim() : rest };
  return { [key]: value, q: rest };
}

export function clearFilters(state: WorkbenchLocation): QueryChanges {
  const changes: QueryChanges = {};
  for (const { key } of activeFilters(state)) if (!(key === "project" && state.projectId)) changes[key] = null;
  changes.q = issueQueryQualifiers(state.filters.query).filter(term => term.qualifier === "sort").map(term => term.raw).join(" ");
  return changes;
}
