import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { IssueViewChanges, IssueViewInput } from "../../contracts";
import { feedbackSavedViews as views } from "../../infrastructure/database/schema";
import type { FeedbackApplicationDatabase, FeedbackRequestContext } from "../applicationPorts";
import { feedbackNowIso } from "../ids";

function ownedViews(context: FeedbackRequestContext, id?: string) {
  return and(
    eq(views.teamId, context.scope.storageScopeId),
    eq(views.ownerUserId, context.user.id),
    id === undefined ? undefined : eq(views.id, id),
  );
}

export function createIssueViews(database: FeedbackApplicationDatabase) {
  return {
    list(context: FeedbackRequestContext) {
      return database.select().from(views).where(ownedViews(context)).orderBy(desc(views.updatedAt), views.id);
    },
    async get(context: FeedbackRequestContext, id: string) {
      const [view] = await database.select().from(views).where(ownedViews(context, id));
      return view ?? null;
    },
    async create(context: FeedbackRequestContext, input: IssueViewInput) {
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
      const [view] = await database.update(views)
        .set({ ...changes, updatedAt: feedbackNowIso() })
        .where(ownedViews(context, id))
        .returning();
      return view ?? null;
    },
    async remove(context: FeedbackRequestContext, id: string) {
      const [deleted] = await database.delete(views).where(ownedViews(context, id)).returning({ id: views.id });
      return Boolean(deleted);
    },
  };
}
