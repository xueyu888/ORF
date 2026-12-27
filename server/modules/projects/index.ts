import { and, desc, eq, isNotNull, isNull } from "drizzle-orm";
import { localDateString } from "@orf/contracts/utils/date";
import type { ProjectDetails, ProjectPatch, ProjectUpdate } from "@orf/contracts/types/orf";
import { db } from "../../db/client";
import { projects, projectUpdates, teamMembers, users } from "../../db/schema";
import { publishOrfDataInvalidation } from "../../realtime/orfReadModelInvalidations";
import { hasArchivedProjectReference } from "../../references/archivedReferences";
import { requireFeedbackReferenceProvider } from "../../references/feedbackReferenceRegistry";
import { runtimeScopeStorageId, type RuntimeScope } from "../../repositories/runtimeScope";
import { makeId } from "../../recordId";
import { canPatchProject, projectActorForTeam } from "./policy";
import { feedbackGitLabStorage } from "../../feedback/gitlabStorage";
import { listProjectGitLabRepositories } from "../../integrations/gitlab/repositories";
import { hasProjectMilestones, listProjectMilestones, writeMilestone, type MilestoneCommand } from "./milestones";

export { hasActiveMilestone } from "./milestones";

type ProjectContext = { scope: RuntimeScope; user: { id: string } };
export type ProjectReferenceCheck = (
  tx: Pick<typeof db, "select">,
  input: { projectId: string; storageScopeId: string },
) => Promise<boolean>;

const projectFields = {
  id: projects.id,
  name: projects.name,
  summary: projects.summary,
  status: projects.status,
  leadUserId: projects.leadUserId,
  targetDate: projects.targetDate,
  archivedAt: projects.archivedAt,
  createdAt: projects.createdAt,
  updatedAt: projects.updatedAt,
};

function projectFilter(scope: RuntimeScope, projectId: string) {
  return and(eq(projects.teamId, runtimeScopeStorageId(scope)), eq(projects.id, projectId));
}

// Historical references need the complete directory even after archiving.
export function listProjects(scope: RuntimeScope, includeArchived = true): Promise<ProjectDetails[]> {
  return db.select(projectFields).from(projects)
    .where(and(eq(projects.teamId, runtimeScopeStorageId(scope)), includeArchived ? undefined : isNull(projects.archivedAt)))
    .orderBy(desc(projects.createdAt), desc(projects.id));
}

export async function findProject(scope: RuntimeScope, projectId: string, database: Pick<typeof db, "select"> = db) {
  const [project] = await database.select(projectFields).from(projects).where(projectFilter(scope, projectId)).limit(1);
  return project ?? null;
}

type EnrichedProjectGitLabRepository = NonNullable<ProjectDetails["gitlabRepositories"]>[number] & {
  syncedCount: number;
  pendingCount: number;
  failedCount: number;
  conflictCount: number;
  failedNoteCount: number;
};

export async function projectsWithIssueStats(scope: RuntimeScope, items: readonly ProjectDetails[]) {
  if (!items.length) return [];
  const teamId = runtimeScopeStorageId(scope);
  const [stats, repos, syncHealth] = await Promise.all([
    requireFeedbackReferenceProvider().getProjectStats(
      { storageScopeId: teamId },
      items.map((project) => project.id),
    ),
    listProjectGitLabRepositories(teamId),
    feedbackGitLabStorage.listProjectGitLabSyncHealth(teamId),
  ]);
  const reposByProject = new Map<string, EnrichedProjectGitLabRepository[]>();
  for (const repo of repos) {
    const health = syncHealth.get(`${repo.instanceKey}\0${repo.gitlabProjectId}`);
    const list = reposByProject.get(repo.projectId) ?? [];
    list.push({
      instanceKey: repo.instanceKey,
      gitlabProjectId: repo.gitlabProjectId,
      gitlabProjectPath: repo.gitlabProjectPath,
      gitlabProjectUrl: repo.gitlabProjectUrl,
      lastSyncedAt: repo.lastSyncedAt,
      lastSyncError: repo.lastSyncError,
      syncedCount: health?.syncedCount ?? 0,
      pendingCount: health?.pendingCount ?? 0,
      failedCount: health?.failedCount ?? 0,
      conflictCount: health?.conflictCount ?? 0,
      failedNoteCount: health?.failedNoteCount ?? 0,
    });
    reposByProject.set(repo.projectId, list);
  }
  return items.map((project) => ({
    ...project,
    gitlabRepositories: reposByProject.get(project.id) ?? [],
    issueStats: stats[project.id],
  }));
}

export async function listProjectsWithMilestones(scope: RuntimeScope) {
  const projects = await listProjects(scope);
  const milestones = await listProjectMilestones(scope, projects.map(p => p.id));
  const byProject = new Map<string, typeof milestones>();
  for (const item of milestones) {
    const group = byProject.get(item.projectId) ?? [];
    group.push(item);
    byProject.set(item.projectId, group);
  }
  return projects.map(project => ({ ...project, milestones: byProject.get(project.id) ?? [] }));
}

export async function milestonesWithIssueStats(scope: RuntimeScope, projectId: string) {
  if (!await findProject(scope, projectId)) return null;
  const milestones = await listProjectMilestones(scope, [projectId]);
  const stats = await requireFeedbackReferenceProvider().getMilestoneStats(
    { storageScopeId: runtimeScopeStorageId(scope) }, milestones.map(item => item.id),
  );
  return milestones.map(item => ({ ...item, issueStats: stats[item.id] }));
}

export async function changeProjectMilestone(projectId: string, command: MilestoneCommand, context: ProjectContext) {
  const { scope, user } = context;
  const outcome = await db.transaction(async tx => {
    const actor = await lockProjectMember(tx, scope, user.id);
    if (!actor) return { status: "forbidden" as const };
    const project = await lockProject(tx, scope, projectId);
    if (!project) return { status: "notFound" as const };
    if (!canPatchProject(project, actor, {})) return { status: "forbidden" as const };
    const milestone = await writeMilestone(tx, runtimeScopeStorageId(scope), projectId, actor.id, command);
    return milestone ? { status: "ok" as const, milestone } : { status: "notFound" as const };
  }).catch((error: unknown) => {
    const cause = error instanceof Error ? error.cause ?? error : error;
    if (cause instanceof Error && "code" in cause) {
      if (cause.code === "23505") return { status: "duplicate" as const };
      if (command.type === "delete" && cause.code === "23503") return { status: "archiveRequired" as const };
    }
    throw error;
  });
  if (outcome.status === "ok") publishProjectChange(context, projectId, ["projects", "feedback"]);
  return outcome;
}

function publishProjectChange(context: ProjectContext, id: string, models: ("projects" | "feedback")[] = ["projects"]) {
  publishOrfDataInvalidation({
    actorUserId: context.user.id,
    models,
    reason: "project.changed",
    target: { id, type: "project" },
    teamId: runtimeScopeStorageId(context.scope),
  });
}

async function lockProjectMember(tx: Pick<typeof db, "select">, scope: RuntimeScope, userId: string) {
  const teamId = runtimeScopeStorageId(scope);
  const [member] = await tx.select({
    id: users.id,
    role: teamMembers.role,
    teamId: teamMembers.teamId,
    status: users.status,
    authLinked: isNotNull(users.oryIdentityId).mapWith(Boolean),
  }).from(teamMembers)
    .innerJoin(users, eq(users.id, teamMembers.userId))
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
    .for("share");
  return projectActorForTeam(teamId, member);
}

export async function createProject(input: { name: string }, context: ProjectContext) {
  const name = input.name.trim();
  if (!name) return { status: "invalid" as const };
  const teamId = runtimeScopeStorageId(context.scope);
  const now = localDateString(new Date());
  const outcome = await db.transaction(async (tx) => {
    const actor = await lockProjectMember(tx, context.scope, context.user.id);
    if (actor?.role !== "admin") return { status: "forbidden" as const };
    const [project] = await tx.insert(projects).values({
      id: makeId("project"),
      teamId,
      name,
      createdAt: now,
      updatedAt: now,
      createdBy: actor.id,
      updatedBy: actor.id,
    }).onConflictDoNothing({ target: [projects.teamId, projects.name] }).returning();
    if (project) return { status: "ok" as const, project };
    const [existing] = await tx.select().from(projects).where(and(eq(projects.teamId, teamId), eq(projects.name, name))).limit(1);
    return { status: "duplicate" as const, project: existing };
  });
  if (outcome.status === "ok") publishProjectChange(context, outcome.project.id);
  return outcome;
}

async function lockProject(tx: Pick<typeof db, "select">, scope: RuntimeScope, id: string) {
  const [project] = await tx.select(projectFields).from(projects).where(projectFilter(scope, id)).for("update");
  return project;
}

export async function patchProject(id: string, patch: ProjectPatch, context: ProjectContext) {
  const { scope, user } = context;
  const outcome = await db.transaction(async (tx) => {
    const actor = await lockProjectMember(tx, scope, user.id);
    if (!actor) return { status: "forbidden" as const };
    const project = await lockProject(tx, scope, id);
    if (!project) return { status: "notFound" as const };
    if (!canPatchProject(project, actor, patch)) return { status: "forbidden" as const };
    if (patch.leadUserId && !await lockProjectMember(tx, scope, patch.leadUserId)) return { status: "invalidLead" as const };
    const { archived, ...fields } = patch;
    const [updated] = await tx.update(projects).set({
      ...fields,
      archivedAt: archived === undefined ? undefined : archived ? project.archivedAt ?? new Date().toISOString() : null,
      updatedBy: user.id,
      updatedAt: localDateString(new Date()),
    }).where(projectFilter(scope, id)).returning(projectFields);
    return { status: "ok" as const, project: updated };
  }).catch((error: unknown) => {
    const cause = error instanceof Error ? error.cause ?? error : error;
    if (cause instanceof Error && "code" in cause && cause.code === "23505") {
      return { status: "duplicate" as const };
    }
    throw error;
  });
  if (outcome.status === "ok") publishProjectChange(context, id);
  return outcome;
}

function updateFilter(scope: RuntimeScope, projectId: string) {
  return and(eq(projectUpdates.teamId, runtimeScopeStorageId(scope)), eq(projectUpdates.projectId, projectId));
}

export async function listProjectUpdates(scope: RuntimeScope, projectId: string): Promise<ProjectUpdate[] | null> {
  if (!await findProject(scope, projectId)) return null;
  return db.select().from(projectUpdates).where(updateFilter(scope, projectId))
    .orderBy(desc(projectUpdates.createdAt), desc(projectUpdates.id));
}

export async function publishProjectUpdate(projectId: string, input: Pick<ProjectUpdate, "health" | "bodyMarkdown">, context: ProjectContext) {
  const { scope, user } = context;
  const outcome = await db.transaction(async (tx) => {
    const actor = await lockProjectMember(tx, scope, user.id);
    if (!actor) return { status: "forbidden" as const };
    const project = await lockProject(tx, scope, projectId);
    if (!project) return { status: "notFound" as const };
    if (actor.role !== "admin" && project.leadUserId !== actor.id) return { status: "forbidden" as const };
    const now = new Date().toISOString();
    const [update] = await tx.insert(projectUpdates).values({
      id: makeId("project-update"),
      teamId: runtimeScopeStorageId(scope),
      projectId,
      authorUserId: user.id,
      health: input.health,
      bodyMarkdown: input.bodyMarkdown,
      createdAt: now,
      updatedAt: now,
    }).returning();
    return { status: "ok" as const, update };
  });
  if (outcome.status === "ok") publishProjectChange(context, projectId);
  return outcome;
}

export async function deleteProject(projectId: string, context: ProjectContext, referenceChecks: readonly ProjectReferenceCheck[]) {
  const { scope, user } = context;
  const reference = { projectId, storageScopeId: runtimeScopeStorageId(scope) };
  const outcome = await db.transaction(async (tx) => {
    const actor = await lockProjectMember(tx, scope, user.id);
    if (actor?.role !== "admin") return { status: "forbidden" as const };
    const project = await lockProject(tx, scope, projectId);
    if (!project) return { status: "notFound" as const };
    if (await hasProjectMilestones(tx, reference.storageScopeId, projectId)) {
      return { status: "inUse" as const, project };
    }
    const [update] = await tx.select({ id: projectUpdates.id }).from(projectUpdates).where(updateFilter(scope, projectId)).limit(1);
    if (await hasArchivedProjectReference(tx, projectId) || await requireFeedbackReferenceProvider().hasProjectReference(tx, reference)) {
      return { status: "archiveRequired" as const, project };
    }
    if (update) {
      return { status: "inUse" as const, project };
    }
    for (const hasReference of referenceChecks) {
      if (await hasReference(tx, reference)) return { status: "inUse" as const, project };
    }
    await tx.delete(projects).where(projectFilter(scope, projectId));
    return { status: "deleted" as const, project };
  });
  if (outcome.status === "deleted") publishProjectChange(context, projectId);
  return outcome;
}
