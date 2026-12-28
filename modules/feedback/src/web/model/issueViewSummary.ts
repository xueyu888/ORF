import {
  feedbackIssueListFiltersFromInput, parseFeedbackIssueListQuery, resolveIssueTerms,
} from "../../contracts/issueList";
import type { IssueViewInput } from "../../contracts/issueViews";
import {
  feedbackImpactLabel, feedbackPriorityLabel, feedbackResolutionLabel, feedbackStageLabel,
} from "../../contracts/labels";
import { feedbackIssueKey } from "../../contracts/links";
import type { FeedbackWebProject } from "../../contracts";
import { filterNames, filterOptions, sortOptions } from "./filters";
import { viewNames } from "./workbench";

type SummaryInput = Pick<IssueViewInput, "filtersJson" | "queryText" | "sortKey">;
type Term = ReturnType<typeof resolveIssueTerms>["terms"][number];

function describeTerm(term: Term, projects: readonly FeedbackWebProject[], labels: readonly string[]) {
  const { field, negated, matches, value } = term;
  const describe = (name: string, text: string) => name + (negated ? "不是" : "为") + text;
  function enumName(names: Record<string, string>, empty: string) {
    return matches.map(key => key === null ? empty : names[key]).join("或") || "未知选项";
  }
  switch (field) {
    case "itemKind": return describe(filterNames.kind, enumName(filterOptions.kind, ""));
    case "startDate":
    case "closedAt":
    case "dueDate": {
      const options = field === "startDate" ? filterOptions.start : field === "closedAt" ? filterOptions.completed : filterOptions.due;
      return (negated ? "排除" : "") + enumName(options, "");
    }
    case "stage": return describe(filterNames.stage, enumName(feedbackStageLabel, ""));
    case "priority": return describe(filterNames.priority, enumName(feedbackPriorityLabel, "无优先级"));
    case "impact": return describe(filterNames.impact, enumName(feedbackImpactLabel, ""));
    case "resolution": return describe(filterNames.resolution, enumName(feedbackResolutionLabel, "无结论"));
    case "causeCategories": {
      const label = labels.find(text => text.trim().replace(/\s+/g, " ").toLocaleLowerCase() === value);
      return (negated ? "不含标签" : "含标签") + (label ?? value);
    }
    case "assigneeUserId":
    case "createdBy":
      if (matches.includes(null)) return negated ? "已指派" : "未指派";
      return describe(field === "createdBy" ? filterNames.author : filterNames.assignee, value === "me" ? "我" : "指定成员");
    case "projectId":
    case "milestoneId": {
      const project = field === "projectId";
      const name = project ? filterNames.project : filterNames.milestone;
      if (matches.includes(null)) return (negated ? "有" : "无") + name;
      const options = project ? projects : projects.flatMap(item => item.milestones ?? []);
      const target = options.find(option => option.id === matches[0]);
      return describe(name, target?.name ?? "未知" + name);
    }
  }
}

export function issueViewSummary(view: SummaryInput, projects: readonly FeedbackWebProject[] = []): string {
  const filters = feedbackIssueListFiltersFromInput({
    ...(view.filtersJson?.view || view.filtersJson?.state ? {} : { view: "all" }),
    ...view.filtersJson,
    q: view.queryText,
    sort: view.sortKey,
  });
  const parsed = parseFeedbackIssueListQuery(filters.query);
  const { terms } = resolveIssueTerms(filters, parsed, { projects, users: [] });
  const parts = new Set([viewNames[filters.listState]]);
  if (!parsed.stateTerms.includes("all") && parsed.stateTerms.length) parts.add(parsed.stateTerms.map(state => viewNames[state]).join("或"));
  const labels = parsed.terms.filter(term => term.key === "label").map(term => term.value);
  labels.push(filters.cause);
  for (const term of terms) parts.add(describeTerm(term, projects, labels));
  for (const number of parsed.issueNumbers) parts.add(feedbackIssueKey(number));
  if (parsed.text) parts.add("搜索「" + parsed.text + "」");
  const sort = parsed.sort ?? filters.sort;
  if (sort === "manual") parts.add("手动排序");
  else if (sort !== "priority") parts.add(sortOptions[sort]);
  return [...parts].join(" · ");
}
