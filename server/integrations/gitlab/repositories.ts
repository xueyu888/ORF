import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { localDateString } from "@orf/contracts/utils/date";
import { db } from "../../db/client";
import { projectGitLabRepositories, projects } from "../../db/schema";
import { feedbackGitLabStorage, protectedGitLabIssues } from "../../feedback/gitlabStorage";
import { makeId } from "../../recordId";
import type { GitLabOrfChatConfig } from "../gitlab-orf-chat/config";
import { gitLabInstanceKey, listGitLabGroupProjects, type GitLabApiProject } from "./api";

type ProjectGitLabRepositoryRecord = {
  teamId: string;
  instanceKey: string;
  gitlabProjectId: string;
  projectId: string;
  projectName: string;
  gitlabProjectPath: string;
  gitlabProjectUrl: string;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  createdAt: string;
  updatedAt: string;
};

type DiscoverableGitLabRepository = GitLabApiProject & {
  boundProjectId: string | null;
  boundProjectName: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
};

export async function listProjectGitLabRepositories(
  teamId: string,
  options: { instanceKey?: string; projectId?: string } = {},
): Promise<ProjectGitLabRepositoryRecord[]> {
  const conditions = [eq(projectGitLabRepositories.teamId, teamId)];
  if (options.instanceKey) conditions.push(eq(projectGitLabRepositories.instanceKey, options.instanceKey));
  if (options.projectId) conditions.push(eq(projectGitLabRepositories.projectId, options.projectId));

  return db
    .select({
      teamId: projectGitLabRepositories.teamId,
      instanceKey: projectGitLabRepositories.instanceKey,
      gitlabProjectId: projectGitLabRepositories.gitlabProjectId,
      projectId: projectGitLabRepositories.projectId,
      projectName: projects.name,
      gitlabProjectPath: projectGitLabRepositories.gitlabProjectPath,
      gitlabProjectUrl: projectGitLabRepositories.gitlabProjectUrl,
      lastSyncedAt: projectGitLabRepositories.lastSyncedAt,
      lastSyncError: projectGitLabRepositories.lastSyncError,
      createdAt: projectGitLabRepositories.createdAt,
      updatedAt: projectGitLabRepositories.updatedAt,
    })
    .from(projectGitLabRepositories)
    .innerJoin(projects, and(
      eq(projects.teamId, projectGitLabRepositories.teamId),
      eq(projects.id, projectGitLabRepositories.projectId),
    ))
    .where(and(...conditions))
    .orderBy(asc(projectGitLabRepositories.gitlabProjectPath), asc(projectGitLabRepositories.gitlabProjectId));
}

// R3-P1-08, R3-P1-09 & R4-P2-01: reuse caller's tx (`FOR SHARE`) and return binding generation (`createdAt`)
// so unbind + rebind to the SAME project also terminates stale long-running scans cleanly.
export async function getGitLabRepoBinding(
  teamId: string,
  instanceKey: string,
  gitlabProjectId: string,
  tx?: unknown,
): Promise<{ projectId: string; createdAt: string } | null> {
  if (!teamId || !instanceKey || !gitlabProjectId) return null;
  const client = (tx && typeof tx === "object" && "select" in tx ? tx : db) as Pick<typeof db, "select">;
  const query = client
    .select({
      projectId: projectGitLabRepositories.projectId,
      createdAt: projectGitLabRepositories.createdAt,
    })
    .from(projectGitLabRepositories)
    .where(and(
      eq(projectGitLabRepositories.teamId, teamId),
      eq(projectGitLabRepositories.instanceKey, instanceKey),
      eq(projectGitLabRepositories.gitlabProjectId, gitlabProjectId),
    ))
    .limit(1);
  const [row] = tx ? await query.for("share") : await query;
  return row ?? null;
}

export async function getGitLabRepoBindings(
  teamId: string,
  repos: ReadonlyArray<{ readonly instanceKey: string; readonly gitlabProjectId: string }>,
): Promise<Map<string, { projectId: string; createdAt: string }>> {
  const result = new Map<string, { projectId: string; createdAt: string }>();
  if (!teamId || repos.length === 0) return result;

  const deduped = new Map<string, { instanceKey: string; gitlabProjectId: string }>();
  for (const repo of repos) {
    if (!repo.instanceKey || !repo.gitlabProjectId) continue;
    deduped.set(`${repo.instanceKey}\0${repo.gitlabProjectId}`, {
      instanceKey: repo.instanceKey,
      gitlabProjectId: repo.gitlabProjectId,
    });
  }
  if (deduped.size === 0) return result;

  const pairs = Array.from(deduped.values());
  const instanceKeys = pairs.map((pair) => pair.instanceKey);
  const gitlabProjectIds = pairs.map((pair) => pair.gitlabProjectId);

  const rows = await db
    .select({
      instanceKey: projectGitLabRepositories.instanceKey,
      gitlabProjectId: projectGitLabRepositories.gitlabProjectId,
      projectId: projectGitLabRepositories.projectId,
      createdAt: projectGitLabRepositories.createdAt,
    })
    .from(projectGitLabRepositories)
    .where(and(
      eq(projectGitLabRepositories.teamId, teamId),
      sql`(${projectGitLabRepositories.instanceKey}, ${projectGitLabRepositories.gitlabProjectId}) in (select * from unnest(${sql.param(instanceKeys)}::text[], ${sql.param(gitlabProjectIds)}::text[]))`,
    ));

  for (const row of rows) {
    result.set(`${row.instanceKey}\0${row.gitlabProjectId}`, {
      projectId: row.projectId,
      createdAt: row.createdAt,
    });
  }
  return result;
}

export async function listBoundGitLabRepositoriesForInstance(
  instanceKey: string,
): Promise<Array<{ teamId: string; gitlabProjectId: string }>> {
  if (!instanceKey) return [];
  const rows = await db
    .select({
      teamId: projectGitLabRepositories.teamId,
      gitlabProjectId: projectGitLabRepositories.gitlabProjectId,
    })
    .from(projectGitLabRepositories)
    .where(eq(projectGitLabRepositories.instanceKey, instanceKey));
  return rows;
}

export async function findBoundTeamsForGitLabRepo(instanceKey: string, gitlabProjectId: string) {
  if (!instanceKey || !gitlabProjectId) return [];
  return db
    .select({
      teamId: projectGitLabRepositories.teamId,
      projectId: projectGitLabRepositories.projectId,
      gitlabProjectPath: projectGitLabRepositories.gitlabProjectPath,
      gitlabProjectUrl: projectGitLabRepositories.gitlabProjectUrl,
      createdAt: projectGitLabRepositories.createdAt,
    })
    .from(projectGitLabRepositories)
    .where(and(
      eq(projectGitLabRepositories.instanceKey, instanceKey),
      eq(projectGitLabRepositories.gitlabProjectId, gitlabProjectId),
    ));
}

export async function hasProjectGitLabRepositories(
  tx: Pick<typeof db, "select">,
  input: { projectId: string; storageScopeId: string },
): Promise<boolean> {
  const [row] = await tx
    .select({ gitlabProjectId: projectGitLabRepositories.gitlabProjectId })
    .from(projectGitLabRepositories)
    .where(and(
      eq(projectGitLabRepositories.teamId, input.storageScopeId),
      eq(projectGitLabRepositories.projectId, input.projectId),
    ))
    .limit(1);
  return Boolean(row);
}

export type BoundGitLabRepositoryIdentity = {
  instanceKey: string;
  gitlabProjectId: string;
  projectId: string;
  bindingCreatedAt: string;
};

// FOR SHARE cannot lock a missing binding. Serialize creation and cleanup on
// the repository key, acquiring batch keys in the same order across requests.
async function lockRepositoryKeys(
  tx: Pick<typeof db, "execute">, teamId: string, instanceKey: string, ids: string[],
) {
  const keys = ids.map(id => JSON.stringify(["gitlab-binding", teamId, instanceKey, id]));
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(k, 0))
    from unnest(${sql.param(keys)}::text[]) as t(k) order by k collate "C"`);
}

// Always resolve canonical repo id/path/url from current GitLab group on server (P2-06, R2-P2-03) and initialize lastSyncedAt on bind (P1-11).
export async function bindGitLabRepositoryToProject(
  teamId: string,
  userId: string,
  config: GitLabOrfChatConfig,
  input: {
    projectId: string;
    gitlabProjectId: string;
    expectedInstanceKey?: string;
  },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{
  gitlabProjectId: string;
  binding: BoundGitLabRepositoryIdentity;
  repositories: ProjectGitLabRepositoryRecord[];
}> {
  const instanceKey = gitLabInstanceKey(config);
  if (!instanceKey || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
    throw Object.assign(new Error("请先配置 GitLab 实例地址和访问令牌"), { statusCode: 400 });
  }
  if (input.expectedInstanceKey && input.expectedInstanceKey !== instanceKey) {
    throw Object.assign(new Error("GitLab 实例配置已变更，请刷新页面后重试"), { statusCode: 409 });
  }

  const normalizedInput = input.gitlabProjectId.trim();
  const groupProjects = await listGitLabGroupProjects(config, options);
  const canonicalRepo = groupProjects.find((item) => item.id === normalizedInput || item.path === normalizedInput);
  if (!canonicalRepo) {
    throw Object.assign(new Error(`仓库 ${normalizedInput} 不在当前 GitLab 群组（${config.GITLAB_ORF_CHAT_GROUP}）中`), { statusCode: 400 });
  }

  const canonicalId = canonicalRepo.id;
  const now = new Date().toISOString();
  let bindingCreatedAt = now;
  await db.transaction(async (tx) => {
    await lockRepositoryKeys(tx, teamId, instanceKey, [canonicalId]);
    const [project] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.teamId, teamId), eq(projects.id, input.projectId)))
      .limit(1);
    if (!project) {
      throw Object.assign(new Error("目标 ORF 项目不存在"), { statusCode: 404 });
    }

    const [existing] = await tx
      .select({
        projectId: projectGitLabRepositories.projectId,
        createdAt: projectGitLabRepositories.createdAt,
      })
      .from(projectGitLabRepositories)
      .where(and(
        eq(projectGitLabRepositories.teamId, teamId),
        eq(projectGitLabRepositories.instanceKey, instanceKey),
        eq(projectGitLabRepositories.gitlabProjectId, canonicalId),
      ))
      .limit(1);

    if (existing && existing.projectId !== input.projectId) {
      throw Object.assign(new Error("该 GitLab 仓库已绑定到其他 ORF 项目，请先解绑后再切换归属"), { statusCode: 409 });
    }

    if (existing) {
      bindingCreatedAt = existing.createdAt;
      await tx.update(projectGitLabRepositories).set({
        gitlabProjectPath: canonicalRepo.path,
        gitlabProjectUrl: canonicalRepo.url,
        updatedAt: now,
      }).where(and(
        eq(projectGitLabRepositories.teamId, teamId),
        eq(projectGitLabRepositories.instanceKey, instanceKey),
        eq(projectGitLabRepositories.gitlabProjectId, canonicalId),
      ));
      return;
    }

    const [inserted] = await tx.insert(projectGitLabRepositories).values({
      teamId,
      instanceKey,
      gitlabProjectId: canonicalId,
      projectId: input.projectId,
      gitlabProjectPath: canonicalRepo.path,
      gitlabProjectUrl: canonicalRepo.url,
      lastSyncedAt: now,
      createdBy: userId,
      createdAt: sql`clock_timestamp()`,
      updatedAt: now,
    }).returning({ createdAt: projectGitLabRepositories.createdAt });
    if (inserted) bindingCreatedAt = inserted.createdAt;
  });

  return {
    gitlabProjectId: canonicalId,
    binding: {
      instanceKey,
      gitlabProjectId: canonicalId,
      projectId: input.projectId,
      bindingCreatedAt,
    },
    repositories: await listProjectGitLabRepositories(teamId, { instanceKey }),
  };
}

export async function previewGitLabRepositoryCleanup(
  teamId: string, instanceKey: string, projectId: string, gitlabProjectId: string,
) {
  const binding = await getGitLabRepoBinding(teamId, instanceKey, gitlabProjectId);
  if (binding?.projectId !== projectId) {
    throw Object.assign(new Error("未找到该仓库绑定关系"), { statusCode: 404 });
  }
  const counts = await feedbackGitLabStorage.countUneditedIssues(
    { teamId, instanceKey, gitlabProjectId }, protectedGitLabIssues(db),
  );
  return { bindingCreatedAt: binding.createdAt, ...counts };
}

// Verify exact projectId & instanceKey ownership before unbinding (P2-05 / R5-P1-04).
export async function unbindGitLabRepository(
  teamId: string,
  instanceKey: string,
  projectId: string,
  gitlabProjectId: string,
  expectedInstanceKey?: string,
  cleanupUneditedIssues = false,
  expectedBindingCreatedAt?: string,
) {
  if (expectedInstanceKey && expectedInstanceKey !== instanceKey) {
    throw Object.assign(new Error("GitLab 实例配置已变更，请刷新页面后重试"), { statusCode: 409 });
  }
  await db.transaction(async (tx) => {
    await lockRepositoryKeys(tx, teamId, instanceKey, [gitlabProjectId]);
    const [existing] = await tx
      .select({ projectId: projectGitLabRepositories.projectId, createdAt: projectGitLabRepositories.createdAt })
      .from(projectGitLabRepositories)
      .where(and(
        eq(projectGitLabRepositories.teamId, teamId),
        eq(projectGitLabRepositories.instanceKey, instanceKey),
        eq(projectGitLabRepositories.gitlabProjectId, gitlabProjectId),
      ))
      .limit(1)
      .for("update");
    if (!existing) {
      throw Object.assign(new Error("未找到该仓库绑定关系"), { statusCode: 404 });
    }
    if (expectedBindingCreatedAt !== undefined && existing.createdAt !== expectedBindingCreatedAt) {
      throw Object.assign(new Error("该仓库绑定已变更，请刷新后重试"), { statusCode: 409 });
    }
    if (existing.projectId !== projectId) {
      throw Object.assign(new Error("该仓库当前已归属其他 ORF 项目，请刷新后重试"), { statusCode: 409 });
    }
    await tx.delete(projectGitLabRepositories).where(and(
      eq(projectGitLabRepositories.teamId, teamId),
      eq(projectGitLabRepositories.instanceKey, instanceKey),
      eq(projectGitLabRepositories.projectId, projectId),
      eq(projectGitLabRepositories.gitlabProjectId, gitlabProjectId),
    ));
  });

  // Outbound sync locks the issue before reading the binding. Release the
  // binding row before waiting on any issue, including in the cleanup path.
  const unbindCommittedAt = new Date().toISOString();
  const noCleanup = { cleanedIssueCount: 0, skippedIssueCount: 0 };
  const counts = cleanupUneditedIssues ? await db.transaction(async tx => {
    await lockRepositoryKeys(tx, teamId, instanceKey, [gitlabProjectId]);
    if (await getGitLabRepoBinding(teamId, instanceKey, gitlabProjectId, tx)) return noCleanup;
    return feedbackGitLabStorage.cleanupUneditedIssues(
      tx, { teamId, instanceKey, gitlabProjectId }, protectedGitLabIssues(tx), unbindCommittedAt,
    );
  }) : noCleanup;
  return { repositories: await listProjectGitLabRepositories(teamId, { instanceKey }), ...counts };
}

type BatchOnboardInput =
  | { mode: "existing"; projectId: string; gitlabProjectIds: string[]; expectedInstanceKey?: string }
  | { mode: "create_each"; gitlabProjectIds: string[]; expectedInstanceKey?: string }
  | { mode: "create_one"; projectName: string; gitlabProjectIds: string[]; expectedInstanceKey?: string };

export async function batchOnboardGitLabRepositories(
  teamId: string,
  userId: string,
  config: GitLabOrfChatConfig,
  input: BatchOnboardInput,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{
  createdProjectIds: string[];
  boundGitLabProjectIds: string[];
  boundBindings: BoundGitLabRepositoryIdentity[];
  repositories: ProjectGitLabRepositoryRecord[];
}> {
  const instanceKey = gitLabInstanceKey(config);
  if (!instanceKey || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
    throw Object.assign(new Error("请先配置 GitLab 实例和访问令牌"), { statusCode: 400 });
  }
  if (input.expectedInstanceKey && input.expectedInstanceKey !== instanceKey) {
    throw Object.assign(new Error("GitLab 实例配置已变更，请刷新页面后重试"), { statusCode: 409 });
  }
  const uniqueIds = Array.from(new Set(input.gitlabProjectIds.map((id) => id.trim()).filter(Boolean)));
  if (!uniqueIds.length) {
    throw Object.assign(new Error("请至少选择一个 GitLab 仓库"), { statusCode: 400 });
  }

  const groupProjects = await listGitLabGroupProjects(config, options);
  const byId = new Map(groupProjects.map((project) => [project.id, project]));
  const selected = uniqueIds.map((id) => {
    const found = byId.get(id);
    if (!found) {
      throw Object.assign(new Error(`仓库 ${id} 不在当前 GitLab 群组中`), { statusCode: 400 });
    }
    return found;
  });

  const nowIso = new Date().toISOString();
  const today = localDateString(new Date());
  const createdProjectIds: string[] = [];
  const boundGitLabProjectIds: string[] = [];
  const boundBindings: BoundGitLabRepositoryIdentity[] = [];

  await db.transaction(async (tx) => {
    await lockRepositoryKeys(tx, teamId, instanceKey, uniqueIds);
    const [alreadyBound, teamProjects] = await Promise.all([
      tx
        .select({
          gitlabProjectId: projectGitLabRepositories.gitlabProjectId,
          projectId: projectGitLabRepositories.projectId,
          createdAt: projectGitLabRepositories.createdAt,
        })
        .from(projectGitLabRepositories)
        .where(and(
          eq(projectGitLabRepositories.teamId, teamId),
          eq(projectGitLabRepositories.instanceKey, instanceKey),
          inArray(projectGitLabRepositories.gitlabProjectId, uniqueIds),
        )),
      tx.select({ id: projects.id, name: projects.name }).from(projects).where(eq(projects.teamId, teamId)),
    ]);
    const boundByRepoId = new Map(alreadyBound.map((row) => [row.gitlabProjectId, row]));
    const existingNames = new Set(teamProjects.map((p) => p.name));

    let sharedTargetProjectId: string | null = null;
    if (input.mode === "existing") {
      const target = teamProjects.find((p) => p.id === input.projectId);
      if (!target) throw Object.assign(new Error("目标 ORF 项目不存在"), { statusCode: 404 });
      sharedTargetProjectId = target.id;
    } else if (input.mode === "create_one") {
      const trimmedName = input.projectName.trim();
      if (!trimmedName) throw Object.assign(new Error("请填写新项目名称"), { statusCode: 400 });
      // Never silently merge into an existing or archived project (P2-07).
      if (existingNames.has(trimmedName)) {
        throw Object.assign(new Error(`项目「${trimmedName}」已存在，请改名或选择「绑定到已有项目」`), { statusCode: 409 });
      }
      const newId = makeId("project");
      await tx.insert(projects).values({
        id: newId,
        teamId,
        name: trimmedName,
        createdAt: today,
        updatedAt: today,
        createdBy: userId,
        updatedBy: userId,
      });
      existingNames.add(trimmedName);
      createdProjectIds.push(newId);
      sharedTargetProjectId = newId;
    }

    // Disambiguate colliding short names across selected repos using full path (P2-07).
    const shortNameCount = new Map<string, number>();
    for (const repo of selected) {
      const base = repo.name.trim() || repo.path.split("/").pop() || repo.path;
      shortNameCount.set(base, (shortNameCount.get(base) ?? 0) + 1);
    }

    for (const repo of selected) {
      const existingRow = boundByRepoId.get(repo.id);
      if (existingRow) {
        if (input.mode === "existing" && existingRow.projectId === sharedTargetProjectId) {
          boundGitLabProjectIds.push(repo.id);
          boundBindings.push({
            instanceKey,
            gitlabProjectId: repo.id,
            projectId: existingRow.projectId,
            bindingCreatedAt: existingRow.createdAt,
          });
          continue;
        }
        throw Object.assign(new Error(`仓库 ${repo.path} 已绑定到其他项目，请先解绑`), { statusCode: 409 });
      }

      let targetProjectId = sharedTargetProjectId;
      if (input.mode === "create_each") {
        const base = repo.name.trim() || repo.path.split("/").pop() || repo.path;
        const candidateName = (shortNameCount.get(base) ?? 0) > 1 || existingNames.has(base) ? repo.path : base;
        if (existingNames.has(candidateName)) {
          throw Object.assign(new Error(`项目「${candidateName}」已存在，请改用「绑定到已有项目」避免误合并`), { statusCode: 409 });
        }
        const newId = makeId("project");
        await tx.insert(projects).values({
          id: newId,
          teamId,
          name: candidateName,
          summary: `GitLab 仓库 ${repo.path}`,
          createdAt: today,
          updatedAt: today,
          createdBy: userId,
          updatedBy: userId,
        });
        existingNames.add(candidateName);
        createdProjectIds.push(newId);
        targetProjectId = newId;
      }
      if (!targetProjectId) continue;

      const [inserted] = await tx.insert(projectGitLabRepositories).values({
        teamId,
        instanceKey,
        gitlabProjectId: repo.id,
        projectId: targetProjectId,
        gitlabProjectPath: repo.path,
        gitlabProjectUrl: repo.url,
        lastSyncedAt: nowIso,
        createdBy: userId,
        createdAt: sql`clock_timestamp()`,
        updatedAt: nowIso,
      }).returning({ createdAt: projectGitLabRepositories.createdAt });
      boundGitLabProjectIds.push(repo.id);
      boundBindings.push({
        instanceKey,
        gitlabProjectId: repo.id,
        projectId: targetProjectId,
        bindingCreatedAt: inserted?.createdAt ?? nowIso,
      });
    }
  });

  return {
    createdProjectIds,
    boundGitLabProjectIds,
    boundBindings,
    repositories: await listProjectGitLabRepositories(teamId, { instanceKey }),
  };
}

export async function listDiscoverableGitLabRepositories(
  teamId: string,
  config: GitLabOrfChatConfig,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{
  instanceKey: string;
  groupPath: string;
  repositories: DiscoverableGitLabRepository[];
  unboundCount: number;
  error: string | null;
}> {
  const instanceKey = gitLabInstanceKey(config);
  const groupPath = config.GITLAB_ORF_CHAT_GROUP;
  const bound = instanceKey ? await listProjectGitLabRepositories(teamId, { instanceKey }) : [];
  const boundMap = new Map(bound.map((row) => [row.gitlabProjectId, row]));

  if (!instanceKey || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
    return {
      instanceKey,
      groupPath,
      repositories: bound.map((row) => ({
        id: row.gitlabProjectId,
        name: row.gitlabProjectPath.split("/").pop() || row.gitlabProjectId,
        path: row.gitlabProjectPath,
        url: row.gitlabProjectUrl,
        boundProjectId: row.projectId,
        boundProjectName: row.projectName,
        lastSyncedAt: row.lastSyncedAt,
        lastSyncError: row.lastSyncError,
      })),
      unboundCount: 0,
      error: instanceKey ? "未配置 GitLab 访问令牌（GITLAB_ORF_CHAT_ACCESS_TOKEN），无法读取群组仓库列表" : null,
    };
  }

  try {
    const groupProjects = await listGitLabGroupProjects(config, options);
    const seen = new Set<string>();
    const repositories: DiscoverableGitLabRepository[] = groupProjects.map((project) => {
      seen.add(project.id);
      const binding = boundMap.get(project.id);
      return {
        ...project,
        boundProjectId: binding?.projectId ?? null,
        boundProjectName: binding?.projectName ?? null,
        lastSyncedAt: binding?.lastSyncedAt ?? null,
        lastSyncError: binding?.lastSyncError ?? null,
      };
    });
    for (const binding of bound) {
      if (seen.has(binding.gitlabProjectId)) continue;
      repositories.push({
        id: binding.gitlabProjectId,
        name: binding.gitlabProjectPath.split("/").pop() || binding.gitlabProjectId,
        path: binding.gitlabProjectPath,
        url: binding.gitlabProjectUrl,
        boundProjectId: binding.projectId,
        boundProjectName: binding.projectName,
        lastSyncedAt: binding.lastSyncedAt,
        lastSyncError: binding.lastSyncError,
      });
    }
    const unboundCount = repositories.filter((repo) => !repo.boundProjectId).length;
    return { instanceKey, groupPath, repositories, unboundCount, error: null };
  } catch (error) {
    return {
      instanceKey,
      groupPath,
      repositories: bound.map((row) => ({
        id: row.gitlabProjectId,
        name: row.gitlabProjectPath.split("/").pop() || row.gitlabProjectId,
        path: row.gitlabProjectPath,
        url: row.gitlabProjectUrl,
        boundProjectId: row.projectId,
        boundProjectName: row.projectName,
        lastSyncedAt: row.lastSyncedAt,
        lastSyncError: row.lastSyncError,
      })),
      unboundCount: 0,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// Monotonic watermark update scoped by expectedProjectId & expectedBindingCreatedAt (R3-P1-08, R4-P2-01).
export async function markGitLabRepositorySyncStatus(
  teamId: string,
  instanceKey: string,
  gitlabProjectId: string,
  input: { syncedAt?: string; error: string | null; expectedProjectId?: string; expectedBindingCreatedAt?: string },
) {
  const now = new Date().toISOString();
  const conditions = [
    eq(projectGitLabRepositories.teamId, teamId),
    eq(projectGitLabRepositories.instanceKey, instanceKey),
    eq(projectGitLabRepositories.gitlabProjectId, gitlabProjectId),
  ];
  if (input.expectedProjectId) {
    conditions.push(eq(projectGitLabRepositories.projectId, input.expectedProjectId));
  }
  if (input.expectedBindingCreatedAt) {
    conditions.push(eq(projectGitLabRepositories.createdAt, input.expectedBindingCreatedAt));
  }
  await db.update(projectGitLabRepositories).set({
    ...(input.syncedAt
      ? {
          lastSyncedAt: sql`greatest(coalesce(${projectGitLabRepositories.lastSyncedAt}, '-infinity'::timestamptz), ${input.syncedAt}::timestamptz)`,
        }
      : {}),
    lastSyncError: input.error,
    updatedAt: now,
  }).where(and(...conditions));
}
