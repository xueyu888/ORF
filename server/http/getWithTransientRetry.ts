import { setTimeout as delay } from "node:timers/promises";

const transientNetworkCodes = new Set([
  "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
]);

function isTransientNetworkError(error: unknown) {
  if (!(error instanceof Error)) return false;
  if (error.name === "TimeoutError") return true;
  const cause = error.cause ?? error;
  return typeof cause === "object" && cause !== null && "code" in cause && transientNetworkCodes.has(String(cause.code));
}

// Only idempotent reads opt in. Authentication failures and rate limits go straight to the caller.
export async function getWithTransientRetry(url: URL | string, headers: HeadersInit, timeoutMs: number) {
  const get = () => fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  try {
    const response = await get();
    if (![502, 503, 504].includes(response.status) || response.headers.has("retry-after")) return response;
    await response.body?.cancel();
  } catch (error) {
    if (!isTransientNetworkError(error)) throw error;
  }
  await delay(150);
  return get();
}
