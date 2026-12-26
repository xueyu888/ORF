import type { ProjectDetails, ProjectPatch, UserRole, UserStatus } from "@orf/contracts/types/orf";

export type ProjectActor = { id: string; role: UserRole };
type ProjectMembership = { id: string; teamId: string; role: string; status: UserStatus; authLinked: boolean };

// Session roles can reflect a different team. Only this team's membership grants project rights.
export function projectActorForTeam(teamId: string, membership?: ProjectMembership): ProjectActor | null {
  if (!membership || membership.teamId !== teamId || membership.status !== "active" || !membership.authLinked) return null;
  return { id: membership.id, role: membership.role === "admin" ? "admin" : "member" };
}

export function canPatchProject(project: Pick<ProjectDetails, "leadUserId">, actor: ProjectActor, patch: ProjectPatch) {
  if (actor.role === "admin") return true;
  return project.leadUserId === actor.id
    && Object.keys(patch).every((key) => key === "summary" || key === "status" || key === "targetDate");
}
