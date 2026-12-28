import { createFeedbackGitLabStorage } from "@orf/feedback-module/server";
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/client";
import { commentMessages, commentThreads, pointRecords, workLogEntries } from "../db/schema";

export const feedbackGitLabStorage = createFeedbackGitLabStorage(db);

export function protectedGitLabIssues(client: Pick<typeof db, "select">) {
  return async (ids: readonly string[]) => {
    if (!ids.length) return new Set<string>();
    const candidates = sql`any(${sql.param(ids)}::text[])`;
    const rows = await client.select({ id: commentThreads.targetId }).from(commentThreads)
      .innerJoin(commentMessages, eq(commentMessages.threadId, commentThreads.id))
      .where(and(eq(commentThreads.targetType, "feedback"), sql`${commentThreads.targetId} = ${candidates}`))
      .union(client.select({ id: sql<string>`${pointRecords.issueId}` }).from(pointRecords)
        .where(sql`${pointRecords.issueId} = ${candidates}`))
      .union(client.select({ id: sql<string>`${workLogEntries.issueId}` }).from(workLogEntries)
        .where(sql`${workLogEntries.issueId} = ${candidates}`));
    return new Set(rows.map(row => row.id));
  };
}
