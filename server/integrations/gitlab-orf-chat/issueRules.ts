import { randomUUID } from "node:crypto";
import type { FeedbackExternalEvent } from "@orf/feedback-module/contracts";
import type { OrfUnitOfWorkToken } from "@orf/module-protocol";
import { and, asc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { gitLabIssueSyncRules as rules } from "../../db/schema";
import { withDrizzleAndPgTransaction, type DrizzleAndPgTransactionContext } from "../../db/unitOfWork";
import { listGitLabGroupProjects } from "./api";
import type { GitLabOrfChatConfig } from "./config";
import { gitLabProjectPathMatchesGroup, normalizeGitLabPath } from "./model";

type Rule = typeof rules.$inferSelect;
type Repository = {
  instanceKey: string;
  repoExternalId: string;
  repoPath: string;
  authorizedRuleIds: readonly string[];
};
type Access = { metadataMode: Rule["metadataMode"]; authorizedRuleIds: string[] };
export type GitLabIssueSync = {
  syncExternalLinks(token: OrfUnitOfWorkToken, input: Repository & Access & {
    teamId: string; events: readonly FeedbackExternalEvent[];
  }): Promise<boolean>;
  reconcileExternalLinks(token: OrfUnitOfWorkToken, teamId: string, authorize: (repo: Repository) => Access | null): Promise<void>;
  publishExternalLinksChanged(teamId: string): void | Promise<void>;
};

export function gitLabInstanceKey(config: GitLabOrfChatConfig) {
  if (!config.GITLAB_URL) return "";
  const url = new URL(config.GITLAB_URL);
  return /^https?:$/.test(url.protocol) ? url.origin : "";
}

function matches(rule: Rule, repo: Repository) {
  if (rule.gitlabInstanceKey !== repo.instanceKey) return false;
  if (rule.scope === "project") return rule.gitlabProjectId === repo.repoExternalId;
  return repo.repoPath
    ? gitLabProjectPathMatchesGroup(repo.repoPath, rule.gitlabGroupPath)
    : repo.authorizedRuleIds.includes(rule.id);
}

export function effectiveAccess(candidates: Rule[], repo: Repository): Access | null {
  const hit = candidates.filter(rule => rule.enabled && matches(rule, repo));
  if (!hit.length) return null;
  return {
    metadataMode: hit.some(rule => rule.metadataMode === "minimal") ? "minimal" : "full",
    authorizedRuleIds: hit.map(rule => rule.id).sort(),
  };
}

function teamRules(teamId: string, database: DrizzleAndPgTransactionContext["db"] = db) {
  return database.select().from(rules).where(eq(rules.teamId, teamId)).orderBy(asc(rules.createdAt), asc(rules.id));
}

export async function authorizeGitLabIssueRepository(teamId: string, repo: Repository) {
  return effectiveAccess(await teamRules(teamId), repo);
}

export async function gitLabIssueSettings(teamId: string, config: GitLabOrfChatConfig) {
  return { rules: await teamRules(teamId), instanceKey: gitLabInstanceKey(config), groupPath: config.GITLAB_ORF_CHAT_GROUP };
}

// Both mutation paths re-read authority under this lock. Never deliver using a pre-lock grant.
async function writeForTeam(teamId: string, sync: GitLabIssueSync, write: (tx: DrizzleAndPgTransactionContext) => Promise<boolean>) {
  const changed = await withDrizzleAndPgTransaction(async tx => {
    await tx.client.query("select pg_advisory_xact_lock(hashtext('gitlab_issue_sync:' || $1::text))", [teamId]);
    return write(tx);
  });
  if (changed) await sync.publishExternalLinksChanged(teamId);
}

export async function deliverIssueEvents(
  sync: GitLabIssueSync,
  repo: Omit<Repository, "authorizedRuleIds">,
  events: FeedbackExternalEvent[],
) {
  if (!events.length || !repo.instanceKey) return;
  const repository = { ...repo, authorizedRuleIds: [] };
  const candidates = await db.select().from(rules)
    .where(and(eq(rules.gitlabInstanceKey, repo.instanceKey), eq(rules.enabled, true)));
  const teams = new Set(candidates.filter(rule => matches(rule, repository)).map(rule => rule.teamId));
  await Promise.all([...teams].map(teamId => writeForTeam(teamId, sync, async tx => {
    const grant = effectiveAccess(await teamRules(teamId, tx.db), repository);
    if (!grant) return false;
    return sync.syncExternalLinks(tx.token, { teamId, ...repo, ...grant, events });
  })));
}

type RuleChange =
  | { kind: "create"; scope: Rule["scope"]; projectId?: string; metadataMode: Rule["metadataMode"]; enabled: boolean }
  | { kind: "edit"; id: string; enabled?: boolean; metadataMode?: Rule["metadataMode"] }
  | { kind: "delete"; id: string };

function invalid(message: string, statusCode = 400): never {
  throw Object.assign(new Error(message), { statusCode });
}

export async function changeGitLabIssueRule(
  sync: GitLabIssueSync, teamId: string, userId: string, config: GitLabOrfChatConfig, change: RuleChange,
) {
  const instanceKey = gitLabInstanceKey(config);
  const groupPath = normalizeGitLabPath(config.GITLAB_ORF_CHAT_GROUP);
  let projectPath: string | null = null;
  if (change.kind === "create") {
    if (!instanceKey || !groupPath) invalid("请先配置 GitLab 实例和群组。");
    if (change.scope === "project") {
      if (!config.GITLAB_ORF_CHAT_ACCESS_TOKEN) invalid("请先配置读取 GitLab 项目列表的权限。");
      const projects = await listGitLabGroupProjects(config);
      const project = projects.find(item => item.id === change.projectId);
      if (!project || !gitLabProjectPathMatchesGroup(project.path, groupPath)) invalid("请选择当前 GitLab 群组内的项目。");
      projectPath = project.path;
    }
  }
  await writeForTeam(teamId, sync, async tx => {
    const now = new Date().toISOString();
    const prior = await teamRules(teamId, tx.db);
    if (change.kind === "create") {
      const duplicate = prior.some(rule => rule.gitlabInstanceKey === instanceKey && rule.scope === change.scope
        && (change.scope === "group" ? rule.gitlabGroupPath === groupPath : rule.gitlabProjectId === change.projectId));
      if (duplicate) invalid("该范围已有授权规则，请直接修改。", 409);
      await tx.db.insert(rules).values({
        id: randomUUID(), teamId, gitlabInstanceKey: instanceKey, gitlabGroupPath: groupPath, scope: change.scope,
        gitlabProjectId: change.scope === "project" ? change.projectId : null, gitlabProjectPath: projectPath,
        metadataMode: change.metadataMode, enabled: change.enabled, createdByUserId: userId, createdAt: now, updatedAt: now,
      });
    } else {
      const target = and(eq(rules.id, change.id), eq(rules.teamId, teamId));
      if (!prior.some(rule => rule.id === change.id)) invalid("未找到授权规则。", 404);
      if (change.kind === "delete") await tx.db.delete(rules).where(target);
      else await tx.db.update(rules).set({
        metadataMode: change.metadataMode, enabled: change.enabled, updatedAt: now,
      }).where(target);
    }
    const next = await teamRules(teamId, tx.db);
    await sync.reconcileExternalLinks(tx.token, teamId, repo => {
      // For redacted rows keep known group membership even across temporary deactivation.
      // A newly overlapping group can also be matched against a verified project rule.
      const path = repo.repoPath || [...next, ...prior].find(rule =>
        rule.scope === "project" && matches(rule, repo) && repo.authorizedRuleIds.includes(rule.id))?.gitlabProjectPath;
      return effectiveAccess(next, path ? { ...repo, repoPath: path } : repo);
    });
    return true;
  });
  return gitLabIssueSettings(teamId, config);
}
