import {
  isClientStorageAvailable,
  readStorage,
  removeStorage,
  writeStorage,
} from "../../utils/clientStorage";

function randomClientId() {
  const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `orf-client-${random}`;
}

export function getRealtimeClientId() {
  if (!isClientStorageAvailable("local")) {
    return randomClientId();
  }

  const stored = readStorage("realtimeClientId");
  if (stored) return stored;

  const legacySessionId = readStorage("legacyRealtimeClientIdSession");
  if (legacySessionId) {
    writeStorage("realtimeClientId", legacySessionId);
    removeStorage("legacyRealtimeClientIdSession");
    return legacySessionId;
  }

  const next = randomClientId();
  writeStorage("realtimeClientId", next);
  return next;
}
