import {
  apiJson,
  getBountyHallData,
  getChatBootstrap,
  getChatUsers,
  getDriveBootstrap,
  getMyWorkLogDay,
  getPersonalBackgrounds,
  getWorkLogActivity,
  getWorkLogObjectives,
  getWorkLogReport,
  searchDriveRequest,
  type BountyHallData,
  type ChatBootstrapResponse,
  type ChatUsersResponse,
  type DriveBootstrapResponse,
  type DriveSearchResponse,
  type PersonalBackgroundsData,
  type ReportsPageData,
  type WorkLogDayResponse,
  type VisualBackgroundScene,
} from "./apiClient";
import type { DriveContextType, WorkLogReportScope } from "../types/orf";
import { workLogActivityCollapsedLimit } from "../features/work-logs/workLogReadModelConfig";
import {
  getActiveAuthSessionSnapshot,
  isAuthSessionSnapshotCurrent,
  type AuthSessionSnapshot,
} from "./authSessionGuard";
import {
  invalidateReadModel,
  invalidateReadModelPrefix,
  loadReadModel,
  readModelError,
  readModelSnapshot,
  setReadModelSnapshot,
  subscribeReadModel,
  type ReadModelLoadOptions,
} from "./readModelCache";

export type ReadModelQuery<T> = {
  key: string;
  snapshot: () => T | undefined;
  error: () => unknown;
  load: (options?: ReadModelLoadOptions) => Promise<T>;
  invalidate: () => void;
  subscribe: (listener: () => void) => () => void;
};

const keys = {
  bounties: "bounties",
  chatBootstrap: "chat.bootstrap",
  chatUsers: "chat.users",
  driveBootstrap: "drive.bootstrap",
  driveContext: (contextType: DriveContextType, contextId: string, limit: number) => `drive.context:${contextType}:${contextId}:${limit}`,
  personalBackground: (userId: string, scene: VisualBackgroundScene) => `visual-background.personal:${userId}:${scene}`,
  workLogActivity: (limit: number) => `work-logs.activity:${limit}`,
  workLogDay: (userId: string, date: string) => `work-logs.day:${encodeURIComponent(userId)}:${date}`,
  workLogObjectives: "work-logs.objectives",
  workLogReport: (from: string, to: string, scope: WorkLogReportScope) => `work-logs.report:${from}:${to}:${scope}`,
  reports: "reports",
} as const;

function cachedQuery<T>(key: string, loader: () => Promise<T>, maxAgeMs: number): ReadModelQuery<T> {
  return {
    key,
    snapshot: () => readModelSnapshot<T>(key),
    error: () => readModelError(key),
    load: (options?: ReadModelLoadOptions) => loadReadModel(key, loader, { maxAgeMs, ...options }),
    invalidate: () => invalidateReadModel(key),
    subscribe: (listener: () => void) => subscribeReadModel(key, listener),
  };
}

export const bountyHallQuery = cachedQuery(keys.bounties, getBountyHallData, 30_000);
export const bountyHallSnapshot = () => bountyHallQuery.snapshot();
export const loadBountyHall = (options?: ReadModelLoadOptions) => bountyHallQuery.load(options);
export const invalidateBountyHall = () => bountyHallQuery.invalidate();

export const chatBootstrapSnapshot = () => readModelSnapshot<ChatBootstrapResponse>(keys.chatBootstrap);
export const loadChatBootstrap = (options?: ReadModelLoadOptions) =>
  loadReadModel(keys.chatBootstrap, getChatBootstrap, { maxAgeMs: 30_000, ...options });
export const chatUsersSnapshot = () => readModelSnapshot<ChatUsersResponse>(keys.chatUsers);
export const loadChatUsers = (options?: ReadModelLoadOptions) =>
  loadReadModel(keys.chatUsers, getChatUsers, { maxAgeMs: 15_000, ...options });

export const driveBootstrapSnapshot = () => readModelSnapshot<DriveBootstrapResponse>(keys.driveBootstrap);
export const loadDriveBootstrap = (options?: ReadModelLoadOptions) =>
  loadReadModel(keys.driveBootstrap, getDriveBootstrap, { maxAgeMs: 30_000, ...options });
export const invalidateDriveBootstrap = () => invalidateReadModel(keys.driveBootstrap);
export const driveContextResourcesSnapshot = (contextType: DriveContextType, contextId: string, limit: number) =>
  readModelSnapshot<DriveSearchResponse>(keys.driveContext(contextType, contextId, limit));
export const loadDriveContextResources = (contextType: DriveContextType, contextId: string, limit: number, options?: ReadModelLoadOptions) =>
  loadReadModel(
    keys.driveContext(contextType, contextId, limit),
    () => searchDriveRequest({ contextId, contextType, limit, status: "active", type: "all" }),
    { maxAgeMs: 30_000, ...options },
  );
export const invalidateDriveContextResources = (contextType: DriveContextType, contextId: string) =>
  invalidateReadModelPrefix(`drive.context:${contextType}:${contextId}:`);

export const personalBackgroundSnapshot = (userId: string, scene: VisualBackgroundScene) =>
  readModelSnapshot<PersonalBackgroundsData>(keys.personalBackground(userId, scene));
export const loadPersonalBackground = (userId: string, scene: VisualBackgroundScene, options?: ReadModelLoadOptions) =>
  loadReadModel(keys.personalBackground(userId, scene), () => getPersonalBackgrounds(scene), { maxAgeMs: 5 * 60_000, ...options });
export const invalidatePersonalBackground = (userId: string, scene: VisualBackgroundScene) =>
  invalidateReadModel(keys.personalBackground(userId, scene));

const emptyWorkLogDayResponse: WorkLogDayResponse = { entries: [] };

function normalizeWorkLogUserId(userId?: string | null): string | null {
  const resolved = userId === undefined ? getActiveAuthSessionSnapshot().userId : userId;
  const normalized = typeof resolved === "string" ? resolved.trim() : "";
  return normalized.length > 0 ? normalized : null;
}

function anonymousWorkLogDayQuery(date: string): ReadModelQuery<WorkLogDayResponse> {
  return {
    key: `work-logs.day:anonymous:${date}`,
    snapshot: () => undefined,
    error: () => undefined,
    load: () => Promise.resolve(emptyWorkLogDayResponse),
    invalidate: () => undefined,
    subscribe: () => () => undefined,
  };
}

export const workLogObjectives = cachedQuery(keys.workLogObjectives, () => getWorkLogObjectives(), 120_000);
export const workLogDay = (date: string, userId?: string | null): ReadModelQuery<WorkLogDayResponse> => {
  const scopedUserId = normalizeWorkLogUserId(userId);
  if (!scopedUserId) {
    return anonymousWorkLogDayQuery(date);
  }
  return cachedQuery(keys.workLogDay(scopedUserId, date), () => getMyWorkLogDay(date), 20_000);
};
export const workLogActivity = (limit: number) =>
  cachedQuery(keys.workLogActivity(limit), () => getWorkLogActivity({ limit }), 30_000);
export const workLogReport = (from: string, to: string, scope: WorkLogReportScope) =>
  cachedQuery(keys.workLogReport(from, to, scope), () => getWorkLogReport({ from, to, scope }), 30_000);

export function invalidateWorkLogSummaries() {
  invalidateReadModelPrefix("work-logs.activity:");
  invalidateReadModelPrefix("work-logs.report:");
}

export function invalidateWorkLogDay(
  date: string,
  userId?: string | null,
  expectedSession?: AuthSessionSnapshot,
): boolean {
  const scopedUserId = normalizeWorkLogUserId(userId !== undefined ? userId : expectedSession?.userId);
  if (!scopedUserId) return false;
  if (
    expectedSession !== undefined
    && (expectedSession.userId !== scopedUserId || !isAuthSessionSnapshotCurrent(expectedSession))
  ) {
    return false;
  }
  invalidateReadModel(keys.workLogDay(scopedUserId, date));
  return true;
}

export function setWorkLogDaySnapshot(
  date: string,
  value: WorkLogDayResponse,
  userId?: string | null,
  expectedSession?: AuthSessionSnapshot,
): boolean {
  const scopedUserId = normalizeWorkLogUserId(userId !== undefined ? userId : expectedSession?.userId);
  if (!scopedUserId) return false;
  if (
    expectedSession !== undefined
    && (expectedSession.userId !== scopedUserId || !isAuthSessionSnapshotCurrent(expectedSession))
  ) {
    return false;
  }
  setReadModelSnapshot(keys.workLogDay(scopedUserId, date), value);
  return true;
}

export const reportsPageQuery = cachedQuery(keys.reports, () => apiJson<ReportsPageData>("/api/reports-page"), 30_000);
export const reportsPageSnapshot = () => reportsPageQuery.snapshot();
export const loadReportsPage = (options?: ReadModelLoadOptions) => reportsPageQuery.load(options);
export const invalidateReportsPage = () => reportsPageQuery.invalidate();
export const subscribeReportsPage = (listener: () => void) => reportsPageQuery.subscribe(listener);

function localToday() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export async function preloadProductionReadModels(userId?: string | null) {
  const scopedUserId = normalizeWorkLogUserId(userId);
  const batches: Array<Array<() => Promise<unknown>>> = [
    [loadBountyHall, loadChatBootstrap],
    [loadChatUsers, loadDriveBootstrap],
    [
      workLogObjectives.load,
      ...(scopedUserId ? [() => workLogDay(localToday(), scopedUserId).load()] : []),
      workLogActivity(workLogActivityCollapsedLimit + 1).load,
    ],
    [loadReportsPage],
  ];
  const results: PromiseSettledResult<unknown>[] = [];
  for (const batch of batches) {
    results.push(...await Promise.allSettled(batch.map((load) => load())));
  }
  return results;
}
