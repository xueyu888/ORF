import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import { feedbackNumberFromKey, type FeedbackExternalEvent } from "../../contracts";
import { feedback, feedbackActivityEvents, feedbackExternalLinks as links } from "../../infrastructure/database/schema";
import type { FeedbackServerApplicationPorts } from "../applicationPorts";
import { feedbackNowIso } from "../ids";
import type { FeedbackWriteClient } from "./types";

type Delivery = {
  teamId: string;
  instanceKey: string;
  repoExternalId: string;
  repoPath: string;
  events: readonly FeedbackExternalEvent[];
};

export function createExternalLinkCommands(ports: Pick<FeedbackServerApplicationPorts, "unitOfWork" | "realtime">) {
  return {
    syncExternalLinks(token: OrfUnitOfWorkToken, input: Delivery) {
      return ports.unitOfWork.use(token, async (db) => {
        let changed = false;
        for (const event of input.events) {
          if (await syncEvent(db, input, event)) changed = true;
        }
        return changed;
      });
    },
    publishExternalLinksChanged(teamId: string) {
      return ports.realtime.publishFeedbackChanged({ scope: { storageScopeId: teamId } });
    },
  };
}

// Preserve all earlier targets even if a later revision no longer mentions their keys.
async function syncEvent(db: FeedbackWriteClient, input: Delivery, event: FeedbackExternalEvent) {
  const { teamId, instanceKey, repoExternalId } = input;
  const { linkKind, externalKey, displayRef, externalUpdatedAt } = event;
  const lockKey = `gitlab-extlink:${teamId}:${instanceKey}:${repoExternalId}:${linkKind}:${externalKey}`;
  if ("execute" in db && typeof db.execute === "function") {
    await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
  }
  const identity = { provider: "gitlab" as const, teamId, instanceKey, repoExternalId, linkKind, externalKey };
  const numbers = [...new Set(event.issueKeys.flatMap((key) => feedbackNumberFromKey(key) ?? []))];
  const mentioned = numbers.length
    ? await db.select({ id: feedback.id }).from(feedback)
        .where(and(eq(feedback.teamId, teamId), sql`${feedback.issueNumber} = any(${sql.param(numbers)}::integer[])`))
    : [];
  // Explicit column projection avoids touching retired authorized_rule_ids (R2-P2-07).
  const previous = await db.select({
    row: {
      id: links.id,
      feedbackId: links.feedbackId,
      repoPath: links.repoPath,
      title: links.title,
      url: links.url,
      state: links.state,
      isDraft: links.isDraft,
      branchName: links.branchName,
      authorName: links.authorName,
      externalUpdatedAt: links.externalUpdatedAt,
    },
    newer: sql<boolean>`${links.externalUpdatedAt} is not null and (${externalUpdatedAt}::timestamptz is null
      or ${links.externalUpdatedAt} > ${externalUpdatedAt}::timestamptz)`,
    sameTime: sql<boolean>`${links.externalUpdatedAt} is not distinct from ${externalUpdatedAt}::timestamptz`,
  }).from(links).where(and(
    eq(links.teamId, teamId),
    eq(links.instanceKey, instanceKey),
    eq(links.repoExternalId, repoExternalId),
    eq(links.provider, identity.provider),
    eq(links.linkKind, linkKind),
    eq(links.externalKey, externalKey),
  )).orderBy(sql`${links.externalUpdatedAt} desc nulls last`, desc(links.updatedAt));

  const targets = new Set([...mentioned.map((row) => row.id), ...previous.map(({ row }) => row.feedbackId)]);
  if (!targets.size) return false;

  const existing = new Map(previous.map(({ row }) => [row.feedbackId, row]));
  const latest = previous[0];
  const keep = latest && (latest.newer || (latest.row.state === "merged" && event.state !== "merged"));
  const source = keep ? latest.row : event;
  const metadata = {
    repoPath: keep ? latest.row.repoPath || input.repoPath : input.repoPath,
    title: source.title || event.title,
    branchName: source.branchName || event.branchName,
    authorName: source.authorName || event.authorName,
    url: source.url || event.url,
  };
  const { state, isDraft } = source;
  const values = { ...metadata, state, isDraft, displayRef, externalUpdatedAt: source.externalUpdatedAt };
  const now = feedbackNowIso();
  let changed = false;

  for (const feedbackId of targets) {
    const old = existing.get(feedbackId);
    const id = old?.id ?? randomUUID();
    if (!old) {
      await db.insert(links).values({ ...identity, ...values, id, feedbackId, createdAt: now, updatedAt: now });
    } else {
      if (
        (keep || latest.sameTime) &&
        old.state === state &&
        old.isDraft === isDraft &&
        old.repoPath === metadata.repoPath &&
        old.title === metadata.title &&
        old.branchName === metadata.branchName &&
        old.authorName === metadata.authorName &&
        old.url === metadata.url
      ) {
        continue;
      }
      await db.update(links).set({ ...values, updatedAt: now }).where(eq(links.id, id));
    }
    changed = true;
    const events: string[] = [];
    if (!old) events.push("linked");
    if (state === "merged" && old?.state !== "merged") events.push("merged");
    for (const action of events) {
      await db.insert(feedbackActivityEvents).values({
        id: `gitlab-${id}-${action}`,
        feedbackId,
        teamId,
        createdAt: now,
        activityType: "feedback.metadata.changed",
        payload: {
          field: "externalLink",
          event: action,
          provider: identity.provider,
          instanceKey,
          repoExternalId,
          linkKind,
          displayRef,
          state,
        },
      }).onConflictDoNothing({ target: feedbackActivityEvents.id });
    }
  }
  return changed;
}
