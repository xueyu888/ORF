import { useCallback, useSyncExternalStore } from "react";
import { getConfirmedUserPreferences, subscribeUserPreferences } from "../../state/apiClient";

export function useConfirmedPreferences(userId: string | null) {
  const subscribe = useCallback((listen: () => void) => (
    userId ? subscribeUserPreferences(userId, listen) : () => undefined
  ), [userId]);
  return useSyncExternalStore(subscribe, () => getConfirmedUserPreferences(userId));
}
