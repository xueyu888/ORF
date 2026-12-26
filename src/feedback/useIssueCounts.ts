import { useEffect, useRef, useState } from "react";
import type { FeedbackInboxCounts, FeedbackIssueListCounts } from "@orf/feedback-module/contracts";
import { useRealtimeInvalidations } from "../state/contexts";
import { apiJson } from "../state/api/httpClient";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";

const emptyCounts = { inbox: 0, triage: 0, verification: 0 };

export function useIssueCounts(userId: string | null) {
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const connection = useRef(realtimeConnectionEpoch);
  const revision = readModelInvalidationKey(readModelInvalidations, "feedback");
  const [counts, setCounts] = useState({ userId, ...emptyCounts });
  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let generation = 0;
    let timer: number | undefined;
    const invalidate = () => window.dispatchEvent(new Event("orf:issues-changed"));
    function refresh() {
      const version = ++generation;
      const current = () => !signal.aborted && version === generation;
      void apiJson<FeedbackInboxCounts>("/api/inbox/counts", { signal })
        .then(({ activeCount, nextWakeAt }) => {
          if (!current()) return;
          setCounts((previous) => ({ ...(previous.userId === userId ? previous : emptyCounts), userId, inbox: activeCount }));
          window.clearTimeout(timer);
          if (nextWakeAt) {
            const delay = Math.max(250, Math.min(2_147_483_647, Date.parse(nextWakeAt) - Date.now()));
            timer = window.setTimeout(invalidate, delay);
          }
        }).catch(() => { /* Keep the last confirmed badges when reconnecting. */ });
      void apiJson<{ list: { counts: FeedbackIssueListCounts } }>("/api/issues?limit=1", { signal })
        .then(({ list: { counts: { triage, verification } } }) => {
          if (current()) setCounts((previous) => ({ ...(previous.userId === userId ? previous : emptyCounts), userId, triage, verification }));
        }).catch(() => { /* The issue workspace owns query errors. */ });
    }
    window.addEventListener("orf:inbox-changed", refresh, { signal });
    window.addEventListener("orf:issues-changed", refresh, { signal });
    const refreshInbox = () => window.dispatchEvent(new Event("orf:inbox-changed"));
    if (connection.current !== realtimeConnectionEpoch) {
      connection.current = realtimeConnectionEpoch;
      refreshInbox();
    } else refresh();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") refreshInbox();
    }, { signal });
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [userId, revision, realtimeConnectionEpoch]);
  return counts.userId === userId ? counts : emptyCounts;
}
