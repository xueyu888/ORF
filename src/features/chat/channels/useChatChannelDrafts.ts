import { useCallback, useEffect, useMemo, useState } from "react";
import { useAuthSession } from "../../../state/contexts";
import type { ChatChannel } from "../../../types/orf";
import {
  clearStoredDraftsForChannel,
  hasStoredDraftForChannel,
  storedDraftChannelIds,
} from "../feed/chatModels";

export function useChatChannelDrafts({
  channels,
  notify,
  userId,
}: {
  channels: ChatChannel[];
  notify: (message: string) => void;
  userId?: string | null;
}) {
  const { authUserId } = useAuthSession();
  const activeUserId = (userId ?? authUserId)?.trim() || null;
  const [storedDraftChannelIdSet, setStoredDraftChannelIdSet] = useState<Set<string>>(new Set());
  const [composerDraftChannelIdSet, setComposerDraftChannelIdSet] = useState<Set<string>>(new Set());
  const [draftClearSignalsByChannelId, setDraftClearSignalsByChannelId] = useState<Record<string, number>>({});

  useEffect(() => {
    setComposerDraftChannelIdSet(new Set());
  }, [activeUserId]);

  useEffect(() => {
    setStoredDraftChannelIdSet(storedDraftChannelIds(activeUserId, channels));
  }, [activeUserId, channels]);

  const draftChannelIds = useMemo(() => new Set([
    ...storedDraftChannelIdSet,
    ...composerDraftChannelIdSet,
  ]), [composerDraftChannelIdSet, storedDraftChannelIdSet]);

  const handleDraftStateChange = useCallback((channelId: string, hasComposerDraft: boolean) => {
    setComposerDraftChannelIdSet((items) => {
      const next = new Set(items);
      if (hasComposerDraft) {
        next.add(channelId);
      } else {
        next.delete(channelId);
      }
      return next;
    });
    setStoredDraftChannelIdSet((items) => {
      const next = new Set(items);
      if (hasStoredDraftForChannel(activeUserId, channelId)) {
        next.add(channelId);
      } else {
        next.delete(channelId);
      }
      return next;
    });
  }, [activeUserId]);

  const handleClearChannelDrafts = useCallback((channelId: string) => {
    clearStoredDraftsForChannel(activeUserId, channelId);
    setStoredDraftChannelIdSet((items) => {
      const next = new Set(items);
      next.delete(channelId);
      return next;
    });
    setComposerDraftChannelIdSet((items) => {
      const next = new Set(items);
      next.delete(channelId);
      return next;
    });
    setDraftClearSignalsByChannelId((signals) => ({
      ...signals,
      [channelId]: (signals[channelId] ?? 0) + 1,
    }));
    notify("草稿已清空");
  }, [activeUserId, notify]);

  return {
    draftChannelIds,
    draftClearSignalsByChannelId,
    handleClearChannelDrafts,
    handleDraftStateChange,
  };
}
