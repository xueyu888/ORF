import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReadModelLoadOptions } from "./readModelCache";
import type { ReadModelQuery } from "./readModelQueries";

export type UseReadModelQueryOptions = {
  enabled?: boolean;
  failureMessage?: string;
  invalidationKey?: string;
};

export type UseReadModelQueryResult<T> = {
  data: T | undefined;
  loading: boolean;
  refreshing: boolean;
  error: string;
  reload: (options?: ReadModelLoadOptions) => Promise<T | undefined>;
  refresh: () => Promise<T | undefined>;
};

type QueryStatus = {
  pending: boolean;
  queryKey: string;
  settled: boolean;
};

function formatReadModelError(error: unknown, fallbackMessage: string): string {
  if (error === undefined || error === null) return "";
  if (error instanceof Error) {
    return error.message || fallbackMessage;
  }
  return fallbackMessage;
}

export function useReadModelQuery<T>(
  query: ReadModelQuery<T>,
  options: UseReadModelQueryOptions = {},
): UseReadModelQueryResult<T> {
  const {
    enabled = true,
    failureMessage = "数据加载失败",
    invalidationKey = "",
  } = options;

  const subscribe = useCallback((listener: () => void) => query.subscribe(listener), [query]);
  const getSnapshot = useCallback(() => query.snapshot(), [query]);
  const getErrorSnapshot = useCallback(() => query.error(), [query]);
  const data = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const cacheError = useSyncExternalStore(subscribe, getErrorSnapshot, getErrorSnapshot);

  const [status, setStatus] = useState<QueryStatus>(() => ({
    pending: enabled && query.snapshot() === undefined,
    queryKey: query.key,
    settled: false,
  }));

  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);
  const initializedQueryKeyRef = useRef<string | null>(null);
  const lastInvalidationKeyRef = useRef<string>("");

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const runLoad = useCallback(
    async (loadOptions?: ReadModelLoadOptions): Promise<T | undefined> => {
      const requestId = ++requestIdRef.current;
      const targetKey = query.key;
      setStatus((current) => ({
        pending: true,
        queryKey: targetKey,
        settled: current.queryKey === targetKey ? current.settled : false,
      }));

      try {
        const value = await query.load(loadOptions);
        if (mountedRef.current && requestIdRef.current === requestId) {
          setStatus({
            pending: false,
            queryKey: targetKey,
            settled: true,
          });
        }
        return value;
      } catch {
        if (mountedRef.current && requestIdRef.current === requestId) {
          setStatus({
            pending: false,
            queryKey: targetKey,
            settled: true,
          });
        }
        return undefined;
      }
    },
    [query],
  );

  useEffect(() => {
    if (!enabled) {
      initializedQueryKeyRef.current = null;
      lastInvalidationKeyRef.current = invalidationKey;
      setStatus({
        pending: false,
        queryKey: query.key,
        settled: false,
      });
      return;
    }

    const isNewQuery = initializedQueryKeyRef.current !== query.key;
    const hasNewInvalidation = Boolean(invalidationKey) && invalidationKey !== lastInvalidationKeyRef.current;

    if (isNewQuery) {
      initializedQueryKeyRef.current = query.key;
      lastInvalidationKeyRef.current = invalidationKey;
      if (invalidationKey) {
        query.invalidate();
        void runLoad({ force: true });
      } else {
        void runLoad();
      }
      return;
    }

    if (hasNewInvalidation) {
      lastInvalidationKeyRef.current = invalidationKey;
      query.invalidate();
      void runLoad({ force: true });
    }
  }, [enabled, invalidationKey, query, runLoad]);

  const reload = useCallback(
    (loadOptions?: ReadModelLoadOptions) => runLoad(loadOptions),
    [runLoad],
  );

  const refresh = useCallback(() => {
    query.invalidate();
    return runLoad({ force: true });
  }, [query, runLoad]);

  const isCurrentQuery = status.queryKey === query.key;
  const pending = enabled && (isCurrentQuery ? status.pending : data === undefined);
  const settled = isCurrentQuery && status.settled;

  return {
    data,
    loading: enabled && data === undefined && (!settled || pending),
    refreshing: enabled && data !== undefined && pending,
    error: enabled ? formatReadModelError(cacheError, failureMessage) : "",
    reload,
    refresh,
  };
}
