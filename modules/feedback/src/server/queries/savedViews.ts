import { randomUUID } from "node:crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import {
  feedbackIssueListFiltersFromInput, issueSavedFiltersSchema, parseFeedbackIssueListQuery, requiresExtendedIssueView,
  type IssueViewChanges, type IssueViewInput,
} from "../../contracts";
import { feedbackSavedViews, feedbackExtendedViews } from "../../infrastructure/database/schema";
import type { FeedbackRequestContext, FeedbackServerApplicationPorts } from "../applicationPorts";
import { feedbackNowIso } from "../ids";

const tables = [feedbackSavedViews, feedbackExtendedViews] as const;
function readView(view: typeof feedbackSavedViews.$inferSelect) {
  return { ...view, filtersJson: issueSavedFiltersSchema.parse(view.filtersJson) };
}

function destination(view: Pick<IssueViewInput, "queryText" | "filtersJson" | "sortKey">) {
  return requiresExtendedIssueView(view) ? feedbackExtendedViews : feedbackSavedViews;
}

export function createIssueViews({ database, projectDirectory }: Pick<FeedbackServerApplicationPorts, "database" | "projectDirectory">) {
  const all = database.select().from(feedbackSavedViews).unionAll(database.select().from(feedbackExtendedViews)).as("views");
  function accessible(views: typeof all | typeof tables[number], context: FeedbackRequestContext, includeTeam: boolean, id?: string) {
    return and(
      eq(views.teamId, context.scope.storageScopeId),
      or(
        and(eq(views.scope, "personal"), eq(views.ownerUserId, context.user.id)),
        includeTeam ? eq(views.scope, "team") : undefined,
      ),
      id === undefined ? undefined : eq(views.id, id),
    );
  }

  return {
    async list(context: FeedbackRequestContext) {
      const views = await database.select().from(all).where(accessible(all, context, true)).orderBy(desc(all.updatedAt), all.id);
      const needsProjects = views.some(({ filtersJson, queryText }) => {
        const filters = feedbackIssueListFiltersFromInput({ ...filtersJson, q: queryText });
        return filters.projectId !== "All" || parseFeedbackIssueListQuery(filters.query).terms.some(
          term => term.key === "project" || term.key === "milestone",
        );
      });
      const directory = needsProjects ? await projectDirectory.list(context.scope) : [];
      const projects = directory.map(({ id, name, createdAt, updatedAt, milestones }) => ({
        id, name, createdAt, updatedAt,
        milestones: milestones?.map(({ id, name, projectId, archivedAt }) => ({ id, name, projectId, archivedAt })),
      }));
      return { views: views.map(readView), projects };
    },
    async get(context: FeedbackRequestContext, id: string) {
      const [view] = await database.select().from(all).where(accessible(all, context, true, id));
      return view ? readView(view) : null;
    },
    async create(context: FeedbackRequestContext, input: IssueViewInput) {
      if (input.scope === "team" && context.user.role !== "admin") return null;
      const now = feedbackNowIso();
      const [view] = await database.insert(destination(input)).values({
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
      return database.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('issue_view:' || ${id}))`);
        for (const table of tables) {
          const where = accessible(table, context, context.user.role === "admin", id);
          const [current] = await tx.select().from(table).where(where).for("update");
          if (!current) continue;
          const patch = { ...changes, ...(changes.scope === "personal" ? { ownerUserId: context.user.id } : {}), updatedAt: feedbackNowIso() };
          const next = { ...readView(current), ...patch };
          const target = destination(next);
          if (target === table) {
            const [view] = await tx.update(table).set(patch).where(where).returning();
            return readView(view);
          }
          await tx.delete(table).where(where);
          const [view] = await tx.insert(target).values(next).returning();
          return view;
        }
        return null;
      });
    },
    async remove(context: FeedbackRequestContext, id: string) {
      return database.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('issue_view:' || ${id}))`);
        for (const table of tables) {
          const [deleted] = await tx.delete(table).where(accessible(table, context, context.user.role === "admin", id)).returning({ id: table.id });
          if (deleted) return true;
        }
        return false;
      });
    },
  };
}
