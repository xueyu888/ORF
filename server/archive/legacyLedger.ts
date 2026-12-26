import { and, count, desc, eq, sql } from "drizzle-orm";
import type { LegacyLedger } from "@orf/contracts/types/orf";
import { db } from "../db/client";
import { objectiveSettlementEvents, pointLedger, settlementPeriodCorrections, teamMembers } from "../db/schema";
import { runtimeScopeStorageId, type RuntimeScope } from "../repositories/runtimeScope";

export async function readLegacyLedger(scope: RuntimeScope, userId: string): Promise<LegacyLedger | null> {
  const teamId = runtimeScopeStorageId(scope);
  return db.transaction(async (tx) => {
    // Session roles can span multiple teams. Only this team's membership grants team totals.
    const [membership] = await tx.select({ role: teamMembers.role }).from(teamMembers)
      .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
    if (!membership) return null;

    const admin = membership.role === "admin";
    const rows = await tx.select({
      id: pointLedger.id,
      memberName: pointLedger.memberName,
      points: pointLedger.points,
      createdAt: pointLedger.createdAt,
      total: sql`sum(${pointLedger.points}::numeric) over ()`.mapWith(Number),
    }).from(pointLedger)
      .where(and(eq(pointLedger.teamId, teamId), admin ? undefined : eq(pointLedger.userId, userId)))
      .orderBy(desc(pointLedger.createdAt), desc(pointLedger.id));
    const entries = rows.map(({ total, ...entry }) => entry);
    const totalPoints = rows[0]?.total ?? 0;
    if (!admin) return { scope: "self", entries, totalPoints };

    const filter = eq(objectiveSettlementEvents.teamId, teamId);
    const [summary] = await tx.select({
      count: count(),
      totalPoints: sql`coalesce(sum(${objectiveSettlementEvents.settlementPoints}::numeric), 0)`.mapWith(Number),
    }).from(objectiveSettlementEvents).where(filter);
    // A settlement may have several corrections. Joining them into the sum would double-count points.
    const [corrections] = await tx.select({ correctionCount: count() }).from(settlementPeriodCorrections)
      .innerJoin(objectiveSettlementEvents, eq(settlementPeriodCorrections.settlementEventId, objectiveSettlementEvents.id))
      .where(filter);
    return { scope: "team", entries, totalPoints, settlement: { ...summary, ...corrections } };
  }, { accessMode: "read only", isolationLevel: "repeatable read" });
}
