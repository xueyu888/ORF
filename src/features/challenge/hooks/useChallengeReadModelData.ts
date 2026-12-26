import { useEffect, useMemo, useState } from "react";
import { getMyChallengesData, type TaskManagementData } from "../../../state/apiClient";
import type { OrfState } from "../../../types/orf";
import { mergeUserDisplayProfiles } from "../../../domain/userDisplayProfile";

export type ChallengeReadModelState = OrfState;

export function useChallengeReadModelData(state: OrfState, adminViewingMine: boolean): ChallengeReadModelState {
  const [mine, setMine] = useState<TaskManagementData | null>(null);

  // The default snapshot is already scoped to the member, or to all objectives for an admin.
  useEffect(() => {
    if (!adminViewingMine) return;
    let current = true;
    void getMyChallengesData("mine")
      .then((data) => { if (current) setMine(data); })
      .catch(() => { if (current) setMine(null); });
    return () => { current = false; };
  }, [adminViewingMine, state.comments, state.objectives]);

  return useMemo(() => {
    const source = adminViewingMine ? mine : null;
    const { pendingChallengeApplications: _pending, ...data } = source ?? { pendingChallengeApplications: [] };
    const scoped = source ? {
      ...state,
      ...data,
      userProfiles: mergeUserDisplayProfiles(source.userProfiles, state.userProfiles),
    } : state;
    const ids = new Set(state.projects.map((project) => project.id));
    const objectives = scoped.objectives.map((objective) =>
      objective.projectId && !ids.has(objective.projectId) ? { ...objective, projectId: null } : objective,
    );
    const assigned = new Set(objectives.map((objective) => objective.projectId));
    const projects = adminViewingMine || state.users.find((user) => user.id === state.currentUserId)?.role !== "admin"
      ? state.projects.filter((project) => assigned.has(project.id))
      : state.projects;
    return { ...scoped, objectives, projects };
  }, [adminViewingMine, mine, state]);
}
