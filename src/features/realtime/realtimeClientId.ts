import { readStorage, writeStorage } from "../../utils/clientStorage";

let fallbackClientId: string | null = null;

function createRealtimeClientId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function getRealtimeClientId() {
  const existing = readStorage("realtimeClientId")?.trim();
  if (existing) return existing;
  if (!fallbackClientId) {
    fallbackClientId = createRealtimeClientId();
  }
  writeStorage("realtimeClientId", fallbackClientId);
  return fallbackClientId;
}
