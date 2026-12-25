import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatBootstrapSnapshot, loadChatBootstrap, loadChatUsers } from "../../../state/readModelQueries";
import type { ChatBootstrap, ChatChannel } from "../../../types/orf";
import type { OrfReadModelInvalidation } from "../../../types/realtime";
import { requestClientUpdateCenterOpen } from "../../client-updates/clientUpdateCenterEvents";
import { readModelInvalidationKey } from "../../realtime/readModelInvalidations";
import { currentMembership, sortChannels, upsertChannel } from "../feed/chatModels";
import { chatPresenceProtocolUpgradeMessage, hasChatPresenceProtocolMismatch } from "./chatPresence";

const chatPresenceRefreshThrottleMs = 15_000;

export function useChatBootstrapState({
  currentUserId,
  notify,
  readModelInvalidations,
}: {
  currentUserId?: string;
  notify: (message: string) => void;
  readModelInvalidations: OrfReadModelInvalidation[];
}) {
  const initialBootstrapRef = useRef<ChatBootstrap | undefined>(chatBootstrapSnapshot());
  const [bootstrap, setBootstrap] = useState<ChatBootstrap | null>(() => initialBootstrapRef.current ?? null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [channels, setChannels] = useState<ChatChannel[]>(() => sortChannels(initialBootstrapRef.current?.channels ?? [], currentUserId));
  const [loading, setLoading] = useState(() => initialBootstrapRef.current === undefined);
  const handledBootstrapInvalidationKeyRef = useRef("");
  const handledPresenceInvalidationKeyRef = useRef("");
  const lastPresenceRefreshAtRef = useRef(0);
  const presenceRefreshTimerRef = useRef<number | null>(null);

  const usersById = useMemo(
    () => new Map((bootstrap?.users ?? []).map((user) => [user.id, user])),
    [bootstrap?.users],
  );
  const usersInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "users", { excludeReasons: ["user.presence.changed"] }),
    [readModelInvalidations],
  );
  const presenceInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "users", { includeReasons: ["user.presence.changed"] }),
    [readModelInvalidations],
  );
  const settingsInvalidationKey = useMemo(
    () => readModelInvalidationKey(readModelInvalidations, "settings"),
    [readModelInvalidations],
  );
  const bootstrapInvalidationKey = `${usersInvalidationKey}|${settingsInvalidationKey}`;

  const applyChannel = useCallback((
    channel: ChatChannel,
    options?: { preserveNewerMessageActivity?: boolean },
  ) => {
    setChannels((items) => upsertChannel(items, channel, currentUserId, options));
  }, [currentUserId]);

  const canManageChannel = useCallback((channel: ChatChannel | null) => {
    const membership = currentMembership(channel, currentUserId);
    return (
      Boolean(bootstrap?.permissions.canManageAnyChannel || bootstrap?.permissions.canManageAnyMembers) ||
      membership?.role === "owner" ||
      membership?.role === "admin"
    );
  }, [bootstrap?.permissions.canManageAnyChannel, bootstrap?.permissions.canManageAnyMembers, currentUserId]);

  const refreshBootstrap = useCallback(async (force = false) => {
    const data = await loadChatBootstrap({ force });
    if (hasChatPresenceProtocolMismatch(data.users)) {
      setBootstrap(null);
      setBootstrapError(chatPresenceProtocolUpgradeMessage);
      setChannels([]);
      requestClientUpdateCenterOpen({ notice: chatPresenceProtocolUpgradeMessage });
      throw new Error(chatPresenceProtocolUpgradeMessage);
    }
    setBootstrap(data);
    setBootstrapError(null);
    setChannels(sortChannels(data.channels, currentUserId));
    return data;
  }, [currentUserId]);

  const refreshChatUsers = useCallback(async (force = false) => {
    const data = await loadChatUsers({ force });
    if (hasChatPresenceProtocolMismatch(data.users)) {
      requestClientUpdateCenterOpen({ notice: chatPresenceProtocolUpgradeMessage });
      throw new Error(chatPresenceProtocolUpgradeMessage);
    }
    setBootstrap((current) => (current ? { ...current, users: data.users } : current));
    return data;
  }, []);

  const queuePresenceRefresh = useCallback(() => {
    const run = () => {
      presenceRefreshTimerRef.current = null;
      lastPresenceRefreshAtRef.current = Date.now();
      void refreshChatUsers(true).catch(() => undefined);
    };
    const elapsed = Date.now() - lastPresenceRefreshAtRef.current;
    if (elapsed >= chatPresenceRefreshThrottleMs) {
      if (presenceRefreshTimerRef.current !== null) {
        window.clearTimeout(presenceRefreshTimerRef.current);
        presenceRefreshTimerRef.current = null;
      }
      run();
      return;
    }
    if (presenceRefreshTimerRef.current === null) {
      presenceRefreshTimerRef.current = window.setTimeout(run, chatPresenceRefreshThrottleMs - elapsed);
    }
  }, [refreshChatUsers]);

  useEffect(() => () => {
    if (presenceRefreshTimerRef.current !== null) {
      window.clearTimeout(presenceRefreshTimerRef.current);
    }
  }, []);

  useEffect(() => {
    if (!bootstrapInvalidationKey || bootstrapInvalidationKey === "|" || loading || bootstrapError) return;
    if (handledBootstrapInvalidationKeyRef.current === bootstrapInvalidationKey) return;
    handledBootstrapInvalidationKeyRef.current = bootstrapInvalidationKey;
    void refreshBootstrap(true).catch(() => undefined);
  }, [bootstrapError, bootstrapInvalidationKey, loading, refreshBootstrap]);

  useEffect(() => {
    if (!presenceInvalidationKey || loading || bootstrapError || !bootstrap) return;
    if (handledPresenceInvalidationKeyRef.current === presenceInvalidationKey) return;
    handledPresenceInvalidationKeyRef.current = presenceInvalidationKey;
    queuePresenceRefresh();
  }, [bootstrap, bootstrapError, loading, presenceInvalidationKey, queuePresenceRefresh]);

  useEffect(() => {
    let cancelled = false;
    const cached = chatBootstrapSnapshot();
    setLoading(cached === undefined);
    setBootstrapError(null);
    void refreshBootstrap(false)
      .catch((error) => {
        if (!cancelled) {
          const message = error instanceof Error ? error.message : "加载聊天失败";
          if (!cached) {
            setBootstrap(null);
            setChannels([]);
            setBootstrapError(message);
          }
          notify(message);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [notify, refreshBootstrap]);

  const handleRetryBootstrap = useCallback(() => {
    setLoading(chatBootstrapSnapshot() === undefined);
    setBootstrapError(null);
    void refreshBootstrap(true)
      .catch((error) => {
        const message = error instanceof Error ? error.message : "加载聊天失败";
        setBootstrap(null);
        setChannels([]);
        setBootstrapError(message);
        notify(message);
      })
      .finally(() => setLoading(false));
  }, [notify, refreshBootstrap]);

  const handleOpenUpdateCenter = useCallback(() => {
    requestClientUpdateCenterOpen({ notice: chatPresenceProtocolUpgradeMessage });
  }, []);

  return {
    applyChannel,
    bootstrap,
    bootstrapError,
    canManageChannel,
    channels,
    handleOpenUpdateCenter,
    handleRetryBootstrap,
    loading,
    refreshBootstrap,
    setChannels,
    usersById,
  };
}
