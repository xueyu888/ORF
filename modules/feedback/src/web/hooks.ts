import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";
import { feedbackAssigneeOptionsFromUsers } from "../contracts/membership";
import {
  FeedbackWebApiError,
  getFeedbackAssignees,
  getFeedbackIssueDetailReadModel,
  getFeedbackIssueReadModel,
} from "./api";
import { mergeFeedbackAssigneeOptions, type FeedbackAssigneeOption } from "./model/assigneeOptions";
import {
  getCachedIssueDetail,
  invalidateCachedIssue,
  setCachedIssueDetail,
} from "./model/issueDetailCache";
import {
  feedbackIssueListPageQuery,
  mergeFeedbackIssueListReadModelPages,
} from "./model/issueListPagination";
import {
  emptyFeedbackIssueReadModelData,
  type FeedbackIssueReadModelData,
  type FeedbackReferenceSummary,
  type FeedbackWebIssue,
  type FeedbackWebUser,
} from "../contracts";

const ASSIGNEE_CACHE_TTL_MS = 60_000;
const DETAIL_RELOAD_DEBOUNCE_MS = 150;

let assigneeCache: { userId: string; users: FeedbackAssigneeOption[]; fetchedAt: number } | null = null;
let assigneeInFlight: { userId: string; promise: Promise<FeedbackAssigneeOption[]> } | null = null;

function readCachedAssignees(userId: string | null): FeedbackAssigneeOption[] | null {
  if (!userId) {
    assigneeCache = null;
    assigneeInFlight = null;
    return null;
  }
  if (assigneeCache && assigneeCache.userId !== userId) {
    assigneeCache = null;
    assigneeInFlight = null;
    return null;
  }
  if (!assigneeCache) return null;
  if (Date.now() - assigneeCache.fetchedAt >= ASSIGNEE_CACHE_TTL_MS) {
    assigneeCache = null;
    return null;
  }
  return assigneeCache.users;
}

function loadFeedbackAssignees(userId: string | null): Promise<FeedbackAssigneeOption[]> {
  const cached = readCachedAssignees(userId);
  if (cached) return Promise.resolve(cached);
  if (!userId) {
    return getFeedbackAssignees().then((response) => response.users);
  }
  if (assigneeInFlight && assigneeInFlight.userId === userId) {
    return assigneeInFlight.promise;
  }
  const promise = getFeedbackAssignees()
    .then((response) => {
      if (assigneeInFlight?.promise === promise) {
        assigneeCache = { userId, users: response.users, fetchedAt: Date.now() };
      }
      return response.users;
    })
    .finally(() => {
      if (assigneeInFlight?.promise === promise) {
        assigneeInFlight = null;
      }
    });
  assigneeInFlight = { userId, promise };
  return promise;
}

type FeedbackReadHookState<T> = {
  data: T;
  error: string | null;
  loading: boolean;
  reload: () => Promise<void>;
};

type FeedbackReadLoaderState<T> = FeedbackReadHookState<T> & {
  setData: Dispatch<SetStateAction<T>>;
  setError: Dispatch<SetStateAction<string | null>>;
};

type FeedbackIssueReadModelHookState = FeedbackReadHookState<FeedbackIssueReadModelData>;

const emptyReferences: FeedbackReferenceSummary[] = [];

export function useFeedbackIssueReadModel(enabled: boolean, reloadKey: string, query: string): FeedbackIssueReadModelHookState {
  const load = useCallback(() => getFeedbackIssueReadModel(query), [query]);
  return useFeedbackReadLoader(load, enabled, reloadKey, emptyFeedbackIssueReadModelData, "问题读取失败");
}

export function useFeedbackIssueListReadModel(query: string) {
  const firstPageQuery = useMemo(() => feedbackIssueListPageQuery(query), [query]);
  const load = useCallback(() => getFeedbackIssueReadModel(firstPageQuery), [firstPageQuery]);
  const { data, error, loading, setData, setError } = useFeedbackReadLoader(load, true, undefined, emptyFeedbackIssueReadModelData, "问题读取失败");
  const [loadingMore, setLoadingMore] = useState(false);
  const loadMoreRequestIdRef = useRef(0);
  const nextCursor = data.list?.pageInfo.nextCursor ?? null;
  const hasMore = Boolean(data.list?.pageInfo.hasMore && nextCursor);

  useEffect(() => {
    loadMoreRequestIdRef.current += 1;
    setLoadingMore(false);
  }, [firstPageQuery]);

  const loadMore = useCallback(async () => {
    if (!hasMore || !nextCursor || loadingMore || loading) return;

    loadMoreRequestIdRef.current += 1;
    const requestId = loadMoreRequestIdRef.current;
    setLoadingMore(true);
    try {
      const nextPage = await getFeedbackIssueReadModel(feedbackIssueListPageQuery(query, { cursor: nextCursor }));
      if (requestId !== loadMoreRequestIdRef.current) return;
      setData((current) => mergeFeedbackIssueListReadModelPages(current, nextPage));
    } catch {
      if (requestId === loadMoreRequestIdRef.current) {
        setError("问题列表加载更多失败");
      }
    } finally {
      if (requestId === loadMoreRequestIdRef.current) {
        setLoadingMore(false);
      }
    }
  }, [hasMore, loading, loadingMore, nextCursor, query, setData, setError]);

  return {
    data,
    error,
    hasMore,
    loading,
    loadingMore,
    loadMore,
  };
}

export function useFeedbackIssueDetailReadModel(
  feedbackId: string,
  userId: string | undefined,
  changes: FeedbackWebSession["feedbackDetailChanges"],
): FeedbackIssueReadModelHookState {
  const normalizedId = feedbackId.trim();
  const normalizedUserId = userId?.trim() || null;
  const active = Boolean(normalizedUserId && normalizedId);
  const scopeKey = active ? `${normalizedUserId ?? ""}\0${normalizedId}` : "";

  function initialState(): Omit<FeedbackIssueReadModelHookState, "reload"> & { scopeKey: string } {
    const cached = active && normalizedUserId ? getCachedIssueDetail(normalizedUserId, normalizedId) : undefined;
    return {
      scopeKey,
      data: cached ?? emptyFeedbackIssueReadModelData,
      error: null,
      loading: active && !cached,
    };
  }

  const [state, setState] = useState(initialState);
  if (state.scopeKey !== scopeKey) setState(initialState());

  const scopeKeyRef = useRef(scopeKey);
  const previousChanges = useRef(changes);
  const debounceTimerRef = useRef<number | undefined>(undefined);
  const abortControllerRef = useRef<AbortController | null>(null);
  scopeKeyRef.current = scopeKey;

  const reload = useCallback(async () => {
    if (!active || !normalizedUserId || scopeKeyRef.current !== scopeKey) return;
    window.clearTimeout(debounceTimerRef.current);
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setState((current) => {
      if (current.scopeKey !== scopeKey) return current;
      const hasData = current.data.feedback.length > 0;
      if (current.error === null && current.loading === !hasData) return current;
      return {
        ...current,
        error: null,
        loading: !hasData,
      };
    });

    try {
      const nextData = await getFeedbackIssueDetailReadModel(normalizedId, controller.signal);
      if (controller.signal.aborted || scopeKeyRef.current !== scopeKey) return;
      setCachedIssueDetail(normalizedUserId, normalizedId, nextData);
      setState({
        scopeKey,
        data: nextData,
        error: null,
        loading: false,
      });
    } catch (loadError) {
      if (controller.signal.aborted || scopeKeyRef.current !== scopeKey) return;
      const message = loadError instanceof Error ? loadError.message : "问题读取失败";
      const revoked = loadError instanceof FeedbackWebApiError && (loadError.status === 403 || loadError.status === 404);
      if (revoked) {
        invalidateCachedIssue(normalizedUserId, normalizedId);
      }
      setState((current) => {
        if (current.scopeKey !== scopeKey) return current;
        return {
          ...current,
          data: revoked || current.data.feedback.length === 0 ? emptyFeedbackIssueReadModelData : current.data,
          error: message,
          loading: false,
        };
      });
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
      }
    }
  }, [active, normalizedId, normalizedUserId, scopeKey]);

  useEffect(() => {
    void reload();
    return () => {
      window.clearTimeout(debounceTimerRef.current);
      abortControllerRef.current?.abort();
    };
  }, [reload]);

  const issue = state.data.feedback[0];
  useEffect(() => {
    // 同类事件会互相替换。只处理新到达的事件，旧事件被挤出时不取消已排队的刷新。
    const previous = previousChanges.current;
    previousChanges.current = changes;
    if (!active || previous === changes || !changes.some(({ id, targetId }) =>
      !previous.some((event) => event.id === id) && (
        !issue || !targetId || targetId === issue.id || targetId === issue.parentId ||
        issue.subIssues?.some((child) => child.id === targetId) ||
        issue.relations.some((link) => link.sourceFeedbackId === targetId || link.targetFeedbackId === targetId)
      )
    )) return;
    window.clearTimeout(debounceTimerRef.current);
    debounceTimerRef.current = window.setTimeout(() => void reload(), DETAIL_RELOAD_DEBOUNCE_MS);
  }, [active, changes, issue, reload]);

  return {
    data: state.data,
    error: state.error,
    loading: state.loading,
    reload,
  };
}

export function useFeedbackAssigneeOptions(users: readonly FeedbackWebUser[], currentUser: FeedbackWebUser | null): FeedbackAssigneeOption[] {
  const userId = currentUser?.id?.trim() || null;
  const [serverState, setServerState] = useState<{ userId: string | null; options: FeedbackAssigneeOption[] }>(() => ({
    userId,
    options: readCachedAssignees(userId) ?? [],
  }));

  if (serverState.userId !== userId) {
    setServerState({
      userId,
      options: readCachedAssignees(userId) ?? [],
    });
  }

  useEffect(() => {
    const cached = readCachedAssignees(userId);
    if (cached) {
      setServerState((current) =>
        current.userId === userId && current.options === cached ? current : { userId, options: cached },
      );
      return;
    }
    let cancelled = false;
    loadFeedbackAssignees(userId)
      .then((nextUsers) => {
        if (!cancelled) setServerState({ userId, options: nextUsers });
      })
      .catch(() => {
        if (!cancelled) setServerState({ userId, options: [] });
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);

  return useMemo(() => {
    const localOptions = feedbackAssigneeOptionsFromUsers(currentUser ? [...users, currentUser] : users);
    return mergeFeedbackAssigneeOptions(serverState.options, localOptions);
  }, [currentUser, serverState.options, users]);
}

export function useFeedbackReferenceOptions(
  referenceIds: readonly string[],
  limit: number,
  query: string,
  sourceIssue?: FeedbackWebIssue,
) {
  const { getFeedbackReferences } = useFeedbackWebHost();
  const enabled = limit > 0 || referenceIds.length > 0;
  const referenceIdKey = useMemo(() => Array.from(new Set(referenceIds.map((id) => id.trim()).filter(Boolean))).sort().join("\n"), [referenceIds]);
  const normalizedQuery = query.trim();
  const load = useCallback(async () => {
    const ids = referenceIdKey ? referenceIdKey.split("\n") : [];
    const [referenced, recent] = await Promise.all([
      ids.length > 0 ? getFeedbackReferences({ ids }) : Promise.resolve([]),
      limit > 0 ? getFeedbackReferences({ limit, query: normalizedQuery }) : Promise.resolve([]),
    ]);
    return mergeFeedbackReferences(referenced, recent);
  }, [getFeedbackReferences, limit, normalizedQuery, referenceIdKey]);

  const { data: references, loading, error } = useFeedbackReadLoader(
    load, enabled, sourceIssue, emptyReferences, "问题引用读取失败",
  );
  return { error, loading, references };
}

function useFeedbackReadLoader<T>(
  load: () => Promise<T>,
  enabled: boolean,
  reloadKey: string | FeedbackWebIssue | undefined,
  emptyData: T,
  errorMessage: string,
): FeedbackReadLoaderState<T> {
  const [data, setData] = useState<T>(emptyData);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const reload = useCallback(async () => {
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    if (!enabled) {
      setData(emptyData);
      setLoading(false);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const nextData = await load();
      if (requestId !== requestIdRef.current) return;
      setData(nextData);
    } catch (loadError) {
      if (requestId !== requestIdRef.current) return;
      setError(loadError instanceof Error ? loadError.message : errorMessage);
      setData(emptyData);
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [emptyData, enabled, errorMessage, load]);

  useEffect(() => {
    void reload();
  }, [reload, reloadKey]);

  return { data, error, loading, reload, setData, setError };
}

function mergeFeedbackReferences(...groups: readonly FeedbackReferenceSummary[][]) {
  const referencesById = new Map<string, FeedbackReferenceSummary>();
  for (const reference of groups.flat()) {
    if (!referencesById.has(reference.id)) {
      referencesById.set(reference.id, reference);
    }
  }
  return [...referencesById.values()];
}
