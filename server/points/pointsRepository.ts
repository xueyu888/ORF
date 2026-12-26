import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import { z } from "zod";
import type { FeedbackReferenceSummary } from "@orf/feedback-module/contracts";
import {
  isPointValue, POINT_GRADE_VALUES, POINT_MONTH_PATTERN,
  type LegacyPointEntry, type PointRecordEntry, type PointsReportData,
} from "@orf/contracts/domain/pointsLeaderboard";
import { db } from "../db/client";
import { objectives, objectiveSettlementEvents as events, pointLedger, pointRecords, teamMembers, users } from "../db/schema";
import { publishOrfDataInvalidation } from "../realtime/orfReadModelInvalidations";
import { requireFeedbackReferenceProvider } from "../references/feedbackReferenceRegistry";
import { runtimeScopeStorageId, type RuntimeScope } from "../repositories/runtimeScope";
import { avatarUrlForUser } from "../users/avatar/avatarRepository";

const fields = {
  billingMonth: z.string().regex(POINT_MONTH_PATTERN),
  // Historical PostgreSQL UUIDs can predate the RFC version/variant layout.
  userId: z.guid(),
  points: z.number().refine(isPointValue),
};
const recordSchema = z.discriminatedUnion("sourceKind", [
  z.object({
    ...fields, sourceKind: z.literal("issue"), issueId: z.string().trim().min(1).nullable(),
    grade: z.union([z.enum(POINT_GRADE_VALUES), z.literal("")]).nullish().transform(value => value || null),
    note: z.string().trim().default(""),
  }),
  z.object({
    ...fields, sourceKind: z.literal("special"), specialCategory: z.string().trim().min(1).max(40),
    note: z.string().trim().min(1),
  }),
]);

function reject(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode });
}

const membership = (teamId: string, userId: string) =>
  and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId));
const recordInTeam = (teamId: string, id: string) =>
  and(eq(pointRecords.teamId, teamId), eq(pointRecords.id, id));

async function issueReferences(teamId: string, ids: string[]) {
  const provider = requireFeedbackReferenceProvider();
  const issues = new Map<string, FeedbackReferenceSummary>();
  // The reference provider accepts up to 100 distinct IDs per call.
  for (let offset = 0; offset < ids.length; offset += 100) {
    const batch = await provider.getReferences({ storageScopeId: teamId }, ids.slice(offset, offset + 100));
    for (const issue of batch) issues.set(issue.id, issue);
  }
  return issues;
}

async function resolveIssues(teamId: string, rows: (typeof pointRecords.$inferSelect)[]): Promise<PointRecordEntry[]> {
  const ids = [...new Set(rows.flatMap(row => row.issueId ? [row.issueId] : []))];
  const issues = await issueReferences(teamId, ids);
  return rows.map(row => {
    const { id, billingMonth, userId, points, note, createdAt, updatedAt, sourceKind } = row;
    const base = { id, billingMonth, userId, points, note, createdAt, updatedAt };
    if (sourceKind === "special") {
      return { ...base, sourceKind, specialCategory: row.specialCategory! };
    }
    const issue = row.issueId ? issues.get(row.issueId) : undefined;
    return {
      ...base, sourceKind, issueId: row.issueId, grade: row.grade,
      issueKey: issue?.issueKey ?? row.issueKeySnapshot ?? "",
      issueTitle: issue?.title ?? row.issueTitleSnapshot ?? "已删除的问题",
      issueStage: issue?.stage ?? null, issueResolution: issue?.resolution ?? null,
    };
  });
}

export async function readPointsReportData(scope: RuntimeScope, viewerUserId: string): Promise<PointsReportData> {
  const teamId = runtimeScopeStorageId(scope);
  const { rows, ...report } = await db.transaction(async tx => {
    const [viewer] = await tx.select({ role: teamMembers.role }).from(teamMembers)
      .where(membership(teamId, viewerUserId));
    if (!viewer) reject("无权查看该团队积分", 403);
    const rows = await tx.select().from(pointRecords).where(eq(pointRecords.teamId, teamId));
    const ledger = await tx.select({
      id: pointLedger.id, userId: pointLedger.userId, memberName: pointLedger.memberName, points: pointLedger.points,
      createdAt: pointLedger.createdAt, objectiveTitle: objectives.title,
      achievementStart: events.achievementStart, achievementEnd: events.achievementEnd,
    }).from(pointLedger)
      .leftJoin(events, and(eq(events.id, pointLedger.settlementEventId), eq(events.teamId, teamId),
        eq(events.objectiveId, pointLedger.objectiveId)))
      .leftJoin(objectives, and(eq(objectives.id, pointLedger.objectiveId), eq(objectives.teamId, teamId)))
      .where(eq(pointLedger.teamId, teamId));
    const legacyEntries: LegacyPointEntry[] = ledger.map(entry => ({ ...entry, sourceKind: "legacy" }));
    const referenced = new Set([...rows, ...ledger].map(entry => entry.userId));
    const inTeam = isNotNull(teamMembers.teamId);
    const people = await tx.select({
      id: users.id, name: users.name, status: users.status, teamId: teamMembers.teamId,
      avatarObjectKey: users.avatarObjectKey, avatarUpdatedAt: users.avatarUpdatedAt,
    }).from(users)
      .leftJoin(teamMembers, and(eq(teamMembers.userId, users.id), eq(teamMembers.teamId, teamId)))
      .where(referenced.size ? or(inTeam, inArray(users.id, [...referenced])) : inTeam)
      .orderBy(asc(users.name), asc(users.id));
    const profile = (person: typeof people[number]) => ({
      id: person.id, name: person.name, avatarUrl: avatarUrlForUser(person),
    });
    const canManage = viewer.role === "admin";
    return {
      rows, legacyEntries, canManage, userProfiles: people.map(profile),
      assignableMembers: canManage ? people.filter(p => p.teamId && p.status === "active").map(profile) : [],
    };
  }, { accessMode: "read only", isolationLevel: "repeatable read" });
  return { ...report, records: await resolveIssues(teamId, rows) };
}

type Mutation = { kind: "create"; input: unknown } | { kind: "update"; id: string; input: unknown } | { kind: "delete"; id: string };

async function writeRecord(scope: RuntimeScope, actorUserId: string, action: Mutation) {
  const teamId = runtimeScopeStorageId(scope);
  const id = action.kind === "create" ? randomUUID() : action.id;
  const patch = action.kind === "delete" ? null : z.record(z.string(), z.unknown()).parse(action.input);
  // The reference provider owns a separate connection. Never wait for it while holding a pool slot.
  const issueId = typeof patch?.issueId === "string" ? patch.issueId.trim() : null;
  const issue = issueId ? (await issueReferences(teamId, [issueId])).get(issueId) : null;
  await db.transaction(async tx => {
    // A session may hold admin rights in a different team.
    const [actor] = await tx.select({ role: teamMembers.role }).from(teamMembers)
      .where(membership(teamId, actorUserId)).for("share");
    if (actor?.role !== "admin") reject("仅本团队管理员可记分", 403);
    const target = recordInTeam(teamId, id);
    if (action.kind === "delete") {
      const [deleted] = await tx.delete(pointRecords).where(target).returning({ id: pointRecords.id });
      if (!deleted) reject("积分记录不存在", 404);
      return;
    }
    const [existing] = action.kind === "update"
      ? await tx.select().from(pointRecords).where(target).for("update") : [];
    if (action.kind === "update" && !existing) reject("积分记录不存在", 404);
    const input = recordSchema.parse({ ...existing, ...patch });
    const [member] = await tx.select({ status: users.status }).from(teamMembers)
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(membership(teamId, input.userId)).for("share");
    if (!member || (member.status !== "active" && existing?.userId !== input.userId)) {
      reject("请选择本团队已启用的成员");
    }
    let issueKeySnapshot: string | null = null;
    let issueTitleSnapshot: string | null = null;
    if (input.sourceKind === "issue") {
      if (input.issueId && issue?.id === input.issueId) {
        issueKeySnapshot = issue.issueKey;
        issueTitleSnapshot = issue.title;
      } else if (existing?.sourceKind === "issue" && existing.issueId === input.issueId && !issueId) {
        issueKeySnapshot = existing.issueKeySnapshot;
        issueTitleSnapshot = existing.issueTitleSnapshot;
      } else {
        reject("请选择本团队的关联问题");
      }
    }
    const now = new Date().toISOString();
    const values = {
      ...input, issueKeySnapshot, issueTitleSnapshot,
      issueId: input.sourceKind === "issue" ? input.issueId : null,
      grade: input.sourceKind === "issue" ? input.grade : null,
      specialCategory: input.sourceKind === "special" ? input.specialCategory : null,
      updatedAt: now, updatedBy: actorUserId,
    };
    if (existing) await tx.update(pointRecords).set(values).where(target);
    else await tx.insert(pointRecords).values({ ...values, id, teamId, createdAt: now, createdBy: actorUserId });
  });
  publishOrfDataInvalidation({ teamId, actorUserId, models: ["points"], reason: "points.changed", target: { id, type: "points" } });
  return { id };
}

export function createPointRecord(scope: RuntimeScope, actorUserId: string, input: unknown) {
  return writeRecord(scope, actorUserId, { kind: "create", input });
}

export function updatePointRecord(scope: RuntimeScope, actorUserId: string, id: string, input: unknown) {
  return writeRecord(scope, actorUserId, { kind: "update", id, input });
}

export function deletePointRecord(scope: RuntimeScope, actorUserId: string, id: string) {
  return writeRecord(scope, actorUserId, { kind: "delete", id });
}
