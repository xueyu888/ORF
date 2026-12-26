import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import { feedbackNumberFromKey, type FeedbackExternalEvent } from "../../contracts";
import { feedback, feedbackActivityEvents, feedbackExternalLinks as links } from "../../infrastructure/database/schema";
import type {
  FeedbackExternalAccess, FeedbackRepository, FeedbackServerApplicationPorts,
} from "../applicationPorts";
import { feedbackNowIso } from "../ids";
import { redactedMetadata } from "../queries/externalLinks";
import type { FeedbackWriteClient } from "./types";

type Delivery = FeedbackRepository & FeedbackExternalAccess & {
  teamId: string;
  events: readonly FeedbackExternalEvent[];
};
type Authorize = (repository: FeedbackRepository) => FeedbackExternalAccess | null;
const hasMetadata = sql`(${links.repoPath}, ${links.url}, ${links.title}, ${links.branchName}, ${links.authorName})
  <> ('', '', '', '', '')`;

export function createExternalLinkCommands(ports: Pick<FeedbackServerApplicationPorts, "unitOfWork" | "realtime">) {
  return {
    syncExternalLinks(token: OrfUnitOfWorkToken, input: Delivery) {
      return ports.unitOfWork.use(token, async db => {
        // A repository can enter a stricter group after a transfer, without a rule edit.
        const stripped = input.metadataMode === "minimal" ? await db.update(links)
          .set({ ...redactedMetadata, authorizedRuleIds: input.authorizedRuleIds })
          .where(and(eq(links.teamId, input.teamId), eq(links.instanceKey, input.instanceKey),
            eq(links.repoExternalId, input.repoExternalId), hasMetadata))
          .returning({ id: links.id }) : [];
        let changed = stripped.length > 0;
        for (const event of input.events) {
          if (await syncEvent(db, input, event)) changed = true;
        }
        return changed;
      });
    },
    reconcileExternalLinks(token: OrfUnitOfWorkToken, teamId: string, authorize: Authorize) {
      return ports.unitOfWork.use(token, async db => {
        const repositories = await db.select({
          instanceKey: links.instanceKey, repoExternalId: links.repoExternalId,
          repoPath: links.repoPath, authorizedRuleIds: links.authorizedRuleIds,
        }).from(links).where(eq(links.teamId, teamId))
          .groupBy(links.instanceKey, links.repoExternalId, links.repoPath, links.authorizedRuleIds);
        for (const repo of repositories) {
          const grant = authorize(repo);
          const authorizedRuleIds = grant?.authorizedRuleIds ?? repo.authorizedRuleIds;
          const redact = grant?.metadataMode !== "full";
          const unchanged = sameRules(repo.authorizedRuleIds, authorizedRuleIds);
          if (!redact && unchanged) continue;
          await db.update(links).set({ authorizedRuleIds, ...(redact ? redactedMetadata : {}) })
            .where(and(eq(links.teamId, teamId), eq(links.instanceKey, repo.instanceKey),
              eq(links.repoExternalId, repo.repoExternalId), eq(links.repoPath, repo.repoPath),
              eq(links.authorizedRuleIds, repo.authorizedRuleIds),
              unchanged ? hasMetadata : undefined));
        }
      });
    },
    publishExternalLinksChanged(teamId: string) {
      return ports.realtime.publishFeedbackChanged({ scope: { storageScopeId: teamId } });
    },
  };
}

function sameRules(left: string[], right: string[]) {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

// The GitLab adapter serializes rule changes and deliveries under the same team lock.
// Preserve all earlier targets even if this revision no longer mentions their keys.
async function syncEvent(db: FeedbackWriteClient, input: Delivery, event: FeedbackExternalEvent) {
  const { teamId, instanceKey, repoExternalId, authorizedRuleIds } = input;
  const { linkKind, externalKey, displayRef, externalUpdatedAt } = event;
  const identity = { provider: "gitlab" as const, teamId, instanceKey, repoExternalId, linkKind, externalKey };
  const numbers = [...new Set(event.issueKeys.flatMap(key => feedbackNumberFromKey(key) ?? []))];
  const mentioned = numbers.length ? await db.select({ id: feedback.id }).from(feedback)
    .where(and(eq(feedback.teamId, teamId), sql`${feedback.issueNumber} = any(${sql.param(numbers)}::integer[])`)) : [];
  const previous = await db.select({
    row: links,
    newer: sql<boolean>`${links.externalUpdatedAt} is not null and (${externalUpdatedAt}::timestamptz is null
      or ${links.externalUpdatedAt} > ${externalUpdatedAt}::timestamptz)`,
    sameTime: sql<boolean>`${links.externalUpdatedAt} is not distinct from ${externalUpdatedAt}::timestamptz`,
  }).from(links).where(and(
    eq(links.teamId, teamId), eq(links.instanceKey, instanceKey), eq(links.repoExternalId, repoExternalId),
    eq(links.provider, identity.provider), eq(links.linkKind, linkKind), eq(links.externalKey, externalKey),
  )).orderBy(sql`${links.externalUpdatedAt} desc nulls last`, desc(links.updatedAt));
  const targets = new Set([...mentioned.map(row => row.id), ...previous.map(({ row }) => row.feedbackId)]);
  if (!targets.size) return false;
  const existing = new Map(previous.map(({ row }) => [row.feedbackId, row]));
  const latest = previous[0];
  const keep = latest && (latest.newer || (latest.row.state === "merged" && event.state !== "merged"));
  const source = keep ? latest.row : event;
  const metadata = input.metadataMode === "minimal" ? redactedMetadata : {
    repoPath: keep ? latest.row.repoPath : input.repoPath,
    title: source.title, branchName: source.branchName, authorName: source.authorName, url: source.url,
  };
  const { state, isDraft } = source;
  const values = { ...metadata, state, isDraft, displayRef, authorizedRuleIds, externalUpdatedAt: source.externalUpdatedAt };
  const now = feedbackNowIso();
  let changed = false;
  for (const feedbackId of targets) {
    const old = existing.get(feedbackId);
    const id = old?.id ?? randomUUID();
    if (!old) {
      await db.insert(links).values({ ...identity, ...values, id, feedbackId, createdAt: now, updatedAt: now });
    } else {
      if ((keep || latest.sameTime) && old.state === state && old.isDraft === isDraft
        && sameRules(old.authorizedRuleIds, authorizedRuleIds)
        && old.repoPath === metadata.repoPath && old.title === metadata.title && old.branchName === metadata.branchName
        && old.authorName === metadata.authorName && old.url === metadata.url) continue;
      await db.update(links).set({ ...values, updatedAt: now }).where(eq(links.id, id));
    }
    changed = true;
    const events = [];
    if (!old) events.push("linked");
    if (state === "merged" && old?.state !== "merged") events.push("merged");
    for (const action of events) {
      await db.insert(feedbackActivityEvents).values({
        id: `gitlab-${id}-${action}`, feedbackId, teamId, createdAt: now, activityType: "feedback.metadata.changed",
        payload: { field: "externalLink", event: action, provider: identity.provider, instanceKey,
          repoExternalId, authorizedRuleIds, linkKind, displayRef, state },
      }).onConflictDoNothing({ target: feedbackActivityEvents.id });
    }
  }
  return changed;
}
