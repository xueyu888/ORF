import { useEffect, useState } from "react";
import type { FeedbackIssueListCounts } from "@orf/feedback-module/contracts";
import { useRealtimeInvalidations } from "../state/contexts";
import { apiJson } from "../state/api/httpClient";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";

const emptyCounts = { inbox: 0, triage: 0, verification: 0 };

export function useIssueCounts(userId: string | null) {
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const revision = readModelInvalidationKey(readModelInvalidations, "feedback");
  const [counts, setCounts] = useState({ userId, ...emptyCounts });
  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let generation = 0;
    function refresh() {
      const version = ++generation;
      const current = () => !signal.aborted && version === generation;
      void apiJson<{ unreadCount: number }>("/api/inbox?filter=unread", { signal })
        .then(({ unreadCount }) => {
          if (current()) setCounts((previous) => ({ ...(previous.userId === userId ? previous : emptyCounts), userId, inbox: unreadCount }));
        }).catch(() => { /* Keep the last confirmed badges when reconnecting. */ });
      void apiJson<{ list: { counts: FeedbackIssueListCounts } }>("/api/issues?limit=1", { signal })
        .then(({ list: { counts: { triage, verification } } }) => {
          if (current()) setCounts((previous) => ({ ...(previous.userId === userId ? previous : emptyCounts), userId, triage, verification }));
        }).catch(() => { /* The issue workspace owns query errors. */ });
    }
    refresh();
    window.addEventListener("orf:inbox-changed", refresh, { signal });
    window.addEventListener("orf:issues-changed", refresh, { signal });
    return () => controller.abort();
  }, [userId, revision, realtimeConnectionEpoch]);
  return counts.userId === userId ? counts : emptyCounts;
}
