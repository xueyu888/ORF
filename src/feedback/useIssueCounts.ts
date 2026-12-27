import { useEffect, useRef, useState } from "react";
import type { FeedbackInboxCounts, FeedbackIssueSidebarCounts } from "@orf/feedback-module/contracts";
import { useRealtimeInvalidations } from "../state/contexts";
import { apiJson } from "../state/api/httpClient";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";

const emptyCounts = { inbox: 0, triage: 0, verification: 0 };
const REFRESH_DEBOUNCE_MS = 150;

export function useIssueCounts(userId: string | null) {
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const connection = useRef(realtimeConnectionEpoch);
  const loadedUserId = useRef<string | null>(null);
  const revision = readModelInvalidationKey(readModelInvalidations, "feedback");
  const [counts, setCounts] = useState({ userId, ...emptyCounts });
  useEffect(() => {
    if (!userId) {
      loadedUserId.current = null;
      return;
    }
    const isInitialForUser = loadedUserId.current !== userId;
    loadedUserId.current = userId;

    const lifecycleController = new AbortController();
    const { signal: lifecycleSignal } = lifecycleController;
    let requestController: AbortController | null = null;
    let generation = 0;
    let wakeTimer: number | undefined;
    let debounceTimer: number | undefined;
    const invalidate = () => window.dispatchEvent(new Event("orf:issues-changed"));

    function executeRefresh() {
      if (lifecycleSignal.aborted) return;
      requestController?.abort();
      const activeController = new AbortController();
      requestController = activeController;
      const { signal } = activeController;
      const version = ++generation;
      const current = () => !lifecycleSignal.aborted && !signal.aborted && version === generation;

      void apiJson<FeedbackInboxCounts>("/api/inbox/counts", { signal })
        .then(({ activeCount, nextWakeAt }) => {
          if (!current()) return;
          setCounts((previous) => ({ ...(previous.userId === userId ? previous : emptyCounts), userId, inbox: activeCount }));
          window.clearTimeout(wakeTimer);
          if (nextWakeAt) {
            const delay = Math.max(250, Math.min(2_147_483_647, Date.parse(nextWakeAt) - Date.now()));
            wakeTimer = window.setTimeout(invalidate, delay);
          }
        }).catch(() => { /* Keep the last confirmed badges when reconnecting. */ });

      void apiJson<FeedbackIssueSidebarCounts>("/api/issues/counts", { signal })
        .then(({ triage, verification }) => {
          if (current()) {
            setCounts((previous) => ({ ...(previous.userId === userId ? previous : emptyCounts), userId, triage, verification }));
          }
        }).catch(() => { /* The issue workspace owns query errors. */ });
    }

    function scheduleRefresh(immediate = false) {
      window.clearTimeout(debounceTimer);
      if (immediate) {
        executeRefresh();
        return;
      }
      debounceTimer = window.setTimeout(executeRefresh, REFRESH_DEBOUNCE_MS);
    }

    const onEventRefresh = () => scheduleRefresh(false);
    window.addEventListener("orf:inbox-changed", onEventRefresh, { signal: lifecycleSignal });
    window.addEventListener("orf:issues-changed", onEventRefresh, { signal: lifecycleSignal });
    const refreshInbox = () => window.dispatchEvent(new Event("orf:inbox-changed"));
    if (connection.current !== realtimeConnectionEpoch) {
      connection.current = realtimeConnectionEpoch;
      refreshInbox();
    } else {
      scheduleRefresh(isInitialForUser);
    }
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refreshInbox();
    }, { signal: lifecycleSignal });
    return () => {
      window.clearTimeout(wakeTimer);
      window.clearTimeout(debounceTimer);
      requestController?.abort();
      lifecycleController.abort();
    };
  }, [userId, revision, realtimeConnectionEpoch]);
  return counts.userId === userId ? counts : emptyCounts;
}
