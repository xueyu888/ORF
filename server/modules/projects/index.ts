import { and, desc, eq } from "drizzle-orm";
import { db } from "../../db/client";
import { projects } from "../../db/schema";
import { publishOrfDataInvalidation } from "../../realtime/orfReadModelInvalidations";
import { requireFeedbackReferenceProvider } from "../../references/feedbackReferenceRegistry";
import { runtimeScopeStorageId, type RuntimeScope } from "../../repositories/runtimeScope";
import { makeId } from "../../recordId";
import { localDateString } from "@orf/contracts/utils/date";
import type { OrfProject } from "@orf/contracts/types/orf";

const projectFields = {
  id: projects.id,
  name: projects.name,
  createdAt: projects.createdAt,
  updatedAt: projects.updatedAt,
};

export function listProjects(scope: RuntimeScope): Promise<OrfProject[]> {
  return db.select(projectFields).from(projects)
    .where(eq(projects.teamId, runtimeScopeStorageId(scope)))
    .orderBy(desc(projects.createdAt), desc(projects.id));
}

export async function findProject(scope: RuntimeScope, projectId: string) {
  const id = projectId.trim();
  if (!id) return null;
  const [project] = await db.select({ id: projects.id, name: projects.name }).from(projects)
    .where(and(eq(projects.teamId, runtimeScopeStorageId(scope)), eq(projects.id, id)))
    .limit(1);
  return project ?? null;
}

export type DetachProjectReferences = (
  tx: Pick<typeof db, "update">,
  input: { projectId: string; storageScopeId: string; userId: string },
) => Promise<void>;

export interface CreateProjectInput {
  name: string;
}

export async function createProject(input: CreateProjectInput, context: { scope: RuntimeScope; userId: string }) {
  const name = input.name.trim();
  if (!name) return { status: "invalid" as const };

  const storageScopeId = runtimeScopeStorageId(context.scope);
  const existing = await db.select().from(projects).where(and(eq(projects.teamId, storageScopeId), eq(projects.name, name))).limit(1);
  if (existing[0]) return { status: "duplicate" as const, project: existing[0] };

  const now = localDateString(new Date());
  const id = makeId("project");
  const [project] = await db
    .insert(projects)
    .values({
      id,
      teamId: storageScopeId,
      name,
      createdAt: now,
      updatedAt: now,
      createdBy: context.userId,
      updatedBy: context.userId,
    })
    .returning();

  publishOrfDataInvalidation({
    actorUserId: context.userId,
    models: ["projects"],
    reason: "project.changed",
    target: { id, type: "project" },
    teamId: storageScopeId,
  });

  return { status: "ok" as const, project };
}

export async function deleteProject(
  projectId: string,
  context: { scope: RuntimeScope; userId: string },
  detachReferences: DetachProjectReferences,
) {
  const nextProjectId = projectId.trim();
  if (!nextProjectId) return { status: "notFound" as const };

  const storageScopeId = runtimeScopeStorageId(context.scope);
  const deletedProject = await db.transaction(async (tx) => {
    const [project] = await tx
      .select(projectFields)
      .from(projects)
      .where(and(eq(projects.id, nextProjectId), eq(projects.teamId, storageScopeId)))
      .limit(1)
      .for("update");
    if (!project) return null;

    if (await requireFeedbackReferenceProvider().hasProjectReference(tx, { projectId: nextProjectId, storageScopeId })) {
      return { status: "hasFeedback" as const, project };
    }

    await detachReferences(tx, { projectId: nextProjectId, storageScopeId, userId: context.userId });
    await tx.delete(projects).where(and(eq(projects.id, nextProjectId), eq(projects.teamId, storageScopeId)));
    return { status: "deleted" as const, project };
  });

  if (!deletedProject) return { status: "notFound" as const };
  if (deletedProject.status === "hasFeedback") {
    return deletedProject;
  }

  publishOrfDataInvalidation({
    actorUserId: context.userId,
    models: ["projects"],
    reason: "project.changed",
    target: { id: nextProjectId, type: "project" },
    teamId: storageScopeId,
  });

  return { status: "deleted" as const, project: deletedProject.project };
}
