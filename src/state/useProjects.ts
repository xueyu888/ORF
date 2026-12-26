import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FeedbackProjectStats } from "@orf/feedback-module/contracts";
import type { OrfProject, ProjectDetails } from "../types/orf";
import { apiJson, apiRequest } from "./api/httpClient";
import { getActiveAuthSessionSnapshot, isAuthSessionSnapshotCurrent } from "./authSessionGuard";
import { businessMutationFailureMessage } from "./orfProviderMutationMessages";
import { useDirectorySynchronization } from "./useDirectorySynchronization";

export type ProjectWithStats = ProjectDetails & { issueStats: FeedbackProjectStats };

const emptyProjects: ProjectWithStats[] = [];

type ProjectDirectoryOptions = {
  connectionEpoch: number;
  invalidationKey: string;
  isAdmin: boolean;
  notify: (message: string) => void;
  userId: string | null;
};

export function useProjects({ connectionEpoch, invalidationKey, isAdmin, notify, userId }: ProjectDirectoryOptions) {
  const [projects, setProjects] = useState<ProjectWithStats[] | null>(null);
  const requestVersion = useRef(0);
  const refreshProjects = useCallback(async () => {
    const session = getActiveAuthSessionSnapshot();
    const version = ++requestVersion.current;
    const response = await apiJson<{ projects: ProjectWithStats[] }>("/api/projects");
    if (isAuthSessionSnapshotCurrent(session) && version === requestVersion.current) {
      setProjects(response.projects);
    }
  }, []);
  const sync = useDirectorySynchronization({
    connectionEpoch, invalidationKey, refresh: refreshProjects, refreshOnFocus: false, userId,
  });

  useEffect(() => {
    if (sync.status === "retrying" && sync.attempt === 1) notify("项目目录暂时无法更新，正在自动重试");
  }, [notify, sync.attempt, sync.status]);

  const actions = useMemo(() => {
    async function mutate<T>(request: () => Promise<T>, success: string, failure: string) {
      const session = getActiveAuthSessionSnapshot();
      let result: T;
      try {
        result = await request();
      } catch (error) {
        if (isAuthSessionSnapshotCurrent(session)) notify(businessMutationFailureMessage(error, failure));
        return null;
      }
      if (!isAuthSessionSnapshotCurrent(session)) return null;
      try {
        await refreshProjects();
        if (isAuthSessionSnapshotCurrent(session)) notify(success);
      } catch (error) {
        if (isAuthSessionSnapshotCurrent(session)) notify(businessMutationFailureMessage(error, success + "，但项目目录刷新失败"));
      }
      return isAuthSessionSnapshotCurrent(session) ? result : null;
    }
    return {
      async createProject(input: Pick<OrfProject, "name">) {
        if (!isAdmin) {
          notify("只有指挥官可以创建项目");
          return null;
        }
        const data = await mutate(
          () => apiJson<{ project: OrfProject }>("/api/projects", { method: "POST", body: JSON.stringify(input) }),
          "项目已创建", "项目创建失败",
        );
        return data?.project ?? null;
      },
      async deleteProject(projectId: string) {
        if (!isAdmin) {
          notify("只有指挥官可以删除项目");
          return false;
        }
        return Boolean(await mutate(
          () => apiRequest(`/api/projects/${encodeURIComponent(projectId)}`, { method: "DELETE" }).then(() => true),
          "项目已删除", "项目删除失败，已使用的项目请归档",
        ));
      },
    };
  }, [isAdmin, notify, refreshProjects]);

  return { projects: projects ?? emptyProjects, projectsLoaded: projects !== null, refreshProjects, ...actions };
}
