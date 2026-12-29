import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "../../../state/authSessionGuard";
import { chatChannelReadProof, chatReadStartedAt } from "../../../state/apiClient";
import { chatBootstrapSnapshot, loadChatBootstrap, loadChatUsers } from "../../../state/readModelQueries";
import type { ChatBootstrap, ChatChannel } from "../../../types/orf";
import type { OrfReadModelInvalidation } from "../../../types/realtime";
import { requestClientUpdateCenterOpen } from "../../client-updates/clientUpdateCenterEvents";
import { readModelInvalidationKey } from "../../realtime/readModelInvalidations";
import { currentMembership, mergeBootstrapChannels, sortChannels, upsertChannel } from "../feed/chatModels";
import { getSessionChatReadReceiptController } from "../feed/chatReadReceiptController";
import {
  getActiveChatSyncTeamId,
  getActiveChatSyncTeamSwitchEpoch,
  setActiveChatSyncTeamId,
  shouldCommitChatSyncResult,
  subscribeActiveChatSyncTeam,
} from "../sync/chatSyncCursor";
import { chatPresenceProtocolUpgradeMessage, hasChatPresenceProtocolMismatch } from "./chatPresence";

const chatPresenceRefreshThrottleMs = 15_000;
const noChannels: ChatChannel[] = [];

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
  const switchEpoch = useSyncExternalStore(
    subscribeActiveChatSyncTeam,
    () => getActiveChatSyncTeamSwitchEpoch(currentUserId),
    () => 0,
  );
  const [confirmed, setBootstrap] = useState<(ChatBootstrap & { switchEpoch: number }) | null>(() =>
    initialBootstrapRef.current ? { ...initialBootstrapRef.current, switchEpoch } : null,
  );
  // Channels carry no team ID. Only expose the list belonging to the confirmed bootstrap.
  const activeTeamId = getActiveChatSyncTeamId(currentUserId);
  const bootstrap = confirmed?.switchEpoch === switchEpoch && (!activeTeamId || confirmed.teamId === activeTeamId)
    ? confirmed
    : null;
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [channels, setChannels] = useState<ChatChannel[]>(() => sortChannels(initialBootstrapRef.current?.channels ?? [], currentUserId));
  const [loading, setLoading] = useState(() => initialBootstrapRef.current === undefined);
  const handledBootstrapInvalidationKeyRef = useRef("");
  const handledPresenceInvalidationKeyRef = useRef("");
  const bootstrapRequestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const bootstrapRef = useRef<ChatBootstrap | null>(bootstrap);
  bootstrapRef.current = bootstrap;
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

  const refreshBootstrap = useCallback(async (
    force = false,
    options: { notifyOnError?: boolean; resetOnError?: boolean } = {},
  ) => {
    const requestId = bootstrapRequestIdRef.current + 1;
    bootstrapRequestIdRef.current = requestId;
    const authSession = getActiveAuthSessionSnapshot();
    const startTeamId = getActiveChatSyncTeamId(currentUserId);
    const startTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(currentUserId);
    const isLatestRequest = () =>
      mountedRef.current &&
      isAuthSessionSnapshotCurrent(authSession) &&
      bootstrapRequestIdRef.current === requestId;
    try {
      const cached = chatBootstrapSnapshot();
      const data = await loadChatBootstrap({ force });
      if (!isLatestRequest()) {
        return null;
      }
      const currentTeamId = getActiveChatSyncTeamId(currentUserId);
      const currentTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(currentUserId);
      if (!shouldCommitChatSyncResult({
        currentTeamId,
        currentTeamSwitchEpoch,
        responseTeamId: data.teamId,
        startTeamId,
        startTeamSwitchEpoch,
      })) {
        return null;
      }
      if (hasChatPresenceProtocolMismatch(data.users)) {
        setBootstrap(null);
        setBootstrapError(chatPresenceProtocolUpgradeMessage);
        setChannels([]);
        setLoading(false);
        requestClientUpdateCenterOpen({ notice: chatPresenceProtocolUpgradeMessage });
        throw new Error(chatPresenceProtocolUpgradeMessage);
      }
      setActiveChatSyncTeamId(currentUserId, data.teamId);
      // The read-model cache keeps the response object itself. A cache hit or a
      // superseded HTTP response cannot prove current channel access.
      if (data !== cached && data === chatBootstrapSnapshot()) {
        const receipts = getSessionChatReadReceiptController();
        const startedAt = chatReadStartedAt(data);
        for (const channel of data.channels) receipts.confirmAuthoritativeChannelReadable(channel.id, startedAt, channel);
      }
      const sameTeam = bootstrapRef.current?.teamId === data.teamId;
      setBootstrap({ ...data, switchEpoch: getActiveChatSyncTeamSwitchEpoch(currentUserId) });
      setBootstrapError(null);
      setChannels((current) => (
        sameTeam
          ? mergeBootstrapChannels(current, data.channels, currentUserId)
          : sortChannels(data.channels, currentUserId)
      ));
      setLoading(false);
      return data;
    } catch (error) {
      if (!isLatestRequest()) {
        return null;
      }
      const message = error instanceof Error ? error.message : "加载聊天失败";
      if (options.resetOnError || bootstrapRef.current === null) {
        setBootstrap(null);
        setChannels([]);
        setBootstrapError(message);
      }
      setLoading(false);
      if (options.notifyOnError) {
        notify(message);
      }
      throw error;
    }
  }, [currentUserId, notify]);

  const reconcileChannelFromBootstrap = useCallback(async (channelId: string) => {
    const data = await refreshBootstrap(true);
    if (!data) throw new Error("bootstrap superseded");
    return chatChannelReadProof(data, channelId);
  }, [refreshBootstrap]);

  const refreshChatUsers = useCallback(async (force = false) => {
    const authSession = getActiveAuthSessionSnapshot();
    const startTeamId = getActiveChatSyncTeamId(currentUserId);
    const startTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(currentUserId);
    const data = await loadChatUsers({ force });
    if (!mountedRef.current || !isAuthSessionSnapshotCurrent(authSession)) {
      return null;
    }
    const currentTeamId = getActiveChatSyncTeamId(currentUserId);
    const currentTeamSwitchEpoch = getActiveChatSyncTeamSwitchEpoch(currentUserId);
    if (
      currentTeamSwitchEpoch !== startTeamSwitchEpoch ||
      (startTeamId && currentTeamId && currentTeamId !== startTeamId)
    ) {
      return null;
    }
    if (hasChatPresenceProtocolMismatch(data.users)) {
      requestClientUpdateCenterOpen({ notice: chatPresenceProtocolUpgradeMessage });
      throw new Error(chatPresenceProtocolUpgradeMessage);
    }
    setBootstrap((current) => (current ? { ...current, users: data.users } : current));
    return data;
  }, [currentUserId]);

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

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (presenceRefreshTimerRef.current !== null) {
        window.clearTimeout(presenceRefreshTimerRef.current);
      }
    };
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
    const cached = chatBootstrapSnapshot();
    setLoading(cached === undefined);
    setBootstrapError(null);
    const teamId = getActiveChatSyncTeamId(currentUserId);
    void refreshBootstrap(Boolean(teamId && cached && teamId !== cached.teamId), { notifyOnError: true }).catch(() => undefined);
  }, [currentUserId, refreshBootstrap]);

  const handleRetryBootstrap = useCallback(() => {
    setLoading(chatBootstrapSnapshot() === undefined);
    setBootstrapError(null);
    void refreshBootstrap(true, { notifyOnError: true, resetOnError: true }).catch(() => undefined);
  }, [refreshBootstrap]);

  const handleOpenUpdateCenter = useCallback(() => {
    requestClientUpdateCenterOpen({ notice: chatPresenceProtocolUpgradeMessage });
  }, []);

  return {
    applyChannel,
    bootstrap,
    bootstrapError,
    canManageChannel,
    channels: bootstrap ? channels : noChannels,
    handleOpenUpdateCenter,
    handleRetryBootstrap,
    loading: loading || Boolean(confirmed && !bootstrap),
    reconcileChannelFromBootstrap,
    refreshBootstrap,
    setChannels,
    usersById,
  };
}
