import { useEffect, useState } from "react";
import { firstWebLinkInChatMessage, webLinkTitleTimeoutMs, type ChatWebLinkTitle } from "../../../domain/chatWebLinkTitle";
import { apiJson } from "../../../state/apiClient";
import type { ChatMessage } from "../../../types/orf";
import { registerChatSessionResetHandler } from "../feed/chatFeedSessionCache";

const maxCachedTitles = 128;
const unavailableTitleRetryMs = 30_000;
type TitleRequest = { expiresAt: number; result: Promise<ChatWebLinkTitle | null> };
const titleRequests = new Map<string, TitleRequest>();
type ResolvedLinkTitle = { requestUrl: string; result: ChatWebLinkTitle };

registerChatSessionResetHandler(() => {
  titleRequests.clear();
});

function loadTitle(url: string) {
  const existing = titleRequests.get(url);
  if (existing && existing.expiresAt > Date.now()) return existing.result;
  titleRequests.delete(url);
  if (titleRequests.size >= maxCachedTitles) {
    const oldest = titleRequests.keys().next().value;
    if (oldest) titleRequests.delete(oldest);
  }

  const query = new URLSearchParams({ url });
  const request: TitleRequest = {
    expiresAt: Infinity,
    result: apiJson<ChatWebLinkTitle>(`/api/chat/link-title?${query}`, {
      timeoutMs: webLinkTitleTimeoutMs + 2_000,
    }).catch(() => {
      request.expiresAt = Date.now() + unavailableTitleRetryMs;
      return null;
    }),
  };
  titleRequests.set(url, request);
  return request.result;
}

export function ChatWebLinkTitle({ message }: { message: ChatMessage }) {
  const url = message.source === "user" ? firstWebLinkInChatMessage(message.body) : null;
  const [resolved, setResolved] = useState<ResolvedLinkTitle | null>(null);

  useEffect(() => {
    let active = true;
    setResolved(null);
    if (!url) return () => { active = false; };

    void loadTitle(url).then((title) => {
      if (active && title) setResolved({ requestUrl: url, result: title });
    });
    return () => { active = false; };
  }, [url]);

  if (!resolved || resolved.requestUrl !== url) return null;
  return (
    <a className="orf-chat-web-link-title" href={resolved.result.url} rel="noreferrer noopener" target="_blank">
      {resolved.result.title}
    </a>
  );
}
