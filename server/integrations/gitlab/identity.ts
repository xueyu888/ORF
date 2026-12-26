import { and, asc, eq, isNotNull, ne } from "drizzle-orm";
import { db } from "../../db/client";
import { gitLabUserMappings, teamMembers, users } from "../../db/schema";
import { ensureOrfChatBotActor } from "../orf-chat-delivery";
import type { GitLabOrfChatConfig } from "../gitlab-orf-chat/config";
import { gitLabInstanceKey, listGitLabGroupMembers, type GitLabApiUser } from "./api";

export type GitLabUserMappingRecord = {
  gitlabUserId: number;
  gitlabUsername: string;
  gitlabName: string;
  gitlabEmail: string;
  orfUserId: string | null;
  orfUserName: string | null;
  matchMethod: "manual" | "email" | "name" | "unmatched";
  updatedAt: string;
};

type ActiveTeamHuman = {
  id: string;
  name: string;
  email: string;
};

function normalizeEmail(value: string | null | undefined) {
  const trimmed = (value ?? "").trim().toLowerCase();
  if (!trimmed || trimmed === "[redacted]" || !trimmed.includes("@")) return "";
  return trimmed;
}

function normalizeName(value: string | null | undefined) {
  return (value ?? "").trim().toLowerCase();
}

// Strict non-human bot resolution (P2-01): refuses to return a human account with oryIdentityId set.
export async function ensureGitLabBotUserId(teamId: string, config: GitLabOrfChatConfig): Promise<string> {
  const email = config.GITLAB_ORF_CHAT_BOT_EMAIL.trim().toLowerCase();
  const [humanConflict] = await db
    .select({ id: users.id, oryIdentityId: users.oryIdentityId })
    .from(users)
    .where(and(eq(users.email, email), isNotNull(users.oryIdentityId)))
    .limit(1);
  if (humanConflict) {
    throw new Error(`配置的 GitLab 集成机器人邮箱 ${email} 属于真人登录账号，禁止用作同步代理身份`);
  }

  const actor = await ensureOrfChatBotActor({
    botEmail: email,
    botName: config.GITLAB_ORF_CHAT_BOT_NAME,
    teamId,
  });

  const [verified] = await db
    .select({ id: users.id, oryIdentityId: users.oryIdentityId, status: users.status })
    .from(users)
    .where(eq(users.id, actor.id))
    .limit(1);
  if (!verified || verified.oryIdentityId !== null || verified.status !== "active") {
    throw new Error(`GitLab 集成机器人账号校验失败（${email} 必须为在用且未绑定真人身份的代理账号）`);
  }
  return verified.id;
}

async function listActiveTeamHumans(teamId: string, database: typeof db = db): Promise<ActiveTeamHuman[]> {
  const rows = await database
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
    })
    .from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, teamId), eq(users.status, "active"), isNotNull(users.oryIdentityId)));
  return rows.map((row) => ({
    id: row.id,
    name: row.name.trim(),
    email: normalizeEmail(row.email),
  }));
}

function uniqueMatchByEmail(humans: readonly ActiveTeamHuman[], email: string): ActiveTeamHuman | null {
  if (!email) return null;
  const matched = humans.filter((human) => human.email && human.email === email);
  return matched.length === 1 ? matched[0]! : null;
}

function uniqueMatchByName(humans: readonly ActiveTeamHuman[], ...names: string[]): ActiveTeamHuman | null {
  for (const raw of names) {
    const key = normalizeName(raw);
    if (!key) continue;
    const matched = humans.filter((human) => normalizeName(human.name) === key);
    if (matched.length === 1) return matched[0]!;
  }
  return null;
}

export async function resolveGitLabUsersToOrf(
  teamId: string,
  instanceKey: string,
  profiles: readonly GitLabApiUser[],
): Promise<Map<number, string | null>> {
  const resolved = new Map<number, string | null>();
  if (!instanceKey || profiles.length === 0) return resolved;

  const uniqueProfiles = new Map<number, GitLabApiUser>();
  for (const profile of profiles) {
    if (profile.id > 0) uniqueProfiles.set(profile.id, profile);
  }
  if (uniqueProfiles.size === 0) return resolved;

  const [existingRows, humans] = await Promise.all([
    db.select().from(gitLabUserMappings)
      .where(and(eq(gitLabUserMappings.teamId, teamId), eq(gitLabUserMappings.instanceKey, instanceKey))),
    listActiveTeamHumans(teamId),
  ]);

  const humanById = new Map(humans.map((human) => [human.id, human]));
  const existingByGitLabId = new Map(existingRows.map((row) => [row.gitlabUserId, row]));
  const claimedOrfUsers = new Set(
    existingRows
      .filter((row) => row.orfUserId && humanById.has(row.orfUserId))
      .map((row) => row.orfUserId as string),
  );
  const now = new Date().toISOString();

  for (const profile of uniqueProfiles.values()) {
    const existing = existingByGitLabId.get(profile.id);
    const nextUsername = profile.username || existing?.gitlabUsername || "";
    const nextName = profile.name || existing?.gitlabName || "";
    const nextEmail = normalizeEmail(profile.email) || normalizeEmail(existing?.gitlabEmail);

    // Manual mapping (including explicit unbind manual + orfUserId=null) is ALWAYS preserved (P2-03).
    if (existing && existing.matchMethod === "manual") {
      const validOrfId = existing.orfUserId && humanById.has(existing.orfUserId) ? existing.orfUserId : null;
      if (nextUsername !== existing.gitlabUsername || nextName !== existing.gitlabName || nextEmail !== existing.gitlabEmail) {
        await db.update(gitLabUserMappings).set({
          gitlabUsername: nextUsername,
          gitlabName: nextName,
          gitlabEmail: nextEmail,
          updatedAt: now,
        }).where(and(
          eq(gitLabUserMappings.teamId, teamId),
          eq(gitLabUserMappings.instanceKey, instanceKey),
          eq(gitLabUserMappings.gitlabUserId, profile.id),
        ));
      }
      resolved.set(profile.id, validOrfId);
      continue;
    }

    if (existing?.orfUserId && humanById.has(existing.orfUserId)) {
      if (nextUsername !== existing.gitlabUsername || nextName !== existing.gitlabName || nextEmail !== existing.gitlabEmail) {
        await db.update(gitLabUserMappings).set({
          gitlabUsername: nextUsername,
          gitlabName: nextName,
          gitlabEmail: nextEmail,
          updatedAt: now,
        }).where(and(
          eq(gitLabUserMappings.teamId, teamId),
          eq(gitLabUserMappings.instanceKey, instanceKey),
          eq(gitLabUserMappings.gitlabUserId, profile.id),
        ));
      }
      resolved.set(profile.id, existing.orfUserId);
      continue;
    }

    let matchedHuman = uniqueMatchByEmail(humans, nextEmail);
    let matchMethod: "email" | "name" | "unmatched" = matchedHuman ? "email" : "unmatched";
    if (!matchedHuman) {
      matchedHuman = uniqueMatchByName(humans, nextName, nextUsername);
      if (matchedHuman) matchMethod = "name";
    }
    if (matchedHuman && claimedOrfUsers.has(matchedHuman.id)) {
      matchedHuman = null;
      matchMethod = "unmatched";
    }
    const orfUserId = matchedHuman?.id ?? null;
    if (orfUserId) claimedOrfUsers.add(orfUserId);

    // Race-safe upsert (P2-04): NEVER overwrite a concurrent manual override!
    await db.insert(gitLabUserMappings).values({
      teamId,
      instanceKey,
      gitlabUserId: profile.id,
      gitlabUsername: nextUsername,
      gitlabName: nextName,
      gitlabEmail: nextEmail,
      orfUserId,
      matchMethod,
      createdAt: now,
      updatedAt: now,
    }).onConflictDoUpdate({
      target: [gitLabUserMappings.teamId, gitLabUserMappings.instanceKey, gitLabUserMappings.gitlabUserId],
      set: {
        gitlabUsername: nextUsername,
        gitlabName: nextName,
        gitlabEmail: nextEmail,
        orfUserId,
        matchMethod,
        updatedAt: now,
      },
      setWhere: ne(gitLabUserMappings.matchMethod, "manual"),
    });

    // Re-read authoritative mapping in case a concurrent manual row won.
    const [finalRow] = await db
      .select({ orfUserId: gitLabUserMappings.orfUserId })
      .from(gitLabUserMappings)
      .where(and(
        eq(gitLabUserMappings.teamId, teamId),
        eq(gitLabUserMappings.instanceKey, instanceKey),
        eq(gitLabUserMappings.gitlabUserId, profile.id),
      ))
      .limit(1);
    const effective = finalRow?.orfUserId && humanById.has(finalRow.orfUserId) ? finalRow.orfUserId : null;
    resolved.set(profile.id, effective);
  }

  return resolved;
}

// Reverse lookup verifies member is still active + authLinked in this team (P2-04).
export async function resolveOrfUserToGitLabUserId(
  teamId: string,
  instanceKey: string,
  orfUserId: string,
  config?: GitLabOrfChatConfig,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<number | null> {
  if (!instanceKey || !orfUserId) return null;

  const findActiveMapping = async () => {
    const [row] = await db
      .select({ gitlabUserId: gitLabUserMappings.gitlabUserId })
      .from(gitLabUserMappings)
      .innerJoin(teamMembers, and(
        eq(teamMembers.teamId, gitLabUserMappings.teamId),
        eq(teamMembers.userId, gitLabUserMappings.orfUserId),
      ))
      .innerJoin(users, eq(users.id, teamMembers.userId))
      .where(and(
        eq(gitLabUserMappings.teamId, teamId),
        eq(gitLabUserMappings.instanceKey, instanceKey),
        eq(gitLabUserMappings.orfUserId, orfUserId),
        eq(users.status, "active"),
        isNotNull(users.oryIdentityId),
      ))
      .limit(1);
    return row?.gitlabUserId ?? null;
  };

  const direct = await findActiveMapping();
  if (direct) return direct;

  if (config?.GITLAB_URL && config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
    try {
      const members = await listGitLabGroupMembers(config, options);
      await resolveGitLabUsersToOrf(teamId, instanceKey, members);
      return await findActiveMapping();
    } catch {
      // Best-effort refresh from group members.
    }
  }
  return null;
}

export async function refreshGitLabUserMappingsFromGroup(
  teamId: string,
  config: GitLabOrfChatConfig,
  options: { fetchImpl?: typeof fetch } = {},
) {
  const instanceKey = gitLabInstanceKey(config);
  if (!instanceKey || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) return;
  const members = await listGitLabGroupMembers(config, options);
  await resolveGitLabUsersToOrf(teamId, instanceKey, members);
}

export async function listGitLabUserMappings(teamId: string, instanceKey: string): Promise<GitLabUserMappingRecord[]> {
  if (!instanceKey) return [];
  const rows = await db
    .select({
      gitlabUserId: gitLabUserMappings.gitlabUserId,
      gitlabUsername: gitLabUserMappings.gitlabUsername,
      gitlabName: gitLabUserMappings.gitlabName,
      gitlabEmail: gitLabUserMappings.gitlabEmail,
      orfUserId: gitLabUserMappings.orfUserId,
      orfUserName: users.name,
      matchMethod: gitLabUserMappings.matchMethod,
      updatedAt: gitLabUserMappings.updatedAt,
    })
    .from(gitLabUserMappings)
    .leftJoin(users, eq(users.id, gitLabUserMappings.orfUserId))
    .where(and(eq(gitLabUserMappings.teamId, teamId), eq(gitLabUserMappings.instanceKey, instanceKey)))
    .orderBy(asc(gitLabUserMappings.gitlabName), asc(gitLabUserMappings.gitlabUsername), asc(gitLabUserMappings.gitlabUserId));

  return rows.map((row) => ({
    gitlabUserId: row.gitlabUserId,
    gitlabUsername: row.gitlabUsername,
    gitlabName: row.gitlabName,
    gitlabEmail: row.gitlabEmail,
    orfUserId: row.orfUserId,
    orfUserName: row.orfUserName ?? null,
    matchMethod: row.matchMethod,
    updatedAt: row.updatedAt,
  }));
}

export async function setManualGitLabUserMapping(
  teamId: string,
  instanceKey: string,
  input: { gitlabUserId: number; orfUserId: string | null; expectedInstanceKey?: string },
) {
  if (!instanceKey || (input.expectedInstanceKey && input.expectedInstanceKey !== instanceKey)) {
    throw Object.assign(new Error("GitLab 实例配置已变更，请刷新成员映射后重试"), { statusCode: 409 });
  }
  const now = new Date().toISOString();
  await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(gitLabUserMappings)
      .where(and(
        eq(gitLabUserMappings.teamId, teamId),
        eq(gitLabUserMappings.instanceKey, instanceKey),
        eq(gitLabUserMappings.gitlabUserId, input.gitlabUserId),
      ))
      .limit(1);
    if (!existing) {
      throw Object.assign(new Error("未找到对应的 GitLab 账号记录"), { statusCode: 404 });
    }
    if (input.orfUserId) {
      const [human] = await tx
        .select({ id: users.id })
        .from(teamMembers)
        .innerJoin(users, eq(users.id, teamMembers.userId))
        .where(and(
          eq(teamMembers.teamId, teamId),
          eq(teamMembers.userId, input.orfUserId),
          eq(users.status, "active"),
          isNotNull(users.oryIdentityId),
        ))
        .limit(1);
      if (!human) {
        throw Object.assign(new Error("只能绑定本团队在用成员"), { statusCode: 400 });
      }
      await tx.update(gitLabUserMappings).set({
        orfUserId: null,
        matchMethod: "unmatched",
        updatedAt: now,
      }).where(and(
        eq(gitLabUserMappings.teamId, teamId),
        eq(gitLabUserMappings.instanceKey, instanceKey),
        eq(gitLabUserMappings.orfUserId, input.orfUserId),
        ne(gitLabUserMappings.gitlabUserId, input.gitlabUserId),
      ));
    }

    // Preserve matchMethod="manual" even when orfUserId=null so explicit unbind is never overwritten by auto-match (P2-03).
    await tx.update(gitLabUserMappings).set({
      orfUserId: input.orfUserId,
      matchMethod: "manual",
      updatedAt: now,
    }).where(and(
      eq(gitLabUserMappings.teamId, teamId),
      eq(gitLabUserMappings.instanceKey, instanceKey),
      eq(gitLabUserMappings.gitlabUserId, input.gitlabUserId),
    ));
  });
  return listGitLabUserMappings(teamId, instanceKey);
}
