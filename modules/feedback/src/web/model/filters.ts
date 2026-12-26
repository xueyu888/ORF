import { issueQueryQualifiers } from "../../contracts/issueList";
import type { WorkbenchLocation, QueryChanges } from "./workbench";

export const filterNames = {
  stage: "阶段", priority: "优先级", assignee: "负责人", author: "创建人", project: "项目",
  label: "标签", due: "截止日期", resolution: "结论", impact: "历史影响", q: "搜索",
};
export type Dimension = keyof typeof filterNames;
type Qualifier = ReturnType<typeof issueQueryQualifiers>[number];

function dimension({ qualifier, value }: Qualifier) {
  if (qualifier === "owner" || (qualifier === "is" && value.toLowerCase() === "unassigned")) return "assignee";
  return qualifier;
}

function without(query: string, exclude: (term: Qualifier) => boolean) {
  for (const term of issueQueryQualifiers(query).reverse()) {
    if (exclude(term)) query = query.slice(0, term.start) + " " + query.slice(term.end);
  }
  return query.trim();
}

function isFilter(term: Qualifier, state: WorkbenchLocation) {
  const key = dimension(term);
  return Object.hasOwn(filterNames, key) && !(state.projectId && key === "project");
}

// Keep quoted terms, multiple terms of the same kind and free text intact when editing another dimension.
export function activeFilters(state: WorkbenchLocation) {
  const params = new URLSearchParams(state.query);
  const text = state.filters.query;
  const terms = issueQueryQualifiers(text);
  const chips: { key: Dimension; values: string[] }[] = [];
  for (const key of Object.keys(filterNames) as Dimension[]) {
    if (key === "q" || (key === "project" && state.projectId)) continue;
    const values = params.getAll(key);
    for (const term of terms) {
      if (dimension(term) !== key) continue;
      values.push(key === "assignee" && term.qualifier === "is" ? "is:unassigned" :
        key === "assignee" && term.value.toLowerCase() === "me" ? "assignee:me" : term.value);
    }
    if (values.length) chips.push({ key, values });
  }
  const rest = without(text, term => term.qualifier === "sort" || isFilter(term, state));
  if (rest) chips.push({ key: "q", values: [rest] });
  return chips;
}

export function changeFilter(state: WorkbenchLocation, key: Dimension | "sort", value: string | null): QueryChanges {
  const query = state.filters.query;
  if (key === "q") {
    if (value === null) return { q: issueQueryQualifiers(query).filter((term) =>
      term.qualifier === "sort" || isFilter(term, state)
    ).map((term) => term.raw).join(" ") };
    const changes: QueryChanges = { q: value.trim() };
    for (const term of issueQueryQualifiers(value)) {
      if (isFilter(term, state)) changes[dimension(term)] = null;
    }
    return changes;
  }
  const rest = without(query, term => dimension(term) === key);
  if (key === "due") return { q: value ? (rest + " due:" + value).trim() : rest };
  if (key === "assignee" && (value === "is:unassigned" || value === "assignee:me")) {
    return { assignee: null, q: (rest + " " + value).trim() };
  }
  return { [key]: value, q: rest };
}

export function clearFilters(state: WorkbenchLocation): QueryChanges {
  const changes: QueryChanges = {};
  for (const { key } of activeFilters(state)) if (key !== "due") changes[key] = null;
  changes.q = issueQueryQualifiers(state.filters.query).filter((term) => term.qualifier === "sort").map((term) => term.raw).join(" ");
  return changes;
}
