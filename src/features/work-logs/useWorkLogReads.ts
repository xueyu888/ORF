import { useEffect, useMemo, useReducer, useState, useSyncExternalStore } from "react";
import {
  invalidateWorkLogSummaries,
  workLogActivity,
  workLogDay,
  workLogOptions,
  workLogReport,
  type ReadModelQuery,
} from "../../state/readModelQueries";
import { getWorkLogComments } from "../../state/api/workLogApi";
import { useRealtimeInvalidations } from "../../state/OrfProvider";
import type { CommentThread, WorkLogEntry, WorkLogReportScope } from "../../types/orf";
import { readModelInvalidationKey } from "../realtime/readModelInvalidations";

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
}) {
  const { userId, date, activityLimit, from, to, scope } = input;
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const invalidationKey = readModelInvalidationKey(readModelInvalidations, "workLogs", { excludeReasons: ["comment.changed"] });
  const day = useQuery(
    useMemo(() => workLogDay(date, userId), [date, userId]),
    "工作日志加载失败",
    { enabled: Boolean(userId) },
  );
  const options = useQuery(workLogOptions, "日志分类加载失败");
  const activity = useQuery(useMemo(() => workLogActivity(activityLimit), [activityLimit]), "团队动态加载失败");
  const report = useQuery(useMemo(() => workLogReport(from, to, scope), [from, to, scope]), "工作日志报表加载失败");

  function refreshSummaries() {
    invalidateWorkLogSummaries();
    activity.reload();
    report.reload();
  }

  useEffect(() => {
    if (!invalidationKey && realtimeConnectionEpoch < 2) return;
    options.refresh();
    day.refresh();
    refreshSummaries();
  }, [invalidationKey, realtimeConnectionEpoch]);

  return { day, options, activity, report, refreshSummaries };
}

export function useWorkLogComments(
  day: readonly WorkLogEntry[],
  activity: readonly WorkLogEntry[],
  openEntryId?: string,
) {
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const invalidationKey = readModelInvalidationKey(readModelInvalidations, "workLogs", { includeReasons: ["comment.changed"] });
  const [revision, refresh] = useReducer((version: number) => version + 1, 0);
  const [threads, setThreads] = useState<CommentThread[]>([]);
  const [error, setError] = useState("");

  useEffect(() => {
    const ids = new Set([...day, ...activity].map(({ id }) => id));
    if (openEntryId) ids.add(openEntryId);
    const controller = new AbortController();
    void getWorkLogComments([...ids], controller.signal).then(
      (comments) => {
        if (controller.signal.aborted) return;
        setThreads(comments);
        setError("");
      },
      (failure) => {
        if (controller.signal.aborted) return;
        setError(failure instanceof Error ? failure.message : "日志评论加载失败");
      },
    );
    return () => controller.abort();
  }, [day, activity, openEntryId, invalidationKey, realtimeConnectionEpoch, revision]);

  return { threads, error, refresh };
}
