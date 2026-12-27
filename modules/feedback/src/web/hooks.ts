import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { feedbackAssigneeOptionsFromUsers } from "../contracts/membership";
import {
  FeedbackWebApiError,
  getFeedbackAssignees,
  getFeedbackIssueDetailReadModel,
  getFeedbackIssueReadModel,
  getFeedbackReferences,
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
  type FeedbackWebUser,
} from "./types";

const ASSIGNEE_CACHE_TTL_MS = 60_000;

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
type FeedbackIssueReadModelLoaderState = FeedbackReadLoaderState<FeedbackIssueReadModelData>;

type FeedbackIssueListReadModelHookState = FeedbackIssueReadModelHookState & {
  hasMore: boolean;
  loadMore: () => Promise<void>;
  loadingMore: boolean;
};

type FeedbackReferenceOptionsHookState = {
  error: string | null;
  loading: boolean;
  references: FeedbackReferenceSummary[];
  reload: () => Promise<void>;
};

export function useFeedbackIssueReadModel(enabled = true, reloadKey = "", query = ""): FeedbackIssueReadModelHookState {
  const load = useCallback(() => getFeedbackIssueReadModel(query), [query]);
  return useFeedbackReadLoader(load, enabled, reloadKey, emptyFeedbackIssueReadModelData, "反馈读取失败");
}

export function useFeedbackIssueListReadModel(enabled = true, reloadKey = "", query = ""): FeedbackIssueListReadModelHookState {
  const firstPageQuery = useMemo(() => feedbackIssueListPageQuery(query), [query]);
  const load = useCallback(() => getFeedbackIssueReadModel(firstPageQuery), [firstPageQuery]);
  const { data, error, loading, reload, setData, setError } = useFeedbackReadLoader(load, enabled, reloadKey, emptyFeedbackIssueReadModelData, "反馈读取失败");
  const [loadingMore, setLoadingMore] = useState(false);
  const loadMoreRequestIdRef = useRef(0);
  const activePageQueryRef = useRef(firstPageQuery);
  const nextCursor = data.list?.pageInfo.nextCursor ?? null;
  const hasMore = Boolean(data.list?.pageInfo.hasMore && nextCursor);

  useEffect(() => {
    activePageQueryRef.current = firstPageQuery;
    loadMoreRequestIdRef.current += 1;
    setLoadingMore(false);
  }, [enabled, firstPageQuery]);

  const loadMore = useCallback(async () => {
    if (!enabled || !hasMore || !nextCursor || loadingMore || loading) return;

    loadMoreRequestIdRef.current += 1;
    const requestId = loadMoreRequestIdRef.current;
    const requestPageQuery = firstPageQuery;
    setLoadingMore(true);
    try {
      const nextPage = await getFeedbackIssueReadModel(feedbackIssueListPageQuery(query, { cursor: nextCursor }));
      if (requestId !== loadMoreRequestIdRef.current || requestPageQuery !== activePageQueryRef.current) return;
      setData((current) => mergeFeedbackIssueListReadModelPages(current, nextPage));
    } catch {
      if (requestId === loadMoreRequestIdRef.current) {
        setError("反馈列表加载更多失败");
      }
    } finally {
      if (requestId === loadMoreRequestIdRef.current) {
        setLoadingMore(false);
      }
    }
  }, [enabled, firstPageQuery, hasMore, loading, loadingMore, nextCursor, query, setData, setError]);

  return {
    data,
    error,
    hasMore,
    loading,
    loadingMore,
    loadMore,
    reload,
  };
}

export function useFeedbackIssueDetailReadModel(
  feedbackId: string,
  enabled = true,
  reloadKey = "",
  userId?: string | null,
): FeedbackIssueReadModelHookState {
  const normalizedId = feedbackId.trim();
  const normalizedUserId = userId?.trim() || null;
  const active = enabled && Boolean(normalizedId);
  const scopeKey = active ? `${normalizedUserId ?? ""}\0${normalizedId}` : "";

  const [state, setState] = useState<{
    scopeKey: string;
    data: FeedbackIssueReadModelData;
    error: string | null;
    loading: boolean;
  }>(() => {
    const cached = active && normalizedUserId
      ? getCachedIssueDetail(normalizedUserId, normalizedId)
      : undefined;
    return {
      scopeKey,
      data: cached ?? emptyFeedbackIssueReadModelData,
      error: null,
      loading: active && !cached,
    };
  });

  if (state.scopeKey !== scopeKey) {
    const cached = active && normalizedUserId
      ? getCachedIssueDetail(normalizedUserId, normalizedId)
      : undefined;
    setState({
      scopeKey,
      data: cached ?? emptyFeedbackIssueReadModelData,
      error: null,
      loading: active && !cached,
    });
  }

  const requestIdRef = useRef(0);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  const reload = useCallback(async () => {
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    const requestScopeKey = scopeKey;
    if (!active) {
      setState({
        scopeKey: "",
        data: emptyFeedbackIssueReadModelData,
        error: null,
        loading: false,
      });
      return;
    }

    setState((current) => {
      if (current.scopeKey !== requestScopeKey) return current;
      const hasData = current.data.feedback.length > 0;
      if (current.error === null && current.loading === !hasData) return current;
      return {
        ...current,
        error: null,
        loading: !hasData,
      };
    });

    try {
      const nextData = await getFeedbackIssueDetailReadModel(normalizedId);
      if (requestId !== requestIdRef.current || scopeKeyRef.current !== requestScopeKey) return;
      if (normalizedUserId) {
        setCachedIssueDetail(normalizedUserId, normalizedId, nextData);
      }
      setState({
        scopeKey: requestScopeKey,
        data: nextData,
        error: null,
        loading: false,
      });
    } catch (loadError) {
      if (requestId !== requestIdRef.current || scopeKeyRef.current !== requestScopeKey) return;
      const message = loadError instanceof Error ? loadError.message : "反馈读取失败";
      const revoked = loadError instanceof FeedbackWebApiError && (loadError.status === 403 || loadError.status === 404);
      if (revoked && normalizedUserId) {
        invalidateCachedIssue(normalizedUserId, normalizedId);
      }
      setState((current) => {
        if (current.scopeKey !== requestScopeKey) return current;
        return {
          ...current,
          data: revoked || current.data.feedback.length === 0 ? emptyFeedbackIssueReadModelData : current.data,
          error: message,
          loading: false,
        };
      });
    }
  }, [active, normalizedId, normalizedUserId, scopeKey]);

  useEffect(() => {
    void reload();
    return () => {
      requestIdRef.current += 1;
    };
  }, [reload, reloadKey]);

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
  enabled = true,
  reloadKey = "",
  referenceIds: readonly string[] = [],
  limit = 80,
  query = "",
): FeedbackReferenceOptionsHookState {
  const referenceIdKey = useMemo(() => Array.from(new Set(referenceIds.map((id) => id.trim()).filter(Boolean))).sort().join("\n"), [referenceIds]);
  const normalizedQuery = query.trim();
  const load = useCallback(async () => {
    const ids = referenceIdKey ? referenceIdKey.split("\n") : [];
    const [referenced, recent] = await Promise.all([
      ids.length > 0 ? getFeedbackReferences({ ids }) : Promise.resolve([]),
      getFeedbackReferences({ limit, query: normalizedQuery }),
    ]);
    return mergeFeedbackReferences(referenced, recent);
  }, [limit, normalizedQuery, referenceIdKey]);

  const [references, setReferences] = useState<FeedbackReferenceSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestIdRef = useRef(0);

  const reload = useCallback(async () => {
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    if (!enabled) {
      setReferences([]);
      setLoading(false);
      setError(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const nextReferences = await load();
      if (requestId !== requestIdRef.current) return;
      setReferences(nextReferences);
    } catch (loadError) {
      if (requestId !== requestIdRef.current) return;
      setError(loadError instanceof Error ? loadError.message : "反馈引用读取失败");
      setReferences([]);
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [enabled, load]);

  useEffect(() => {
    void reload();
  }, [reload, reloadKey]);

  return { error, loading, references, reload };
}

function useFeedbackReadLoader<T>(
  load: () => Promise<T>,
  enabled: boolean,
  reloadKey: string,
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
