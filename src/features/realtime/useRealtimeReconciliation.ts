import { useCallback, useEffect, useRef, useState } from "react";
import {
  createReconciliationCoordinator,
  initialReconciliationState,
  type ReconciliationRequest,
  type ReconciliationState,
} from "./realtimeRecoveryModel";

type UseRealtimeReconciliationInput = {
  connectionEpoch: number;
  connected?: boolean;
  enabled: boolean;
  reconcile: (request: ReconciliationRequest, signal: AbortSignal) => Promise<void>;
  sessionKey?: string | null;
};

export function useRealtimeReconciliation({
  connectionEpoch,
  connected,
  enabled,
  reconcile,
  sessionKey = null,
}: UseRealtimeReconciliationInput) {
  const [state, setState] = useState<ReconciliationState>(initialReconciliationState);
  const reconcileRef = useRef(reconcile);
  reconcileRef.current = reconcile;
  const coordinatorRef = useRef<ReturnType<typeof createReconciliationCoordinator> | null>(null);

  useEffect(() => {
    setState(initialReconciliationState);
    if (!enabled) {
      return undefined;
    }
    const coordinator = createReconciliationCoordinator({
      onStateChange: setState,
      reconcile: (request, signal) => reconcileRef.current(request, signal),
    });
    coordinatorRef.current = coordinator;
    return () => {
      coordinator.dispose();
      if (coordinatorRef.current === coordinator) coordinatorRef.current = null;
    };
  }, [enabled, sessionKey]);

  const request = useCallback((reason: ReconciliationRequest["reason"]) => {
    if (!enabled || connectionEpoch < 0) return;
    coordinatorRef.current?.request({ epoch: connectionEpoch, reason });
  }, [connectionEpoch, enabled]);

  useEffect(() => {
    if (!enabled || !connected || connectionEpoch <= 0) return;
    coordinatorRef.current?.request({ epoch: connectionEpoch, reason: "connection" });
  }, [connected, connectionEpoch, enabled, sessionKey]);

  return { request, state };
}
