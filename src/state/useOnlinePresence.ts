import { type Dispatch, type SetStateAction, useEffect, useRef } from "react";
import { apiJson } from "./api/httpClient";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "./authSessionGuard";
import { getDesktopSystemIdleSnapshot, getDesktopWindowState, isDesktopShellAvailable } from "../features/desktop/desktopShellRuntime";
import { readBrowserDocumentAttentionSnapshot } from "../features/interaction/appAttentionState";
import { getRealtimeClientId } from "../features/realtime/realtimeClientId";
import type { OrfUser, UserPresenceActivityInput } from "../types/orf";

const ONLINE_ACTIVITY_THROTTLE_MS = 60_000;
const PRESENCE_HEARTBEAT_MS = 60_000;

type OnlineActivityResponse = { ok: boolean; lastOnlineAt?: string | null };

async function buildPresenceActivityPayload(lastInteractionAt: string | null): Promise<UserPresenceActivityInput> {
  const browserSnapshot = readBrowserDocumentAttentionSnapshot();
  const payload: UserPresenceActivityInput = {
    clientId: getRealtimeClientId(),
    documentFocused: browserSnapshot.documentFocused,
    documentVisible: browserSnapshot.visibilityState === "visible",
    lastInteractionAt,
    occurredAt: new Date().toISOString(),
    source: isDesktopShellAvailable() ? "desktop" : "browser",
  };

  if (!isDesktopShellAvailable()) return payload;

  const [windowStateResult, idleResult] = await Promise.all([
    getDesktopWindowState().catch(() => null),
    getDesktopSystemIdleSnapshot().catch(() => null),
  ]);
  if (windowStateResult?.status === "success" && windowStateResult.data) {
    payload.windowFocused = windowStateResult.data.isFocused === true;
    payload.windowMinimized = windowStateResult.data.isMinimized === true;
    payload.windowVisible = windowStateResult.data.isVisible !== false;
  }
  if (idleResult?.status === "success" && idleResult.data) {
    payload.systemIdleSeconds = idleResult.data.idleSeconds;
    payload.systemIdleState = idleResult.data.state;
  }

  return payload;
}

export function useOnlinePresence(authUserId: string | null, setUsers: Dispatch<SetStateAction<OrfUser[]>>) {
  const lastOnlineActivitySentAt = useRef(0);
  const lastUserInteractionAt = useRef<string | null>(new Date().toISOString());

  useEffect(() => {
    if (!authUserId) {
      lastOnlineActivitySentAt.current = 0;
      return undefined;
    }

    let cancelled = false;
    const session = getActiveAuthSessionSnapshot();
    const reportActivity = (force = false) => {
      const now = Date.now();
      if (!force && now - lastOnlineActivitySentAt.current < ONLINE_ACTIVITY_THROTTLE_MS) {
        return;
      }

      lastOnlineActivitySentAt.current = now;
      void buildPresenceActivityPayload(lastUserInteractionAt.current)
        .then((payload) => {
          if (cancelled || !isAuthSessionSnapshotCurrent(session)) return null;
          return apiJson<OnlineActivityResponse>("/api/users/me/activity", {
            body: JSON.stringify(payload),
            keepalive: force,
            method: "POST",
          });
        })
        .then((activity) => {
          if (cancelled || !activity?.lastOnlineAt || !isAuthSessionSnapshotCurrent(session)) {
            return;
          }

          setUsers((users) => users.map((user) =>
            user.id === authUserId ? { ...user, lastOnlineAt: activity.lastOnlineAt } : user,
          ));
        })
        .catch(() => undefined);
    };
    const reportVisibleActivity = () => {
      if (document.visibilityState === "visible") {
        reportActivity();
      }
    };
    const handleActivity = () => {
      lastUserInteractionAt.current = new Date().toISOString();
      reportActivity();
    };
    const reportFinalActivity = () => reportActivity(true);
    const heartbeat = window.setInterval(() => reportActivity(), PRESENCE_HEARTBEAT_MS);

    document.addEventListener("pointerdown", handleActivity, { capture: true });
    document.addEventListener("keydown", handleActivity, { capture: true });
    document.addEventListener("wheel", handleActivity, { capture: true, passive: true });
    document.addEventListener("touchstart", handleActivity, { capture: true, passive: true });
    window.addEventListener("focus", handleActivity);
    window.addEventListener("pagehide", reportFinalActivity);
    document.addEventListener("visibilitychange", reportVisibleActivity);

    return () => {
      cancelled = true;
      window.clearInterval(heartbeat);
      document.removeEventListener("pointerdown", handleActivity, { capture: true });
      document.removeEventListener("keydown", handleActivity, { capture: true });
      document.removeEventListener("wheel", handleActivity, { capture: true });
      document.removeEventListener("touchstart", handleActivity, { capture: true });
      window.removeEventListener("focus", handleActivity);
      window.removeEventListener("pagehide", reportFinalActivity);
      document.removeEventListener("visibilitychange", reportVisibleActivity);
    };
  }, [authUserId, setUsers]);
}
