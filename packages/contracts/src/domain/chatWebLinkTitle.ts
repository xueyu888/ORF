export type ChatWebLinkTitle = {
  title: string;
  url: string;
};

export const webLinkTitleUrlLimit = 2_048;
export const webLinkTitleTimeoutMs = 4_000;

export function parseWebTitleUrl(value: string, base?: URL): URL | null {
  const url = new URL(value, base);
  // URL strips the default port for HTTP and HTTPS.
  if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password || url.port) return null;
  url.hash = "";
  return url;
}

const webLinkPattern = /https?:\/\/[^\s<>"']+/giu;
const trailingPunctuationPattern = /[)\]}>.,!?;:，。！？；：]+$/u;

export function firstWebLinkInChatMessage(body: string): string | null {
  for (const match of body.matchAll(webLinkPattern)) {
    const candidate = match[0].replace(trailingPunctuationPattern, "");
    try {
      const url = parseWebTitleUrl(candidate);
      return url && url.href.length <= webLinkTitleUrlLimit ? url.href : null;
    } catch {
      // Skip malformed text, but only the first real URL can have a preview.
    }
  }
  return null;
}
