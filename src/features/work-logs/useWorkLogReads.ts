import { useEffect, useMemo, useReducer, useState, useSyncExternalStore } from "react";
import {
  invalidateWorkLogSummaries,
  workLogActivity,
  workLogDay,
  workLogObjectives,
  workLogReport,
  type ReadModelQuery,
} from "../../state/readModelQueries";
import type { WorkLogReportScope } from "../../types/orf";

function useQuery<T>(
  query: ReadModelQuery<T>,
  failureMessage: string,
  options: { enabled?: boolean } = {},
) {
  const { enabled = true } = options;
  const [revision, reload] = useReducer((value: number) => value + 1, 0);
  const [settled, setSettled] = useState<{ query: ReadModelQuery<T>; revision: number; error: string }>();

  useEffect(() => {
    if (!enabled) return undefined;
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
  }, [enabled, query, revision, failureMessage]);

  // The cache owns the data. Only the outcome of the selected view belongs to React.
  const data = useSyncExternalStore(query.subscribe, query.snapshot, query.snapshot);
  const current = settled?.query === query && settled.revision === revision;
  return {
    data: enabled ? data : undefined,
    loading: enabled && !current && data === undefined,
    error: enabled && current ? settled.error : "",
    reload,
    refresh() {
      if (!enabled) return;
      query.invalidate();
      reload();
    },
  };
}

export function useWorkLogReads(input: {
  userId: string | null;
  date: string;
  activityLimit: number;
  from: string;
  to: string;
  scope: WorkLogReportScope;
  invalidationKey: string;
}) {
  const { userId, date, activityLimit, from, to, scope, invalidationKey } = input;
  const day = useQuery(
    useMemo(() => workLogDay(date, userId), [date, userId]),
    "工作日志加载失败",
    { enabled: Boolean(userId) },
  );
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
