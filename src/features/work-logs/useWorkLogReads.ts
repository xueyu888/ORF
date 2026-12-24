import { useEffect, useMemo, useReducer, useState } from "react";
import {
  invalidateWorkLogSummaries,
  workLogActivity,
  workLogDay,
  workLogObjectives,
  workLogReport,
} from "../../state/readModelQueries";
import type { WorkLogReportScope } from "../../types/orf";

type Query<T> = {
  snapshot: () => T | undefined;
  load: () => Promise<T>;
  invalidate: () => void;
};

function useQuery<T>(query: Query<T>, failureMessage: string) {
  const [revision, reload] = useReducer((value: number) => value + 1, 0);
  const [settled, setSettled] = useState<{ query: Query<T>; revision: number; error: string }>();

  useEffect(() => {
    let active = true;
    query.load().then(
      () => {
        if (active) setSettled({ query, revision, error: "" });
      },
      (error) => {
        if (active) setSettled({ query, revision, error: error instanceof Error ? error.message : failureMessage });
      },
    );
    return () => { active = false; };
  }, [query, revision, failureMessage]);

  // The cache owns the data. Only the outcome of the selected view belongs to React.
  const data = query.snapshot();
  const current = settled?.query === query && settled.revision === revision;
  return {
    data,
    loading: !current && data === undefined,
    error: current ? settled.error : "",
    reload,
    refresh() {
      query.invalidate();
      reload();
    },
  };
}

export function useWorkLogReads(input: {
  date: string;
  activityLimit: number;
  from: string;
  to: string;
  scope: WorkLogReportScope;
  invalidationKey: string;
}) {
  const { date, activityLimit, from, to, scope, invalidationKey } = input;
  const day = useQuery(useMemo(() => workLogDay(date), [date]), "工作日志加载失败");
  const objectives = useQuery(workLogObjectives, "日志分类加载失败");
  const activity = useQuery(useMemo(() => workLogActivity(activityLimit), [activityLimit]), "团队动态加载失败");
  const report = useQuery(useMemo(() => workLogReport(from, to, scope), [from, to, scope]), "工作日志报表加载失败");

  function refreshSummaries() {
    invalidateWorkLogSummaries();
    activity.reload();
    report.reload();
  }

  useEffect(() => {
    if (!invalidationKey) return;
    objectives.refresh();
    day.refresh();
    refreshSummaries();
  }, [invalidationKey]);

  return { day, objectives, activity, report, refreshSummaries };
}
