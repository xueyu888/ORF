import type { FastifyBaseLogger } from "fastify";
import type { FeedbackExternalLinkCommands } from "../../feedback/feedbackHostPorts";
import {
  normalizeDescriptionForGitLab,
  normalizeGitLabIssueTitle,
  UNBOUND_REPO_SYNC_ERROR,
  type ClaimedOutboundGitLabIssue,
  type ClaimedOutboundGitLabNote,
  type FeedbackGitLabAdvancedBase,
  type FeedbackGitLabAttemptedValues,
  type FeedbackGitLabSyncField,
  type GitLabSyncCommandPort,
  type OutboundGitLabPutOutcome,
  type SyncedGitLabNoteCandidate,
} from "@orf/feedback-module/contracts";
import { withDrizzleAndPgTransaction } from "../../db/unitOfWork";
import { readGitLabOrfChatConfig, type GitLabOrfChatConfig } from "../gitlab-orf-chat/config";
import { gitLabIssueEvents, gitLabPipelineIssueEvent, parseGitLabWebhookEvent } from "../gitlab-orf-chat/model";
import {
  createGitLabIssueNote,
  getGitLabIssue,
  getGitLabIssueNote,
  gitLabInstanceKey,
  GitLabApiError,
  listGitLabIssueNotes,
  listGitLabProjectIssues,
  updateGitLabIssue,
  type GitLabApiIssue,
  type GitLabApiUser,
} from "./api";
import {
  ensureGitLabBotUserId,
  refreshGitLabUserMappingsFromGroup,
  resolveGitLabUsersToOrf,
  resolveOrfUserToGitLabUserId,
} from "./identity";
import {
  findBoundTeamsForGitLabRepo,
  getGitLabRepoBinding,
  listBoundGitLabRepositoriesForInstance,
  listProjectGitLabRepositories,
  markGitLabRepositorySyncStatus,
  type BoundGitLabRepositoryIdentity,
} from "./repositories";
import {
  extractOrfNoteMarker,
  formatOutboundGitLabNoteBody,
  parseGitLabIssueWebhook,
  parseGitLabNoteWebhook,
  stripOrfNoteEnvelope,
  verifyGitLabInstanceOrigin,
} from "./webhookEvents";
import {
  ensureOutboundOrfAttachmentsUploadedToGitLab,
  rewriteOutboundMarkdownWithGitLabUploads,
} from "./uploads";

type ExternalLinkCommandPort = Pick<FeedbackExternalLinkCommands, "syncExternalLinks" | "publishExternalLinksChanged">
  & Partial<Pick<FeedbackExternalLinkCommands, "updateGitLabPipelineStatus">>;

type GitLabImportResult = {
  scanned: number;
  created: number;
  updated: number;
  unchanged: number;
  conflicts: number;
  notesSynced: number;
  truncated: boolean;
  errors: string[];
};

export type GitLabBidirectionalSyncService = {
  handleWebhook(input: {
    config: GitLabOrfChatConfig;
    headers?: Record<string, string | string[] | number | undefined>;
    payload: unknown;
  }): Promise<void>;
  importHistoricalIssues(
    teamId: string,
    options?: {
      projectId?: string;
      instanceKey?: string;
      gitlabProjectIds?: string[];
      expectedBindings?: readonly BoundGitLabRepositoryIdentity[];
      includeClosed?: boolean;
      includeNotes?: boolean;
      config?: GitLabOrfChatConfig;
    },
  ): Promise<GitLabImportResult>;
  runIncrementalCatchUp(configOverride?: GitLabOrfChatConfig): Promise<void>;
  resumeSyncForBoundRepositories(
    teamId: string,
    instanceKey: string,
    gitlabProjectIds: readonly string[],
  ): Promise<{ resumedCount: number }>;
  wakeOutbound(): void;
  drainOnce(configOverride?: GitLabOrfChatConfig): Promise<void>;
  start(): () => Promise<void>;
  readonly commands: GitLabSyncCommandPort;
};

function collectAssigneeCandidates(
  assignees: readonly GitLabApiUser[],
  userMap: ReadonlyMap<number, string | null>,
): Array<{ gitlabUserId: number; orfUserId: string }> {
  const candidates: Array<{ gitlabUserId: number; orfUserId: string }> = [];
  const seen = new Set<string>();
  for (const assignee of assignees) {
    const mapped = userMap.get(assignee.id);
    if (mapped && !seen.has(mapped)) {
      seen.add(mapped);
      candidates.push({ gitlabUserId: assignee.id, orfUserId: mapped });
    }
  }
  return candidates;
}

function selectPrimaryAssignee(
  assignees: readonly GitLabApiUser[],
  userMap: ReadonlyMap<number, string | null>,
): { primaryGitlabAssigneeId: number | null; primaryAssigneeUserId: string | null } {
  const [first] = collectAssigneeCandidates(assignees, userMap);
  if (first) {
    return { primaryGitlabAssigneeId: first.gitlabUserId, primaryAssigneeUserId: first.orfUserId };
  }
  return { primaryGitlabAssigneeId: null, primaryAssigneeUserId: null };
}

function sameAssigneeSet(left: readonly number[], right: readonly number[]) {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((id) => set.has(id));
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function createGitLabBidirectionalSyncService(input: {
  externalLinks: ExternalLinkCommandPort;
  gitlabSync: GitLabSyncCommandPort;
  log?: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
  fetchImpl?: typeof fetch;
}): GitLabBidirectionalSyncService {
  const { externalLinks, gitlabSync, log, fetchImpl } = input;
  let draining = false;
  let drainRequested = false;
  let catchUpRunning = false;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let catchUpTimer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;

  async function ingestCodeLinks(
    config: GitLabOrfChatConfig,
    headers: Record<string, string | string[] | number | undefined> | undefined,
    payload: unknown,
  ) {
    const instanceKey = gitLabInstanceKey(config);
    if (!instanceKey) return;
    const event = parseGitLabWebhookEvent({ headers, payload });
    if (!event) return;
    // R3-P0-01: pass exact project path so root, sibling, and nested sub-path instances never collide.
    if (!verifyGitLabInstanceOrigin(headers, event.project.url, instanceKey, event.project.path)) return;

    if (event.eventType === "pipeline") {
      const pipeline = gitLabPipelineIssueEvent(event.objectKind, payload, instanceKey);
      const update = externalLinks.updateGitLabPipelineStatus;
      if (!pipeline || !update) return;
      const boundTeams = await findBoundTeamsForGitLabRepo(instanceKey, pipeline.repoExternalId);
      await Promise.all(boundTeams.map(async ({ teamId }) => {
        const updated = await update({ teamId, ...pipeline });
        for (const row of updated) {
          await externalLinks.publishExternalLinksChanged(row.teamId, {
            feedbackId: row.feedbackId,
            affectsProjects: false,
          });
        }
      }));
      return;
    }

    const events = gitLabIssueEvents(event, instanceKey);
    if (!events.length) return;

    const boundTeams = await findBoundTeamsForGitLabRepo(instanceKey, event.project.id);
    if (!boundTeams.length) return;

    // R6-P2-02: re-verify repo binding batch (`projectId` + `createdAt`) inside `tx.db` (`FOR SHARE`) before writing code links!
    await Promise.all(boundTeams.map(async ({ teamId, projectId, createdAt }) => {
      const botUserId = await ensureGitLabBotUserId(teamId, config);
      const changed = await withDrizzleAndPgTransaction(async (tx) => {
        const liveBinding = await getGitLabRepoBinding(teamId, instanceKey, event.project.id, tx.db);
        const sameBatch = Boolean(
          liveBinding &&
          liveBinding.projectId === projectId &&
          (liveBinding.createdAt === createdAt ||
            (Number.isFinite(Date.parse(liveBinding.createdAt)) && Date.parse(liveBinding.createdAt) === Date.parse(createdAt))),
        );
        if (!sameBatch) return false;
        return externalLinks.syncExternalLinks(tx.token, {
          teamId,
          instanceKey,
          repoExternalId: event.project.id,
          repoPath: event.project.path,
          events,
          botUserId,
        });
      });
      if (changed) {
        await externalLinks.publishExternalLinksChanged(teamId, { affectsProjects: events.some((item) => item.linkKind === "merge_request") });
      }
    }));
  }

  // R3-P1-04 & R4-P2-01: distinguish `authoritative=false` (bulk list scans) vs `authoritative=true` (fresh single-issue GET)
  // and bind writes to exact `(expectedProjectId, expectedBindingCreatedAt)`.
  async function ingestApiIssue(
    teamId: string,
    projectId: string,
    instanceKey: string,
    repoPath: string,
    botUserId: string,
    issue: GitLabApiIssue,
    userMap: ReadonlyMap<number, string | null>,
    options: {
      suppressNotifications: boolean;
      authoritative: boolean;
      expectedProjectId?: string;
      expectedBindingCreatedAt?: string;
      expectedRemoteStateRevision?: number;
    },
  ) {
    const assigneeCandidates = collectAssigneeCandidates(issue.assignees, userMap);
    const { primaryGitlabAssigneeId, primaryAssigneeUserId } = selectPrimaryAssignee(issue.assignees, userMap);
    const authorUserId = issue.author ? userMap.get(issue.author.id) ?? null : null;
    const closedByUserId = issue.closedBy ? userMap.get(issue.closedBy.id) ?? null : null;

    return gitlabSync.upsertInboundGitLabIssue({
      teamId,
      projectId,
      expectedProjectId: options.expectedProjectId ?? projectId,
      expectedBindingCreatedAt: options.expectedBindingCreatedAt,
      instanceKey,
      gitlabProjectId: issue.projectId,
      gitlabProjectPath: repoPath,
      issueIid: issue.iid,
      gitlabIssueId: issue.id,
      webUrl: issue.webUrl,
      title: issue.title,
      description: issue.description,
      state: issue.state,
      externalAuthorId: issue.author?.id ?? null,
      externalAuthorName: issue.author?.name || issue.author?.username || "GitLab 用户",
      externalAuthorKnown: Boolean(issue.author),
      authorUserId,
      actorUserId: issue.state === "closed" ? closedByUserId : null,
      closedByUserId,
      closedAt: issue.closedAt,
      botUserId,
      externalAssigneeIds: issue.assignees.map((item) => item.id),
      primaryGitlabAssigneeId,
      primaryAssigneeUserId,
      assigneeCandidates,
      labels: issue.labels,
      milestoneTitle: issue.milestoneTitle,
      milestoneTitleProvided: true,
      externalUpdatedAt: issue.updatedAt,
      authoritative: options.authoritative,
      ...(options.expectedRemoteStateRevision !== undefined
        ? { expectedRemoteStateRevision: options.expectedRemoteStateRevision }
        : {}),
      suppressNotifications: options.suppressNotifications,
    });
  }

  async function refreshIssueAuthoritativelyForTeams(
    config: GitLabOrfChatConfig,
    instanceKey: string,
    projectIdNum: string,
    projectPath: string,
    issueIid: number,
    teamsToRefresh: ReadonlyArray<{
      teamId: string;
      projectId: string;
      createdAt?: string;
      expectedRemoteStateRevision?: number;
      rateLimitedUntil?: string | null;
      /** Minimum known remote updated_at from triggering webhook so lagging GETs never overwrite newer initial facts (R24-P1-03). */
      minExternalUpdatedAt?: string | null;
    }>,
    suppressNotifications = false,
    staleSkippedTeamIds?: Set<string>,
  ) {
    type PendingTeam = {
      index: number;
      teamId: string;
      projectId: string;
      createdAt?: string;
      expectedRemoteStateRevision?: number;
      rateLimitedUntil?: string | null;
      minExternalUpdatedAt?: string | null;
    };
    const isRateLimitActive = (iso: string | null | undefined, nowMs: number) => {
      const rlMs = iso ? Date.parse(iso) : NaN;
      return Number.isFinite(rlMs) && rlMs > nowMs;
    };
    let pending: PendingTeam[] = teamsToRefresh.map((item, index) => ({ ...item, index }));
    const results: Array<Awaited<ReturnType<typeof ingestApiIssue>> | undefined> = new Array(teamsToRefresh.length);

    for (let attempt = 0; attempt < 2 && pending.length > 0; attempt += 1) {
      // R10-P1-03, R23-P2-02, R24-P2-04 & R25-P2-01: ALWAYS inspect live DB anchor BEFORE EVERY GET
      // (both 1st instant GET and 2nd revision-mismatch GET!) so any concurrent HTTP 429 blocks GET cleanly!
      const checkNowMs = Date.now();
      const refreshedPending = await Promise.all(pending.map(async (team) => {
        const anchor = await gitlabSync.getGitLabIssueSyncAnchor(team.teamId, instanceKey, projectIdNum, issueIid);
        const liveRateLimitedUntil = anchor.exists
          ? (anchor.rateLimitedUntil ?? team.rateLimitedUntil ?? null)
          : (team.rateLimitedUntil ?? null);
        return {
          ...team,
          expectedRemoteStateRevision:
            team.expectedRemoteStateRevision !== undefined
              ? team.expectedRemoteStateRevision
              : (anchor.exists ? anchor.remoteStateRevision : -1),
          rateLimitedUntil: liveRateLimitedUntil,
        };
      }));
      pending = refreshedPending.filter((team) => !isRateLimitActive(team.rateLimitedUntil, checkNowMs));
      if (pending.length === 0) break;

      let authoritative: GitLabApiIssue;
      try {
        authoritative = await getGitLabIssue(
          config,
          { projectId: projectIdNum, issueIid },
          { fetchImpl },
        );
      } catch (error) {
        if (error instanceof GitLabApiError && error.status === 429) {
          // R23-P2-02 & R24-P2-04: persist HTTP 429 Retry-After window back onto every affected issue & log persistence failures!
          await Promise.all(pending.map((team) =>
            gitlabSync.recordGitLabIssueRateLimit({
              teamId: team.teamId,
              instanceKey,
              gitlabProjectId: projectIdNum,
              issueIid,
              retryAfterMs: error.retryAfterMs,
              error: error.message,
            }).catch((rlErr) => {
              log?.warn({ err: rlErr, teamId: team.teamId, projectId: projectIdNum, issueIid }, "Failed to persist GitLab HTTP 429 rate-limit deadline after instant GET");
            }),
          ));
        }
        throw error;
      }
      if (authoritative.confidential) {
        break;
      }
      const profiles: GitLabApiUser[] = [];
      if (authoritative.author) profiles.push(authoritative.author);
      if (authoritative.closedBy) profiles.push(authoritative.closedBy);
      profiles.push(...authoritative.assignees);

      const gotUpdatedMs = authoritative.updatedAt ? Date.parse(authoritative.updatedAt) : NaN;
      const nextPending: PendingTeam[] = [];
      await Promise.all(pending.map(async (team) => {
        // R24-P1-03: when hydrating a brand-new issue from an incomplete webhook carrying valid `T3`,
        // reject lagging GET snapshots (`T1 < T3`) or timestamp-less GETs instead of creating stale facts!
        const minMs = team.minExternalUpdatedAt ? Date.parse(team.minExternalUpdatedAt) : NaN;
        if (Number.isFinite(minMs) && (!Number.isFinite(gotUpdatedMs) || gotUpdatedMs < minMs)) {
          staleSkippedTeamIds?.add(team.teamId);
          return;
        }
        const [userMap, botUserId] = await Promise.all([
          resolveGitLabUsersToOrf(team.teamId, instanceKey, profiles),
          ensureGitLabBotUserId(team.teamId, config),
        ]);
        const outcome = await ingestApiIssue(
          team.teamId,
          team.projectId,
          instanceKey,
          projectPath,
          botUserId,
          authoritative,
          userMap,
          {
            suppressNotifications,
            authoritative: true,
            expectedProjectId: team.projectId,
            expectedBindingCreatedAt: team.createdAt,
            expectedRemoteStateRevision: team.expectedRemoteStateRevision,
          },
        );
        results[team.index] = outcome;
        if (outcome.action === "needsRefresh" && outcome.remoteStateRevision !== undefined) {
          if (!isRateLimitActive(outcome.rateLimitedUntil, Date.now())) {
            nextPending.push({
              ...team,
              expectedRemoteStateRevision: outcome.remoteStateRevision,
              rateLimitedUntil: outcome.rateLimitedUntil ?? null,
            });
          }
        }
      }));
      pending = nextPending;
    }

    return results.filter((item): item is NonNullable<typeof item> => Boolean(item));
  }

  async function ingestIssueWebhook(
    config: GitLabOrfChatConfig,
    headers: Record<string, string | string[] | number | undefined> | undefined,
    payload: unknown,
  ) {
    const instanceKey = gitLabInstanceKey(config);
    if (!instanceKey) return;
    const parsed = parseGitLabIssueWebhook({ headers, payload }, instanceKey);
    if (!parsed) return;

    const boundTeams = await findBoundTeamsForGitLabRepo(instanceKey, parsed.projectId);
    if (!boundTeams.length) return;

    const profiles: GitLabApiUser[] = [];
    if (parsed.author) profiles.push(parsed.author);
    if (parsed.actor) profiles.push(parsed.actor);
    profiles.push(...parsed.assignees);

    const teamsNeedingRefresh: Array<{
      teamId: string;
      projectId: string;
      createdAt: string;
      expectedRemoteStateRevision?: number;
      rateLimitedUntil?: string | null;
      minExternalUpdatedAt?: string | null;
    }> = [];

    let teamsForInbound = boundTeams;
    let newTeamsForIncompleteWebhook: typeof boundTeams = [];
    const webhookIncomplete =
      !parsed.updatedAt || !parsed.titleProvided || !parsed.descriptionProvided || !parsed.assigneesProvided;
    if (webhookIncomplete && config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
      // R11-P2-01, R12-P2-03, R23-P1-04 & R23-P2-05: capture ALL team anchors first, persist `pendingRefreshFields`
      // for existing teams BEFORE issuing ANY remote GET, and hydrate brand-new issues from authoritative GET first
      // whenever timestamp, title, description, or assignee details are missing/incomplete!
      const anchors = await Promise.all(
        boundTeams.map(async (team) => ({
          team,
          anchor: await gitlabSync.getGitLabIssueSyncAnchor(team.teamId, instanceKey, parsed.projectId, parsed.issueIid),
        })),
      );
      teamsForInbound = anchors.filter((item) => item.anchor.exists).map((item) => item.team);
      newTeamsForIncompleteWebhook = anchors.filter((item) => !item.anchor.exists).map((item) => item.team);
    }

    const applyWebhookForTeam = async (
      { teamId, projectId, createdAt }: (typeof boundTeams)[number],
      initialRateLimitedUntil?: string | null,
    ) => {
      const [userMap, botUserId] = await Promise.all([
        resolveGitLabUsersToOrf(teamId, instanceKey, profiles),
        ensureGitLabBotUserId(teamId, config),
      ]);
      const assigneeCandidates = collectAssigneeCandidates(parsed.assignees, userMap);
      const { primaryGitlabAssigneeId, primaryAssigneeUserId } = selectPrimaryAssignee(parsed.assignees, userMap);
      const authorUserId = parsed.author ? userMap.get(parsed.author.id) ?? null : null;
      const actorUserId = parsed.actor ? userMap.get(parsed.actor.id) ?? null : null;
      const externalAuthorName = parsed.authorKnown
        ? (parsed.author?.name || parsed.author?.username || "GitLab 用户")
        : "";

      const outcome = await gitlabSync.upsertInboundGitLabIssue({
        teamId,
        projectId,
        expectedProjectId: projectId,
        expectedBindingCreatedAt: createdAt,
        instanceKey,
        gitlabProjectId: parsed.projectId,
        gitlabProjectPath: parsed.projectPath,
        issueIid: parsed.issueIid,
        gitlabIssueId: parsed.gitlabIssueId,
        webUrl: parsed.webUrl,
        title: parsed.title,
        description: parsed.description,
        descriptionProvided: parsed.descriptionProvided,
        state: parsed.state,
        externalAuthorId: parsed.author?.id ?? null,
        externalAuthorName,
        externalAuthorKnown: parsed.authorKnown,
        authorUserId,
        actorUserId,
        closedByUserId: parsed.action === "close" ? actorUserId : null,
        closedAt: parsed.closedAt,
        botUserId,
        externalAssigneeIds: parsed.assignees.map((item) => item.id),
        assigneesProvided: parsed.assigneesProvided,
        primaryGitlabAssigneeId,
        primaryAssigneeUserId,
        assigneeCandidates,
        labels: parsed.labels,
        milestoneTitle: "",
        milestoneTitleProvided: false,
        externalUpdatedAt: parsed.updatedAt,
        authoritative: false,
        ...(initialRateLimitedUntil ? { initialRateLimitedUntil } : {}),
      });

      if (outcome.action === "needsRefresh") {
        teamsNeedingRefresh.push({
          teamId,
          projectId,
          createdAt,
          expectedRemoteStateRevision: outcome.remoteStateRevision,
          rateLimitedUntil: outcome.rateLimitedUntil ?? null,
        });
      }
    };

    await Promise.all(teamsForInbound.map((team) => applyWebhookForTeam(team)));
    for (const team of newTeamsForIncompleteWebhook) {
      teamsNeedingRefresh.push({
        teamId: team.teamId,
        projectId: team.projectId,
        createdAt: team.createdAt,
        expectedRemoteStateRevision: -1,
        rateLimitedUntil: null,
        minExternalUpdatedAt: parsed.updatedAt,
      });
    }

    if (teamsNeedingRefresh.length > 0 && config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
      const staleSkippedTeamIds = new Set<string>();
      try {
        await refreshIssueAuthoritativelyForTeams(
          config,
          instanceKey,
          parsed.projectId,
          parsed.projectPath,
          parsed.issueIid,
          teamsNeedingRefresh,
          false,
          staleSkippedTeamIds,
        );
        // R24-P1-03: if authoritative GET returned a lagging (T1 < T3) or timestamp-less snapshot for a new
        // incomplete webhook, fall back to creating from the webhook's confirmed T3 facts + pendingRefreshFields!
        if (staleSkippedTeamIds.size > 0) {
          const fallbackTeams = newTeamsForIncompleteWebhook.filter((team) => staleSkippedTeamIds.has(team.teamId));
          await Promise.all(fallbackTeams.map((team) => applyWebhookForTeam(team)));
        }
      } catch (error) {
        log?.warn({ err: error, projectId: parsed.projectId, issueIid: parsed.issueIid }, "Authoritative refresh failed after ambiguous or incomplete webhook; preserving existing state");
        if (newTeamsForIncompleteWebhook.length > 0) {
          // R24-P2-04: pass 429 rate-limit deadline atomically into fallback creation so Worker cannot claim prematurely!
          const fallbackRateLimitedUntil =
            error instanceof GitLabApiError && error.status === 429
              ? new Date(
                  Date.now() +
                    Math.min(
                      24 * 60 * 60 * 1000,
                      Math.max(1_000, typeof error.retryAfterMs === "number" && Number.isFinite(error.retryAfterMs) ? error.retryAfterMs : 5_000),
                    ),
                ).toISOString()
              : null;
          await Promise.all(newTeamsForIncompleteWebhook.map((team) => applyWebhookForTeam(team, fallbackRateLimitedUntil)));
        }
      }
    }
  }

  async function ingestNoteWebhook(
    config: GitLabOrfChatConfig,
    headers: Record<string, string | string[] | number | undefined> | undefined,
    payload: unknown,
  ) {
    const instanceKey = gitLabInstanceKey(config);
    if (!instanceKey) return;
    const parsed = parseGitLabNoteWebhook({ headers, payload }, instanceKey);
    if (!parsed) return;

    const boundTeams = await findBoundTeamsForGitLabRepo(instanceKey, parsed.projectId);
    if (!boundTeams.length) return;

    const matchedLocalNoteId = extractOrfNoteMarker(parsed.body);
    const cleanBody = matchedLocalNoteId ? stripOrfNoteEnvelope(parsed.body) : parsed.body;
    let parentIssuePromise: Promise<GitLabApiIssue> | null = null;
    const loadParentIssue = () => {
      parentIssuePromise ??= getGitLabIssue(
        config,
        { projectId: parsed.projectId, issueIid: parsed.issueIid },
        { fetchImpl },
      );
      return parentIssuePromise;
    };

    const teamsNeedingNoteRefresh: Array<{ teamId: string; projectId: string; createdAt: string }> = [];

    await Promise.all(boundTeams.map(async ({ teamId, projectId, createdAt }) => {
      const anchor = await gitlabSync.getGitLabIssueSyncAnchor(teamId, instanceKey, parsed.projectId, parsed.issueIid);
      if (!anchor.exists) {
        if (!config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
          throw new Error("Parent GitLab issue not synced and access token unavailable to hydrate it");
        }
        const parentIssue = await loadParentIssue();
        if (parentIssue.confidential) return;
        const parentProfiles: GitLabApiUser[] = [];
        if (parentIssue.author) parentProfiles.push(parentIssue.author);
        if (parentIssue.closedBy) parentProfiles.push(parentIssue.closedBy);
        parentProfiles.push(...parentIssue.assignees);
        const [parentUserMap, botUserId] = await Promise.all([
          resolveGitLabUsersToOrf(teamId, instanceKey, parentProfiles),
          ensureGitLabBotUserId(teamId, config),
        ]);
        const parentOutcome = await ingestApiIssue(teamId, projectId, instanceKey, parsed.projectPath, botUserId, parentIssue, parentUserMap, {
          suppressNotifications: false,
          authoritative: true,
          expectedProjectId: projectId,
          expectedBindingCreatedAt: createdAt,
          expectedRemoteStateRevision: -1,
        });
        if (parentOutcome.action === "abortedUnbound") return;
        if (parentOutcome.action === "needsRefresh") {
          await refreshIssueAuthoritativelyForTeams(
            config,
            instanceKey,
            parsed.projectId,
            parsed.projectPath,
            parsed.issueIid,
            [{
              teamId,
              projectId,
              createdAt,
              expectedRemoteStateRevision: parentOutcome.remoteStateRevision,
            }],
          );
        }
      }

      const userMap = parsed.author
        ? await resolveGitLabUsersToOrf(teamId, instanceKey, [parsed.author])
        : new Map<number, string | null>();
      const noteOutcome = await gitlabSync.upsertInboundGitLabNote({
        teamId,
        expectedProjectId: projectId,
        expectedBindingCreatedAt: createdAt,
        instanceKey,
        gitlabProjectId: parsed.projectId,
        issueIid: parsed.issueIid,
        gitlabNoteId: parsed.noteId,
        matchedLocalNoteId,
        authorUserId: parsed.author ? userMap.get(parsed.author.id) ?? null : null,
        gitlabAuthorId: parsed.author?.id ?? null,
        authorName: parsed.author?.name || parsed.author?.username || "GitLab 用户",
        body: cleanBody,
        externalCreatedAt: parsed.createdAt,
        externalUpdatedAt: parsed.updatedAt,
        allowEditMatchedBody: parsed.action === "update",
        authoritative: false,
      });
      if (noteOutcome?.needsRefresh) {
        teamsNeedingNoteRefresh.push({ teamId, projectId, createdAt });
      }
    }));

    if (teamsNeedingNoteRefresh.length > 0 && config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
      try {
        const freshNote = await getGitLabIssueNote(
          config,
          { projectId: parsed.projectId, issueIid: parsed.issueIid, noteId: parsed.noteId },
          { fetchImpl },
        );
        if (freshNote && !freshNote.system && !freshNote.internal) {
          const freshMatchedId = extractOrfNoteMarker(freshNote.body);
          const freshCleanBody = freshMatchedId ? stripOrfNoteEnvelope(freshNote.body) : freshNote.body;
          await Promise.all(teamsNeedingNoteRefresh.map(async ({ teamId, projectId, createdAt }) => {
            const freshUserMap = freshNote.author
              ? await resolveGitLabUsersToOrf(teamId, instanceKey, [freshNote.author])
              : new Map<number, string | null>();
            await gitlabSync.upsertInboundGitLabNote({
              teamId,
              expectedProjectId: projectId,
              expectedBindingCreatedAt: createdAt,
              instanceKey,
              gitlabProjectId: parsed.projectId,
              issueIid: parsed.issueIid,
              gitlabNoteId: freshNote.id,
              matchedLocalNoteId: freshMatchedId,
              authorUserId: freshNote.author ? freshUserMap.get(freshNote.author.id) ?? null : null,
              gitlabAuthorId: freshNote.author?.id ?? null,
              authorName: freshNote.author?.name || freshNote.author?.username || "GitLab 用户",
              body: freshCleanBody,
              externalCreatedAt: freshNote.createdAt,
              externalUpdatedAt: freshNote.updatedAt,
              allowEditMatchedBody: true,
              authoritative: true,
              suppressNotifications: false,
            });
          }));
        }
      } catch (error) {
        log?.warn({ err: error, projectId: parsed.projectId, issueIid: parsed.issueIid, noteId: parsed.noteId }, "Authoritative note refresh failed after ambiguous webhook timestamp; preserving existing note");
      }
    }
  }

  // R2-P1-08 + R3-P1-06 + R4-P1-04 + R4-P2-01:
  // Bulk note lists are non-authoritative (`authoritative: false`); tied/missing timestamps trigger single-note GET;
  // any verification error preserves local note AND sets `incomplete=true` so watermark NEVER advances!
  async function syncNotesForIssue(
    config: GitLabOrfChatConfig,
    teamId: string,
    expectedProjectId: string,
    expectedBindingCreatedAt: string,
    instanceKey: string,
    gitlabProjectId: string,
    issueIid: number,
    fallbackUserMap: ReadonlyMap<number, string | null>,
    suppressNotifications = false,
  ): Promise<{ syncedCount: number; truncated: boolean; incomplete: boolean }> {
    const beforeScan = await gitlabSync.listSyncedGitLabNotesBeforeScan({
      teamId,
      instanceKey,
      gitlabProjectId,
      issueIid,
    });

    const { items: notes, truncated } = await listGitLabIssueNotes(
      config,
      { projectId: gitlabProjectId, issueIid, sort: "asc", perPage: 100 },
      { fetchImpl },
    );
    const nonSystemNotes = notes.filter((note) => !note.system && !note.internal);
    const noteAuthors = nonSystemNotes.map((n) => n.author).filter((u): u is GitLabApiUser => Boolean(u));
    const noteUserMap = noteAuthors.length
      ? await resolveGitLabUsersToOrf(teamId, instanceKey, noteAuthors)
      : fallbackUserMap;

    const beforeScanByGitLabId = new Map(beforeScan.map((candidate) => [candidate.gitlabNoteId, candidate]));
    const confirmedDeleted: SyncedGitLabNoteCandidate[] = [];
    const confirmedDeletedIds = new Set<number>();
    let syncedCount = 0;
    let incomplete = truncated;
    for (const note of nonSystemNotes) {
      const matchedLocalNoteId = extractOrfNoteMarker(note.body);
      const cleanBody = matchedLocalNoteId ? stripOrfNoteEnvelope(note.body) : note.body;
      const noteOutcome = await gitlabSync.upsertInboundGitLabNote({
        teamId,
        expectedProjectId,
        expectedBindingCreatedAt,
        instanceKey,
        gitlabProjectId,
        issueIid,
        gitlabNoteId: note.id,
        matchedLocalNoteId,
        authorUserId: note.author ? noteUserMap.get(note.author.id) ?? null : null,
        gitlabAuthorId: note.author?.id ?? null,
        authorName: note.author?.name || note.author?.username || "GitLab 用户",
        body: cleanBody,
        externalCreatedAt: note.createdAt,
        externalUpdatedAt: note.updatedAt,
        allowEditMatchedBody: true,
        authoritative: false,
        suppressNotifications,
      });
      if (noteOutcome?.needsRefresh) {
        try {
          const freshNote = await getGitLabIssueNote(
            config,
            { projectId: gitlabProjectId, issueIid, noteId: note.id },
            { fetchImpl },
          );
          if (freshNote === null) {
            // R5-P2-02: authoritative 404 during ambiguity refresh confirms remote deletion!
            const candidate = beforeScanByGitLabId.get(note.id);
            if (candidate) {
              if (!confirmedDeletedIds.has(candidate.gitlabNoteId)) {
                confirmedDeletedIds.add(candidate.gitlabNoteId);
                confirmedDeleted.push(candidate);
              }
            } else {
              incomplete = true;
            }
          } else if (!freshNote.system && !freshNote.internal) {
            const freshMatchedId = extractOrfNoteMarker(freshNote.body);
            const freshCleanBody = freshMatchedId ? stripOrfNoteEnvelope(freshNote.body) : freshNote.body;
            const freshUserMap = freshNote.author
              ? await resolveGitLabUsersToOrf(teamId, instanceKey, [freshNote.author])
              : noteUserMap;
            const refreshedOutcome = await gitlabSync.upsertInboundGitLabNote({
              teamId,
              expectedProjectId,
              expectedBindingCreatedAt,
              instanceKey,
              gitlabProjectId,
              issueIid,
              gitlabNoteId: freshNote.id,
              matchedLocalNoteId: freshMatchedId,
              authorUserId: freshNote.author ? freshUserMap.get(freshNote.author.id) ?? null : null,
              gitlabAuthorId: freshNote.author?.id ?? null,
              authorName: freshNote.author?.name || freshNote.author?.username || "GitLab 用户",
              body: freshCleanBody,
              externalCreatedAt: freshNote.createdAt,
              externalUpdatedAt: freshNote.updatedAt,
              allowEditMatchedBody: true,
              authoritative: true,
              suppressNotifications,
            });
            if (refreshedOutcome?.changed) syncedCount += 1;
          }
        } catch (refreshError) {
          incomplete = true;
          log?.warn({ err: refreshError, issueIid, noteId: note.id }, "GitLab single-note authoritative refresh failed; retaining local note and holding watermark");
        }
      } else if (noteOutcome?.changed) {
        syncedCount += 1;
      }
    }

    if (!truncated && beforeScan.length > 0) {
      const presentIds = new Set(nonSystemNotes.map((note) => note.id));
      const missingCandidates = beforeScan.filter((candidate) => !presentIds.has(candidate.gitlabNoteId));
      for (const candidate of missingCandidates) {
        try {
          const remoteCheck = await getGitLabIssueNote(
            config,
            { projectId: gitlabProjectId, issueIid, noteId: candidate.gitlabNoteId },
            { fetchImpl },
          );
          if (remoteCheck === null && !confirmedDeletedIds.has(candidate.gitlabNoteId)) {
            confirmedDeletedIds.add(candidate.gitlabNoteId);
            confirmedDeleted.push(candidate);
          }
        } catch (checkError) {
          // R3-P1-06: preserve local note AND signal `incomplete=true` so watermark does NOT advance!
          incomplete = true;
          log?.warn({ err: checkError, issueIid, noteId: candidate.gitlabNoteId }, "GitLab note deletion verification failed; retaining note and holding watermark");
        }
      }
    }

    if (confirmedDeleted.length > 0) {
      const reconciled = await gitlabSync.reconcileGitLabNotesForIssue({
        teamId,
        expectedProjectId,
        expectedBindingCreatedAt,
        instanceKey,
        gitlabProjectId,
        issueIid,
        confirmedDeletedNotes: confirmedDeleted,
      });
      // R6-P2-01: if any confirmed-404 note still exists with a newer updatedAt, hold watermark so next cycle re-reconciles it!
      if (reconciled.remainingUnreconciledCount > 0) {
        incomplete = true;
      }
    }
    return { syncedCount, truncated, incomplete };
  }

  async function syncOutboundIssue(config: GitLabOrfChatConfig, claimed: ClaimedOutboundGitLabIssue) {
    let putOutcome: OutboundGitLabPutOutcome = "not_attempted";
    let putCommittedUpdatedAt: string | null = null;
    let putPermanentError = false;
    let putRateLimited = false;
    let putRetryAfterMs: number | undefined;
    let putRejectionError: string | null = null;
    let attemptedFields: FeedbackGitLabSyncField[] = [];
    let attemptedValues: FeedbackGitLabAttemptedValues = {};
    let bindingProjectId: string | null = null;
    let bindingCreatedAt: string | null = null;
    let mappingError: string | null = null;
    let mappingFailedUserId: string | null = null;
    try {
      const currentInstanceKey = gitLabInstanceKey(config);
      if (!currentInstanceKey || claimed.instanceKey !== currentInstanceKey) {
        await gitlabSync.completeOutboundGitLabIssueSync(claimed.feedbackId, {
          leaseToken: claimed.leaseToken,
          claimedRevision: claimed.claimedRevision,
          error: "GitLab 实例配置已变更，已暂停向旧实例写回",
          permanentError: true,
          issueWidePermanentError: true,
          putOutcome: "not_attempted",
        });
        return "ok" as const;
      }
      const binding = await getGitLabRepoBinding(claimed.teamId, claimed.instanceKey, claimed.gitlabProjectId);
      if (!binding) {
        await gitlabSync.completeOutboundGitLabIssueSync(claimed.feedbackId, {
          leaseToken: claimed.leaseToken,
          claimedRevision: claimed.claimedRevision,
          error: UNBOUND_REPO_SYNC_ERROR,
          permanentError: true,
          issueWidePermanentError: true,
          putOutcome: "not_attempted",
        });
        return "unbound" as const;
      }
      bindingProjectId = binding.projectId;
      bindingCreatedAt = binding.createdAt;

      // Service layer ONLY reads remote state and decides which dirty fields need PUT (with at most one
      // fresh re-read on same-timestamp assignee ambiguity). Final field reconciliation and durable
      // pendingRefresh scheduling happen ONCE inside `completeOutboundGitLabIssueSync` against live locked rows.
      let remote!: GitLabApiIssue;
      let remoteUserMap!: Map<number, string | null>;
      let remotePrimaryAssignee: string | null = null;
      let remotePrimaryGitLabId: number | null = null;
      let putPayload: {
        title?: string;
        description?: string;
        assigneeIds?: number[];
        stateEvent?: "close" | "reopen";
      } = {};
      let pushedValues: FeedbackGitLabAttemptedValues = {};
      let advancedBase: FeedbackGitLabAdvancedBase = {};
      let pushedFields: FeedbackGitLabSyncField[] = [];
      const prevInFlight = claimed.previousInFlightValues;
      const pausedFieldsSet = new Set(claimed.pausedFields ?? []);
      let reverifiedAtAssigneesRevision: number | undefined;
      let reverifiedAtRemoteStateRevision: number | undefined;
      let reverifiedPendingRefreshFields: FeedbackGitLabSyncField[] | undefined;
      let verifiedRemoteStateRevision: number | undefined;
      let verifiedExternalAssigneesRevision: number | undefined;

      for (let attempt = 0; attempt < 2; attempt += 1) {
        // R25-P2-01: enforce live HTTP 429 rate-limit deadline before BOTH initial Worker GET and
        // `reverifyRemoteAssignees` 2nd GET, atomically releasing the lease if rate-limited!
        const rateCheck = await gitlabSync.checkOutboundIssueRateLimitBeforeGet(claimed.feedbackId, claimed.leaseToken);
        if (!rateCheck.allowed) {
          return "ok" as const;
        }
        remote = await getGitLabIssue(
          config,
          { projectId: claimed.gitlabProjectId, issueIid: claimed.issueIid },
          { fetchImpl },
        );
        if (remote.confidential) {
          await gitlabSync.completeOutboundGitLabIssueSync(claimed.feedbackId, {
            leaseToken: claimed.leaseToken,
            claimedRevision: claimed.claimedRevision,
            expectedProjectId: binding.projectId,
            expectedBindingCreatedAt: binding.createdAt,
            error: "GitLab 远端问题已设为机密（Confidential），为防止泄密已暂停同步",
            permanentError: true,
            issueWidePermanentError: true,
            putOutcome: "not_attempted",
          });
          return "ok" as const;
        }

        let effectiveLocalDescription = claimed.localDescription;
        if (claimed.dirtyFields.includes("description") && claimed.rawLocalDescription) {
          try {
            const uploadedMap = await ensureOutboundOrfAttachmentsUploadedToGitLab({
              config,
              teamId: claimed.teamId,
              instanceKey: claimed.instanceKey,
              gitlabProjectId: claimed.gitlabProjectId,
              markdown: claimed.rawLocalDescription,
              fetchImpl,
            });
            if (uploadedMap.size > 0) {
              effectiveLocalDescription = normalizeDescriptionForGitLab(claimed.rawLocalDescription, uploadedMap);
            }
          } catch (uploadErr) {
            log?.warn(
              { err: uploadErr, feedbackId: claimed.feedbackId, issueIid: claimed.issueIid },
              "Failed to upload ORF description attachments to GitLab; falling back to stripped markdown",
            );
          }
        }

        remoteUserMap = await resolveGitLabUsersToOrf(claimed.teamId, claimed.instanceKey, remote.assignees);
        const selectedRemote = selectPrimaryAssignee(remote.assignees, remoteUserMap);
        remotePrimaryAssignee = selectedRemote.primaryAssigneeUserId;
        remotePrimaryGitLabId = selectedRemote.primaryGitlabAssigneeId;
        const normalizedRemoteTitle = normalizeGitLabIssueTitle(remote.title);
        const normalizedLocalTitle = normalizeGitLabIssueTitle(claimed.localTitle);
        const normalizedBaseTitle = normalizeGitLabIssueTitle(claimed.baseTitle);
        const normalizedRemoteDescription = normalizeDescriptionForGitLab(remote.description);

        putPayload = {};
        pushedValues = {};
        advancedBase = {};
        pushedFields = [];
        mappingError = null;
        mappingFailedUserId = null;

        for (const field of claimed.dirtyFields) {
          // R11-P1-04: never auto-push a field that has entered per-field manual pause.
          if (pausedFieldsSet.has(field)) continue;
          if (field === "title") {
            // R10-P1-02 & R23-P2-04: normalize titles identically to completion so `" A "` vs `"A"` never spins!
            const hasPrevAttempt = prevInFlight?.title !== undefined;
            const prevTitleAttempt = hasPrevAttempt ? normalizeGitLabIssueTitle(prevInFlight.title!) : undefined;
            const matchedPrevInFlight = hasPrevAttempt && normalizedRemoteTitle === prevTitleAttempt;
            const canPush = matchedPrevInFlight || (!hasPrevAttempt && normalizedRemoteTitle === normalizedBaseTitle);
            if (normalizedRemoteTitle !== normalizedLocalTitle && canPush) {
              if (matchedPrevInFlight && normalizedRemoteTitle !== normalizedBaseTitle) {
                advancedBase.title = normalizedRemoteTitle;
              }
              putPayload.title = normalizedLocalTitle;
              pushedValues.title = normalizedLocalTitle;
              pushedFields.push("title");
            }
          } else if (field === "description") {
            const hasPrevAttempt = prevInFlight?.description !== undefined;
            const matchedPrevInFlight = hasPrevAttempt && normalizedRemoteDescription === prevInFlight.description;
            const canPush = matchedPrevInFlight || (!hasPrevAttempt && normalizedRemoteDescription === claimed.baseDescription);
            if (normalizedRemoteDescription !== effectiveLocalDescription && canPush) {
              if (matchedPrevInFlight && normalizedRemoteDescription !== claimed.baseDescription) {
                advancedBase.description = normalizedRemoteDescription;
              }
              putPayload.description = effectiveLocalDescription;
              pushedValues.description = effectiveLocalDescription;
              pushedFields.push("description");
            }
          } else if (field === "state") {
            const hasPrevAttempt = prevInFlight?.state !== undefined;
            const matchedPrevInFlight = hasPrevAttempt && remote.state === prevInFlight.state;
            const canPush = matchedPrevInFlight || (!hasPrevAttempt && remote.state === claimed.baseState);
            if (remote.state !== claimed.localState && canPush) {
              if (matchedPrevInFlight && remote.state !== claimed.baseState) {
                advancedBase.state = remote.state;
              }
              putPayload.stateEvent = claimed.localState === "closed" ? "close" : "reopen";
              pushedValues.state = claimed.localState;
              pushedFields.push("state");
            }
          } else if (field === "assignee") {
            const hasPrevAttempt = Boolean(prevInFlight && "assigneeUserId" in prevInFlight);
            const matchedPrevInFlight = hasPrevAttempt && remotePrimaryAssignee === prevInFlight!.assigneeUserId;
            const canPush = matchedPrevInFlight || (!hasPrevAttempt && remotePrimaryAssignee === claimed.baseAssigneeUserId);
            if (remotePrimaryAssignee !== claimed.localAssigneeUserId && canPush) {
              let targetGitLabUserId: number | null = null;
              if (claimed.localAssigneeUserId) {
                targetGitLabUserId = await resolveOrfUserToGitLabUserId(
                  claimed.teamId,
                  claimed.instanceKey,
                  claimed.localAssigneeUserId,
                  config,
                );
                if (!targetGitLabUserId) {
                  mappingError = "负责人尚未绑定 GitLab 账号，请在「系统设置 → GitLab 集成 → 成员身份映射」绑定后点击重试";
                  mappingFailedUserId = claimed.localAssigneeUserId;
                  continue;
                }
              }
              const remoteIds = remote.assignees.map((item) => item.id);
              const replaceId = remotePrimaryGitLabId ?? claimed.primaryGitlabAssigneeId;
              const preserved = replaceId ? remoteIds.filter((id) => id !== replaceId) : remoteIds;
              const nextIds = targetGitLabUserId
                ? Array.from(new Set([targetGitLabUserId, ...preserved]))
                : preserved;
              if (!sameAssigneeSet(remoteIds, nextIds)) {
                // R20-P2-01: advance ORF assignee base and GitLab primary assignee ID as an atomic pair!
                if (
                  remotePrimaryAssignee !== claimed.baseAssigneeUserId ||
                  remotePrimaryGitLabId !== claimed.primaryGitlabAssigneeId
                ) {
                  advancedBase.assigneeUserId = remotePrimaryAssignee;
                  advancedBase.primaryGitlabAssigneeId = remotePrimaryGitLabId;
                }
                putPayload.assigneeIds = nextIds;
                pushedValues.assigneeUserId = claimed.localAssigneeUserId;
                pushedFields.push("assignee");
              }
            }
          }
        }

        if (pushedFields.length === 0) break;

        const preWrite = await gitlabSync.verifyOutboundIssueBeforeWrite({
          feedbackId: claimed.feedbackId,
          leaseToken: claimed.leaseToken,
          claimedRevision: claimed.claimedRevision,
          expectedProjectId: binding.projectId,
          expectedBindingCreatedAt: binding.createdAt,
          fieldsToPush: pushedFields,
          pushedValues,
          ...(Object.keys(advancedBase).length > 0 ? { advancedBase } : {}),
          observedRemoteValues: {
            title: remote.title.trim(),
            description: normalizedRemoteDescription,
            state: remote.state,
            assigneeUserId: remotePrimaryAssignee,
          },
          observedRemoteStateRevision: reverifiedAtRemoteStateRevision ?? claimed.claimedRemoteStateRevision,
          claimedPendingRefreshFields: reverifiedPendingRefreshFields ?? claimed.pendingRefreshFields ?? [],
          remoteUpdatedAt: remote.updatedAt,
          ...(pushedFields.includes("assignee")
            ? {
                claimedExternalAssigneeIds: claimed.externalAssigneeIds,
                claimedExternalAssigneesRevision: claimed.externalAssigneesRevision,
                claimedExternalUpdatedAt: claimed.externalUpdatedAt,
                remoteExternalAssigneeIds: remote.assignees.map((a) => a.id),
                ...(reverifiedAtAssigneesRevision !== undefined ? { reverifiedAtAssigneesRevision } : {}),
              }
            : {}),
          leaseSeconds: 60,
        });
        if (preWrite.ok) {
          verifiedRemoteStateRevision = preWrite.remoteStateRevision;
          verifiedExternalAssigneesRevision = preWrite.externalAssigneesRevision;
          break;
        }
        if (preWrite.reason === "reverifyRemoteAssignees" && attempt === 0) {
          reverifiedAtAssigneesRevision = preWrite.currentExternalAssigneesRevision;
          reverifiedAtRemoteStateRevision = preWrite.currentRemoteStateRevision;
          reverifiedPendingRefreshFields = preWrite.currentPendingRefreshFields;
          continue;
        }
        return preWrite.reason === "unbound" ? ("unbound" as const) : ("ok" as const);
      }

      let finalRemote = remote;
      let finalUserMap = remoteUserMap;
      let finalPrimaryAssignee = remotePrimaryAssignee;
      let finalPrimaryGitLabId = remotePrimaryGitLabId;
      if (pushedFields.length > 0) {
        attemptedFields = [...pushedFields];
        attemptedValues = { ...pushedValues };
        const writeResult = await updateGitLabIssue(
          config,
          { projectId: claimed.gitlabProjectId, issueIid: claimed.issueIid, ...putPayload },
          { fetchImpl },
        );
        if (writeResult.kind === "committed_snapshot") {
          // R19-P1-03 & R20-P1-02: latch HTTP 2xx commit outcome immediately so any later local post-processing
          // failure downgrades only to `committed_unverified` (with `putCommittedUpdatedAt`), never `uncertain`!
          putOutcome = "committed_snapshot";
          putCommittedUpdatedAt = writeResult.issue.updatedAt;
          finalRemote = writeResult.issue;
          finalUserMap = await resolveGitLabUsersToOrf(claimed.teamId, claimed.instanceKey, finalRemote.assignees);
          const selected = selectPrimaryAssignee(finalRemote.assignees, finalUserMap);
          finalPrimaryAssignee = selected.primaryAssigneeUserId;
          finalPrimaryGitLabId = selected.primaryGitlabAssigneeId;
        } else {
          putOutcome = writeResult.kind;
          putPermanentError = writeResult.kind === "rejected" && !writeResult.retryable;
          if (writeResult.kind === "rejected") {
            putRejectionError = writeResult.error;
            if (writeResult.rateLimited) {
              putRateLimited = true;
              putRetryAfterMs = writeResult.retryAfterMs;
            }
          } else if (writeResult.kind === "committed_unverified") {
            putCommittedUpdatedAt = writeResult.committedAt;
          }
          const completed = await gitlabSync.completeOutboundGitLabIssueSync(claimed.feedbackId, {
            leaseToken: claimed.leaseToken,
            claimedRevision: claimed.claimedRevision,
            expectedProjectId: binding.projectId,
            expectedBindingCreatedAt: binding.createdAt,
            attemptedFields,
            attemptedValues,
            assigneeMappingError: mappingError,
            ...(mappingError ? { assigneeMappingFailedUserId: mappingFailedUserId } : {}),
            error: writeResult.error,
            permanentError: putPermanentError,
            issueWidePermanentError: false,
            putOutcome,
            ...(writeResult.kind === "committed_unverified" ? { putCommittedUpdatedAt: writeResult.committedAt } : {}),
            ...(putRateLimited
              ? { rateLimited: true, retryAfterMs: putRetryAfterMs }
              : {}),
          });
          return completed.unbound ? ("unbound" as const) : ("ok" as const);
        }
      }

      const finalClosedByMap = finalRemote.closedBy && !finalUserMap.has(finalRemote.closedBy.id)
        ? await resolveGitLabUsersToOrf(claimed.teamId, claimed.instanceKey, [finalRemote.closedBy])
        : finalUserMap;
      const finalClosedByUserId = finalRemote.closedBy ? (finalClosedByMap.get(finalRemote.closedBy.id) ?? null) : null;
      const botUserId = await ensureGitLabBotUserId(claimed.teamId, config);

      const completed = await gitlabSync.completeOutboundGitLabIssueSync(claimed.feedbackId, {
        leaseToken: claimed.leaseToken,
        claimedRevision: claimed.claimedRevision,
        expectedProjectId: binding.projectId,
        expectedBindingCreatedAt: binding.createdAt,
        observedRemoteStateRevision: verifiedRemoteStateRevision ?? reverifiedAtRemoteStateRevision ?? claimed.claimedRemoteStateRevision,
        observedExternalAssigneesRevision: verifiedExternalAssigneesRevision ?? reverifiedAtAssigneesRevision ?? claimed.externalAssigneesRevision,
        attemptedFields,
        attemptedValues,
        remoteSnapshot: {
          webUrl: finalRemote.webUrl || undefined,
          title: finalRemote.title,
          description: finalRemote.description,
          state: finalRemote.state,
          externalAssigneeIds: finalRemote.assignees.map((item) => item.id),
          primaryGitlabAssigneeId: finalPrimaryGitLabId,
          primaryAssigneeUserId: finalPrimaryAssignee,
          assigneeCandidates: collectAssigneeCandidates(finalRemote.assignees, finalUserMap),
          externalLabels: finalRemote.labels,
          externalMilestoneTitle: finalRemote.milestoneTitle,
          externalUpdatedAt: finalRemote.updatedAt,
          closedAt: finalRemote.closedAt,
          closedByUserId: finalClosedByUserId,
          actorDisplayName: "GitLab",
        },
        remoteActor: {
          botUserId,
          actorDisplayName: "GitLab",
        },
        assigneeMappingError: mappingError,
        ...(mappingError ? { assigneeMappingFailedUserId: mappingFailedUserId } : {}),
        putOutcome,
        ...(putOutcome === "committed_snapshot" ? { putCommittedUpdatedAt } : {}),
      });
      return completed.unbound ? ("unbound" as const) : ("ok" as const);
    } catch (error) {
      const isPermanentGetClientError =
        putOutcome === "not_attempted" &&
        error instanceof GitLabApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429;
      const isGetRateLimited =
        putOutcome === "not_attempted" &&
        error instanceof GitLabApiError &&
        error.status === 429;
      const getRetryAfterMs = isGetRateLimited ? error.retryAfterMs : undefined;
      // R23-P2-03: preserve PUT 429 rate-limit metadata if the initial completion transaction threw transiently!
      const effectiveRateLimited = putRateLimited || isGetRateLimited;
      const effectiveRetryAfterMs = putRateLimited ? putRetryAfterMs : getRetryAfterMs;
      const fallbackPutOutcome: OutboundGitLabPutOutcome =
        putOutcome === "committed_snapshot" ? "committed_unverified" : putOutcome;
      const message =
        putOutcome === "rejected" && putRejectionError
          ? putRejectionError
          : error instanceof GitLabApiError && error.status === 404
            ? "GitLab 远端问题不存在或无访问权限（HTTP 404）"
            : errorMessage(error);
      const completed = await gitlabSync.completeOutboundGitLabIssueSync(claimed.feedbackId, {
        leaseToken: claimed.leaseToken,
        claimedRevision: claimed.claimedRevision,
        expectedProjectId: bindingProjectId,
        expectedBindingCreatedAt: bindingCreatedAt,
        attemptedFields,
        attemptedValues,
        assigneeMappingError: mappingError,
        ...(mappingError ? { assigneeMappingFailedUserId: mappingFailedUserId } : {}),
        error: message,
        permanentError: isPermanentGetClientError || putPermanentError,
        // R14-P1-04 & R14-P2-04: permanent Issue GET failures (4xx other than 408/429) are issue-wide read failures
        // so they pause Worker auto-reads cleanly without hot-spinning or overwriting per-field pausedReasons!
        issueWidePermanentError: isPermanentGetClientError,
        putOutcome: fallbackPutOutcome,
        ...(fallbackPutOutcome === "committed_unverified" ? { putCommittedUpdatedAt } : {}),
        ...(effectiveRateLimited ? { rateLimited: true, retryAfterMs: effectiveRetryAfterMs } : {}),
      });
      return completed.unbound ? ("unbound" as const) : ("ok" as const);
    }
  }

  async function syncOutboundNote(config: GitLabOrfChatConfig, claimed: ClaimedOutboundGitLabNote) {
    try {
      const currentInstanceKey = gitLabInstanceKey(config);
      if (!currentInstanceKey || claimed.instanceKey !== currentInstanceKey) {
        await gitlabSync.completeOutboundGitLabNoteSync(claimed.id, {
          leaseToken: claimed.leaseToken,
          status: "failed",
          error: "GitLab 实例配置已变更，已暂停向旧实例发送评论",
          permanentError: true,
        });
        return "ok" as const;
      }
      const noteBinding = await getGitLabRepoBinding(claimed.teamId, claimed.instanceKey, claimed.gitlabProjectId);
      if (!noteBinding) {
        await gitlabSync.completeOutboundGitLabNoteSync(claimed.id, {
          leaseToken: claimed.leaseToken,
          status: "failed",
          error: UNBOUND_REPO_SYNC_ERROR,
          permanentError: true,
        });
        return "unbound" as const;
      }

      const parent = await getGitLabIssue(
        config,
        { projectId: claimed.gitlabProjectId, issueIid: claimed.issueIid },
        { fetchImpl },
      );
      if (parent.confidential) {
        await gitlabSync.completeOutboundGitLabNoteSync(claimed.id, {
          leaseToken: claimed.leaseToken,
          status: "failed",
          error: "GitLab 远端问题已设为机密，已暂停发送评论",
          permanentError: true,
        });
        return "ok" as const;
      }

      if (claimed.sendAttempted) {
        const createdMs = Date.parse(claimed.createdAt);
        const stopBeforeCreatedAtMs = Number.isFinite(createdMs) ? createdMs - 5 * 60 * 1000 : undefined;
        const { items: recent, truncated } = await listGitLabIssueNotes(
          config,
          {
            projectId: claimed.gitlabProjectId,
            issueIid: claimed.issueIid,
            sort: "desc",
            perPage: 100,
            stopBeforeCreatedAtMs,
          },
          { fetchImpl },
        );
        const alreadySent = recent.find((note) => extractOrfNoteMarker(note.body) === claimed.id);
        if (alreadySent) {
          await gitlabSync.completeOutboundGitLabNoteSync(claimed.id, {
            leaseToken: claimed.leaseToken,
            status: "synced",
            gitlabNoteId: alreadySent.id,
            externalCreatedAt: alreadySent.createdAt,
            externalUpdatedAt: alreadySent.updatedAt,
          });
          return "ok" as const;
        }
        if (truncated) {
          await gitlabSync.completeOutboundGitLabNoteSync(claimed.id, {
            leaseToken: claimed.leaseToken,
            status: "uncertain",
            error: "评论页数过多未能核实远端是否已接收，已暂停重发以防重复评论",
            permanentError: true,
          });
          return "ok" as const;
        }
      }

      let outboundNoteBody = claimed.body;
      try {
        outboundNoteBody = await rewriteOutboundMarkdownWithGitLabUploads({
          config,
          teamId: claimed.teamId,
          instanceKey: claimed.instanceKey,
          gitlabProjectId: claimed.gitlabProjectId,
          markdown: claimed.body,
          fetchImpl,
        });
      } catch (uploadErr) {
        log?.warn(
          { err: uploadErr, noteId: claimed.id, issueIid: claimed.issueIid },
          "Failed to upload ORF note attachments to GitLab; falling back to stripped markdown",
        );
        outboundNoteBody = normalizeDescriptionForGitLab(claimed.body);
      }

      const prePost = await gitlabSync.verifyOutboundNoteBeforePost({
        noteId: claimed.id,
        leaseToken: claimed.leaseToken,
        expectedProjectId: noteBinding.projectId,
        expectedBindingCreatedAt: noteBinding.createdAt,
        leaseSeconds: 60,
      });
      if (!prePost.ok) {
        return prePost.reason === "unbound" ? ("unbound" as const) : ("ok" as const);
      }

      const formattedBody = formatOutboundGitLabNoteBody(claimed.authorName, outboundNoteBody, claimed.id);
      const created = await createGitLabIssueNote(
        config,
        { projectId: claimed.gitlabProjectId, issueIid: claimed.issueIid, body: formattedBody },
        { fetchImpl },
      );
      await gitlabSync.completeOutboundGitLabNoteSync(claimed.id, {
        leaseToken: claimed.leaseToken,
        status: "synced",
        gitlabNoteId: created.id,
        externalCreatedAt: created.createdAt,
        externalUpdatedAt: created.updatedAt,
      });
      return "ok" as const;
    } catch (error) {
      const isClientHttpError =
        error instanceof GitLabApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        error.status !== 429;
      const status = !isClientHttpError && claimed.attempts >= 4 ? "uncertain" : "failed";
      await gitlabSync.completeOutboundGitLabNoteSync(claimed.id, {
        leaseToken: claimed.leaseToken,
        status,
        error: errorMessage(error),
        permanentError: isClientHttpError,
      });
      return "ok" as const;
    }
  }

  async function drainOnce(configOverride?: GitLabOrfChatConfig) {
    const config = configOverride ?? readGitLabOrfChatConfig();
    const instanceKey = gitLabInstanceKey(config);
    if (!instanceKey || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) return;

    let boundRepositories = await listBoundGitLabRepositoriesForInstance(instanceKey);
    if (!boundRepositories.length) return;

    const OUTBOUND_CONCURRENCY = 4;
    const MAX_DRAIN_ROUNDS = 50;

    for (let round = 0; round < MAX_DRAIN_ROUNDS && !stopped && boundRepositories.length > 0; round += 1) {
      const issues = await gitlabSync.claimPendingGitLabIssues({
        instanceKey,
        boundRepositories,
        limit: OUTBOUND_CONCURRENCY,
        leaseSeconds: 60,
      });
      if (issues.length === 0) break;
      const outcomes = await Promise.all(issues.map(async (issue) => ({
        issue,
        outcome: await syncOutboundIssue(config, issue),
      })));
      for (const { issue, outcome } of outcomes) {
        if (outcome === "unbound") {
          boundRepositories = boundRepositories.filter(
            (repo) => !(repo.teamId === issue.teamId && repo.gitlabProjectId === issue.gitlabProjectId),
          );
        }
      }
      if (round === MAX_DRAIN_ROUNDS - 1 && issues.length === OUTBOUND_CONCURRENCY) {
        drainRequested = true;
      }
    }

    for (let round = 0; round < MAX_DRAIN_ROUNDS && !stopped && boundRepositories.length > 0; round += 1) {
      const notes = await gitlabSync.claimPendingGitLabNotes({
        instanceKey,
        boundRepositories,
        limit: OUTBOUND_CONCURRENCY,
        leaseSeconds: 60,
      });
      if (notes.length === 0) break;
      const outcomes = await Promise.all(notes.map(async (note) => ({
        note,
        outcome: await syncOutboundNote(config, note),
      })));
      for (const { note, outcome } of outcomes) {
        if (outcome === "unbound") {
          boundRepositories = boundRepositories.filter(
            (repo) => !(repo.teamId === note.teamId && repo.gitlabProjectId === note.gitlabProjectId),
          );
        }
      }
      if (round === MAX_DRAIN_ROUNDS - 1 && notes.length === OUTBOUND_CONCURRENCY) {
        drainRequested = true;
      }
    }
  }

  async function runDrainLoop() {
    if (draining || stopped) {
      drainRequested = true;
      return;
    }
    draining = true;
    try {
      do {
        drainRequested = false;
        await drainOnce();
      } while (drainRequested && !stopped);
    } catch (error) {
      log?.error({ err: error }, "GitLab outbound sync worker failed");
    } finally {
      draining = false;
    }
  }

  function wakeOutbound() {
    if (stopped) return;
    if (wakeTimer) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = null;
      void runDrainLoop();
    }, 150);
  }

  async function importHistoricalIssues(
    teamId: string,
    options: {
      projectId?: string;
      instanceKey?: string;
      gitlabProjectIds?: string[];
      expectedBindings?: readonly BoundGitLabRepositoryIdentity[];
      includeClosed?: boolean;
      includeNotes?: boolean;
      config?: GitLabOrfChatConfig;
    } = {},
  ): Promise<GitLabImportResult> {
    const config = options.config ?? readGitLabOrfChatConfig();
    const instanceKey = gitLabInstanceKey(config);
    if (!instanceKey || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
      throw Object.assign(new Error("请先配置 GitLab 实例和访问令牌"), { statusCode: 400 });
    }
    // R4-P1-05: reject cross-instance import requests immediately with 409.
    if (options.instanceKey && options.instanceKey !== instanceKey) {
      throw Object.assign(new Error("该仓库所属的 GitLab 实例与当前配置不一致，请刷新页面后重试"), { statusCode: 409 });
    }

    const allBound = await listProjectGitLabRepositories(teamId, { instanceKey });
    const filterSet = options.gitlabProjectIds?.length ? new Set(options.gitlabProjectIds) : null;
    let targets = allBound;
    const preSkippedErrors: string[] = [];

    if (options.expectedBindings?.length) {
      // R5-P1-04: preserve exact `(instanceKey, gitlabProjectId, projectId, bindingCreatedAt)` from bind / batch-onboard
      // (including `create_each` where each repo targets a distinct project) — never silently cross-import rebound repos!
      const boundByRepoId = new Map(allBound.map((repo) => [repo.gitlabProjectId, repo]));
      targets = [];
      for (const expected of options.expectedBindings) {
        if (expected.instanceKey !== instanceKey) {
          throw Object.assign(new Error("该仓库所属的 GitLab 实例与当前配置不一致，请刷新页面后重试"), { statusCode: 409 });
        }
        const live = boundByRepoId.get(expected.gitlabProjectId);
        const sameCreatedAt = Boolean(
          live && (
            live.createdAt === expected.bindingCreatedAt ||
            (Number.isFinite(Date.parse(live.createdAt)) && Date.parse(live.createdAt) === Date.parse(expected.bindingCreatedAt))
          ),
        );
        if (!live || live.projectId !== expected.projectId || !sameCreatedAt) {
          preSkippedErrors.push(`仓库 ${expected.gitlabProjectId}: 归属项目已变更或已解绑，已跳过本次自动导入`);
          continue;
        }
        targets.push(live);
      }
    } else if (options.projectId) {
      const projectBound = allBound.filter((repo) => repo.projectId === options.projectId);
      if (filterSet) {
        const projectBoundIds = new Set(projectBound.map((repo) => repo.gitlabProjectId));
        for (const requestedId of filterSet) {
          if (!projectBoundIds.has(requestedId)) {
            throw Object.assign(new Error("仓库归属项目已变更或已解除绑定，请刷新页面后重试"), { statusCode: 409 });
          }
        }
        targets = projectBound.filter((repo) => filterSet.has(repo.gitlabProjectId));
      } else {
        if (!projectBound.length) {
          throw Object.assign(new Error("当前项目未绑定此 GitLab 实例的仓库，请刷新页面后重试"), { statusCode: 409 });
        }
        targets = projectBound;
      }
    } else if (filterSet) {
      targets = allBound.filter((repo) => filterSet.has(repo.gitlabProjectId));
    }

    if (!targets.length) {
      return { scanned: 0, created: 0, updated: 0, unchanged: 0, conflicts: 0, notesSynced: 0, truncated: false, errors: preSkippedErrors };
    }

    try {
      await refreshGitLabUserMappingsFromGroup(teamId, config, { fetchImpl });
    } catch {
      // Proceed even if group members endpoint is restricted; per-issue user profiles still resolve.
    }

    const botUserId = await ensureGitLabBotUserId(teamId, config);
    const result: GitLabImportResult = {
      scanned: 0,
      created: 0,
      updated: 0,
      unchanged: 0,
      conflicts: 0,
      notesSynced: 0,
      truncated: false,
      errors: [...preSkippedErrors],
    };
    const includeNotes = options.includeNotes !== false;
    const fullStateScan = Boolean(options.includeClosed);

    for (const repo of targets) {
      const syncStartedAt = new Date().toISOString();
      const repoErrors: string[] = [];
      let repoTruncated = false;
      let repoIncomplete = false;
      let abortedUnbound = false;

      try {
        // R3-P1-07: ALWAYS scan with stable append-only `state=all&order_by=created_at&sort=asc` so
        // mid-scan closes never shift offset pages and skip historical opened issues!
        const { items: rawAllIssues, truncated: issuesTruncated } = await listGitLabProjectIssues(
          config,
          { projectId: repo.gitlabProjectId, state: "all", confidential: false, orderBy: "created_at", sort: "asc" },
          { fetchImpl },
        );
        const allIssues = rawAllIssues.filter((item) => !item.confidential);
        if (issuesTruncated) {
          repoTruncated = true;
          result.truncated = true;
          repoErrors.push(`${repo.gitlabProjectPath || repo.gitlabProjectId}: 历史问题数量超出单次分页上限，仍有剩余未导入`);
        }

        const issues = fullStateScan ? allIssues : allIssues.filter((item) => item.state === "opened");
        const profiles: GitLabApiUser[] = [];
        for (const issue of issues) {
          if (issue.author) profiles.push(issue.author);
          if (issue.closedBy) profiles.push(issue.closedBy);
          profiles.push(...issue.assignees);
        }
        const userMap = await resolveGitLabUsersToOrf(teamId, instanceKey, profiles);

        for (const issue of issues) {
          result.scanned += 1;
          // R3-P1-04 & R4-P2-01: list items are non-authoritative and pinned to `(repo.projectId, repo.createdAt)`!
          let outcome = await ingestApiIssue(teamId, repo.projectId, instanceKey, repo.gitlabProjectPath, botUserId, issue, userMap, {
            suppressNotifications: true,
            authoritative: false,
            expectedProjectId: repo.projectId,
            expectedBindingCreatedAt: repo.createdAt,
          });
          if (outcome.action === "needsRefresh") {
            const [refreshed] = await refreshIssueAuthoritativelyForTeams(
              config,
              instanceKey,
              repo.gitlabProjectId,
              repo.gitlabProjectPath,
              issue.iid,
              [{
                teamId,
                projectId: repo.projectId,
                createdAt: repo.createdAt,
                expectedRemoteStateRevision: outcome.remoteStateRevision,
              }],
              true,
            );
            if (refreshed) outcome = refreshed;
          }
          // R3-P1-08 & R4-P2-01: stop processing this repo immediately if unbound or rebound (even to same project!) during import!
          if (outcome.action === "abortedUnbound") {
            abortedUnbound = true;
            break;
          }
          // R10-P2-03: if authoritative refresh still exhausted with `needsRefresh`, hold watermark & do NOT count as `unchanged`!
          if (outcome.action === "needsRefresh") {
            repoIncomplete = true;
            repoErrors.push(`${repo.gitlabProjectPath}#${issue.iid}: 并发变更导致权威核对未完成，保留原水位待下轮对账`);
            continue;
          }

          if (outcome.action === "created") result.created += 1;
          else if (outcome.action === "updated") result.updated += 1;
          else if (outcome.action === "conflict") result.conflicts += 1;
          else result.unchanged += 1;

          if (includeNotes) {
            try {
              const noteSummary = await syncNotesForIssue(
                config,
                teamId,
                repo.projectId,
                repo.createdAt,
                instanceKey,
                repo.gitlabProjectId,
                issue.iid,
                userMap,
                true,
              );
              result.notesSynced += noteSummary.syncedCount;
              if (noteSummary.truncated) {
                repoTruncated = true;
                result.truncated = true;
                repoErrors.push(`${repo.gitlabProjectPath}#${issue.iid}: 评论页数超出上限，部分评论未导入`);
              } else if (noteSummary.incomplete) {
                repoIncomplete = true;
                repoErrors.push(`${repo.gitlabProjectPath}#${issue.iid}: 部分评论状态核实失败，保留原水位待下轮对账`);
              }
            } catch (noteError) {
              const noteErrMsg = `${repo.gitlabProjectPath}#${issue.iid} 评论导入失败: ${errorMessage(noteError)}`;
              repoErrors.push(noteErrMsg);
              log?.warn({ err: noteError, issueIid: issue.iid, repo: repo.gitlabProjectPath }, "Failed to import notes for GitLab issue");
            }
          }
        }

        if (abortedUnbound) {
          continue;
        }

        // R3-P1-06, R3-P1-08, R4-P2-01: advance shared watermark ONLY on full-state + notes + zero errors/truncation/incomplete checks,
        // scoped to BOTH `expectedProjectId` and `expectedBindingCreatedAt`!
        const canAdvanceWatermark = fullStateScan && includeNotes && !repoTruncated && !repoIncomplete && repoErrors.length === 0;
        if (!repoTruncated && !repoIncomplete && repoErrors.length === 0) {
          await markGitLabRepositorySyncStatus(teamId, instanceKey, repo.gitlabProjectId, {
            ...(canAdvanceWatermark ? { syncedAt: syncStartedAt } : {}),
            error: null,
            expectedProjectId: repo.projectId,
            expectedBindingCreatedAt: repo.createdAt,
          });
        } else {
          result.errors.push(...repoErrors);
          await markGitLabRepositorySyncStatus(teamId, instanceKey, repo.gitlabProjectId, {
            error: repoErrors[0] ?? "部分问题或评论未能完整导入",
            expectedProjectId: repo.projectId,
            expectedBindingCreatedAt: repo.createdAt,
          });
        }
      } catch (error) {
        const message = `${repo.gitlabProjectPath || repo.gitlabProjectId}: ${errorMessage(error)}`;
        result.errors.push(message);
        await markGitLabRepositorySyncStatus(teamId, instanceKey, repo.gitlabProjectId, {
          error: message,
          expectedProjectId: repo.projectId,
          expectedBindingCreatedAt: repo.createdAt,
        });
      }
    }

    return result;
  }

  async function runIncrementalCatchUp(configOverride?: GitLabOrfChatConfig) {
    if (catchUpRunning || stopped) return;
    catchUpRunning = true;
    try {
      const config = configOverride ?? readGitLabOrfChatConfig();
      const instanceKey = gitLabInstanceKey(config);
      if (!instanceKey || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) return;

      const boundRepos = await dbListAllBoundRepos(instanceKey);
      for (const repo of boundRepos) {
        if (!repo.lastSyncedAt) continue;
        const sinceMs = Date.parse(repo.lastSyncedAt);
        if (!Number.isFinite(sinceMs)) continue;
        const syncStartedAt = new Date().toISOString();
        const updatedAfter = new Date(sinceMs - 2 * 60 * 1000).toISOString();

        try {
          const botUserId = await ensureGitLabBotUserId(repo.teamId, config);
          const { items: rawIssues, truncated: issuesTruncated } = await listGitLabProjectIssues(
            config,
            { projectId: repo.gitlabProjectId, state: "all", confidential: false, updatedAfter, orderBy: "created_at", sort: "asc" },
            { fetchImpl },
          );
          const issues = rawIssues.filter((item) => !item.confidential);
          let hadIncomplete = issuesTruncated;
          let abortedUnbound = false;

          if (issues.length > 0) {
            const profiles: GitLabApiUser[] = [];
            for (const issue of issues) {
              if (issue.author) profiles.push(issue.author);
              if (issue.closedBy) profiles.push(issue.closedBy);
              profiles.push(...issue.assignees);
            }
            const userMap = await resolveGitLabUsersToOrf(repo.teamId, instanceKey, profiles);
            for (const issue of issues) {
              let outcome = await ingestApiIssue(repo.teamId, repo.projectId, instanceKey, repo.gitlabProjectPath, botUserId, issue, userMap, {
                suppressNotifications: false,
                authoritative: false,
                expectedProjectId: repo.projectId,
                expectedBindingCreatedAt: repo.createdAt,
              });
              if (outcome.action === "needsRefresh") {
                const [refreshed] = await refreshIssueAuthoritativelyForTeams(
                  config,
                  instanceKey,
                  repo.gitlabProjectId,
                  repo.gitlabProjectPath,
                  issue.iid,
                  [{
                    teamId: repo.teamId,
                    projectId: repo.projectId,
                    createdAt: repo.createdAt,
                    expectedRemoteStateRevision: outcome.remoteStateRevision,
                  }],
                  false,
                );
                if (refreshed) outcome = refreshed;
              }
              if (outcome.action === "abortedUnbound") {
                abortedUnbound = true;
                break;
              }
              if (outcome.action === "needsRefresh") {
                hadIncomplete = true;
                continue;
              }
              try {
                const noteSummary = await syncNotesForIssue(
                  config,
                  repo.teamId,
                  repo.projectId,
                  repo.createdAt,
                  instanceKey,
                  repo.gitlabProjectId,
                  issue.iid,
                  userMap,
                );
                if (noteSummary.incomplete) hadIncomplete = true;
              } catch (noteError) {
                hadIncomplete = true;
                log?.warn({ err: noteError, issueIid: issue.iid, repo: repo.gitlabProjectPath }, "GitLab incremental note catch-up failed");
              }
            }
          }

          if (abortedUnbound) {
            continue;
          }

          if (!hadIncomplete) {
            await markGitLabRepositorySyncStatus(repo.teamId, instanceKey, repo.gitlabProjectId, {
              syncedAt: syncStartedAt,
              error: null,
              expectedProjectId: repo.projectId,
              expectedBindingCreatedAt: repo.createdAt,
            });
          } else {
            await markGitLabRepositorySyncStatus(repo.teamId, instanceKey, repo.gitlabProjectId, {
              error: "增量补查部分分页或评论核实未完成，保留原水位待下轮继续",
              expectedProjectId: repo.projectId,
              expectedBindingCreatedAt: repo.createdAt,
            });
          }
        } catch (error) {
          log?.warn({ err: error, repo: repo.gitlabProjectPath }, "GitLab incremental catch-up failed");
          await markGitLabRepositorySyncStatus(repo.teamId, instanceKey, repo.gitlabProjectId, {
            error: `增量补查失败: ${errorMessage(error)}`,
            expectedProjectId: repo.projectId,
            expectedBindingCreatedAt: repo.createdAt,
          }).catch((statusErr) => {
            log?.warn({ err: statusErr, repo: repo.gitlabProjectPath }, "Failed to persist GitLab incremental catch-up error status");
          });
        }
      }
    } catch (error) {
      log?.error({ err: error }, "GitLab incremental catch-up top-level failure");
    } finally {
      catchUpRunning = false;
    }
  }

  return {
    commands: gitlabSync,
    async handleWebhook({ config, headers, payload }) {
      await Promise.all([
        ingestCodeLinks(config, headers, payload),
        ingestIssueWebhook(config, headers, payload),
        ingestNoteWebhook(config, headers, payload),
      ]);
    },
    importHistoricalIssues,
    runIncrementalCatchUp,
    wakeOutbound,
    drainOnce,
    async resumeSyncForBoundRepositories(
      teamId: string,
      instanceKey: string,
      gitlabProjectIds: readonly string[],
    ) {
      const result = await gitlabSync.resumeUnboundGitLabIssuesForRepositories({
        teamId,
        instanceKey,
        gitlabProjectIds,
      });
      if (result.resumedCount > 0) {
        wakeOutbound();
      }
      return result;
    },
    start() {
      stopped = false;
      void runDrainLoop();
      pollTimer = setInterval(() => { void runDrainLoop(); }, 10_000);
      catchUpTimer = setInterval(() => { void runIncrementalCatchUp(); }, 3 * 60 * 1000);
      return async () => {
        stopped = true;
        if (wakeTimer) { clearTimeout(wakeTimer); wakeTimer = null; }
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        if (catchUpTimer) { clearInterval(catchUpTimer); catchUpTimer = null; }
      };
    },
  };
}

async function dbListAllBoundRepos(instanceKey: string) {
  const { db } = await import("../../db/client");
  const { projectGitLabRepositories } = await import("../../db/schema");
  const { eq } = await import("drizzle-orm");
  return db
    .select()
    .from(projectGitLabRepositories)
    .where(eq(projectGitLabRepositories.instanceKey, instanceKey));
}
