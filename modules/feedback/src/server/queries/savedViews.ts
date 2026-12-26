import { randomUUID } from "node:crypto";
import { and, desc, eq, or } from "drizzle-orm";
import type { IssueViewChanges, IssueViewInput } from "../../contracts";
import { feedbackSavedViews as views } from "../../infrastructure/database/schema";
import type { FeedbackApplicationDatabase, FeedbackRequestContext } from "../applicationPorts";
import { feedbackNowIso } from "../ids";

function accessibleViews(context: FeedbackRequestContext, includeTeam: boolean, id?: string) {
  return and(
    eq(views.teamId, context.scope.storageScopeId),
    or(
      and(eq(views.scope, "personal"), eq(views.ownerUserId, context.user.id)),
      includeTeam ? eq(views.scope, "team") : undefined,
    ),
    id === undefined ? undefined : eq(views.id, id),
  );
}

export function createIssueViews(database: FeedbackApplicationDatabase) {
  return {
    list(context: FeedbackRequestContext) {
      return database.select().from(views).where(accessibleViews(context, true)).orderBy(desc(views.updatedAt), views.id);
    },
    async get(context: FeedbackRequestContext, id: string) {
      const [view] = await database.select().from(views).where(accessibleViews(context, true, id));
      return view ?? null;
    },
    async create(context: FeedbackRequestContext, input: IssueViewInput) {
      if (input.scope === "team" && context.user.role !== "admin") return null;
      const now = feedbackNowIso();
      const [view] = await database.insert(views).values({
        ...input,
        id: randomUUID(),
        ownerUserId: context.user.id,
        teamId: context.scope.storageScopeId,
        createdAt: now,
        updatedAt: now,
      }).returning();
      return view;
    },
    async update(context: FeedbackRequestContext, id: string, changes: IssueViewChanges) {
      if (changes.scope === "team" && context.user.role !== "admin") return null;
      const [view] = await database.update(views)
        .set({ ...changes, ...(changes.scope === "personal" ? { ownerUserId: context.user.id } : {}), updatedAt: feedbackNowIso() })
        .where(accessibleViews(context, context.user.role === "admin", id))
        .returning();
      return view ?? null;
    },
    async remove(context: FeedbackRequestContext, id: string) {
      const [deleted] = await database.delete(views).where(accessibleViews(context, context.user.role === "admin", id)).returning({ id: views.id });
      return Boolean(deleted);
    },
  };
}
