import { and, desc, eq, inArray } from "drizzle-orm";
import type { FeedbackExternalLink } from "../../contracts";
import { feedbackExternalLinks as links } from "../../infrastructure/database/schema";
import type { FeedbackExternalAuthorization } from "../applicationPorts";
import type { FeedbackReadModelDatabase } from "./types";

export const redactedMetadata = { title: "", branchName: "", authorName: "", repoPath: "", url: "" } as const;

export async function loadExternalLinks(
  database: FeedbackReadModelDatabase,
  teamId: string,
  feedbackIds: readonly string[],
  authorize?: FeedbackExternalAuthorization,
) {
  const byFeedbackId = new Map<string, FeedbackExternalLink[]>();
  const visible = new Set<string>();
  const rows = authorize && feedbackIds.length ? await database.select().from(links)
    .where(and(eq(links.teamId, teamId), inArray(links.feedbackId, [...feedbackIds])))
    .orderBy(desc(links.updatedAt), desc(links.id)) : [];

  // Reuse each decision only within this request. Activity never carries a repository path.
  const access = new Map<string, ReturnType<FeedbackExternalAuthorization>>();
  if (authorize) for (const { instanceKey, repoExternalId, repoPath, authorizedRuleIds } of rows) {
    const key = JSON.stringify([instanceKey, repoExternalId, repoPath, authorizedRuleIds]);
    if (!access.has(key)) access.set(key, authorize(teamId, { instanceKey, repoExternalId, repoPath, authorizedRuleIds }));
  }
  for (const row of rows) {
    const { feedbackId, instanceKey, repoExternalId, repoPath, authorizedRuleIds, id, linkKind,
      displayRef, state, isDraft, updatedAt, title, branchName, authorName, url } = row;
    const grant = await access.get(JSON.stringify([instanceKey, repoExternalId, repoPath, authorizedRuleIds]));
    if (!grant) continue;
    visible.add(JSON.stringify([feedbackId, instanceKey, repoExternalId]));
    const redacted = grant.metadataMode === "minimal" || !repoPath;
    const list = byFeedbackId.get(feedbackId) ?? [];
    list.push({
      id, linkKind, displayRef, state, isDraft, updatedAt, redacted,
      ...(redacted ? redactedMetadata : { title, branchName, authorName, repoPath, url }),
    });
    byFeedbackId.set(feedbackId, list);
  }

  function visibleActivity({ feedbackId, payload }: { feedbackId: string; payload: unknown }) {
    if (!payload || typeof payload !== "object" || !("field" in payload) || payload.field !== "externalLink") return true;
    return "provider" in payload && payload.provider === "gitlab" && "instanceKey" in payload && "repoExternalId" in payload
      && visible.has(JSON.stringify([feedbackId, payload.instanceKey, payload.repoExternalId]));
  }
  return { byFeedbackId, visibleActivity };
}
