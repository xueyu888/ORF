export type AuthSessionSnapshot = {
  generation: number;
  userId: string | null;
};

let activeAuthSession: AuthSessionSnapshot = {
  generation: 0,
  userId: null,
};

function normalizeSessionUserId(userId: string | null | undefined): string | null {
  const normalized = typeof userId === "string" ? userId.trim() : "";
  return normalized.length > 0 ? normalized : null;
}

export function getActiveAuthSessionSnapshot(): AuthSessionSnapshot {
  return activeAuthSession;
}

export function setActiveAuthSessionUser(userId: string | null | undefined): AuthSessionSnapshot {
  const normalizedUserId = normalizeSessionUserId(userId);
  if (activeAuthSession.userId === normalizedUserId) {
    return activeAuthSession;
  }
  activeAuthSession = {
    generation: activeAuthSession.generation + 1,
    userId: normalizedUserId,
  };
  return activeAuthSession;
}

export function invalidateActiveAuthSession(nextUserId: string | null = null): AuthSessionSnapshot {
  activeAuthSession = {
    generation: activeAuthSession.generation + 1,
    userId: normalizeSessionUserId(nextUserId),
  };
  return activeAuthSession;
}

export function isAuthSessionSnapshotCurrent(
  expected: AuthSessionSnapshot,
  current: AuthSessionSnapshot = activeAuthSession,
): boolean {
  return expected.generation === current.generation && expected.userId === current.userId;
}
