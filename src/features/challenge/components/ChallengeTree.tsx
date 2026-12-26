import { clsx } from "clsx";
import { FolderKanban, Plus, Trash2 } from "lucide-react";
import { useConfirmDialog } from "../../../components/ConfirmDialog";
import { IconButton } from "../../../components/ui";
import type { OrfProject } from "../../../types/orf";
import { dropTargetClass, handleRowDragLeave, handleRowDragOver, handleRowDrop, projectDropTargetForEvent } from "../model/challengeDragDrop";
import { groupChallengeGroupsByProject, type ObjectiveProjectGroup } from "../model/projectGroups";
import type { ObjectiveNode } from "../model/types";
import { ObjectiveTreeRow } from "./ObjectiveTreeRow";
import { objectivePanelHasOpenRowMenu, projectSectionDomId, type RowHandlers } from "./treeShared";

export type { RowHandlers } from "./treeShared";

export function ChallengeTree({
  emptyText,
  groups,
  handlers,
  now,
  projects,
  visibleProjects,
}: {
  emptyText: string;
  groups: ObjectiveNode[];
  handlers: RowHandlers;
  now: Date;
  projects: OrfProject[];
  visibleProjects: OrfProject[];
}) {
  const projectGroups = groupChallengeGroupsByProject(groups, visibleProjects);

  return (
    <div className="orf-project-list">
      {projectGroups.map((project) => {
        const hasOpenRowMenu = project.objectives.some((group) => objectivePanelHasOpenRowMenu(group, handlers.openActionId));

        return (
          <div
            key={project.id}
            className={clsx(
              "orf-project-section",
              handlers.dragDrop.dragItem?.type === "objective" && dropTargetClass(handlers.dragDrop.dropTarget, [{ type: "project", projectId: project.projectId }]),
            )}
            data-has-open-row-menu={hasOpenRowMenu ? "true" : undefined}
            data-project-group-id={project.id}
            id={projectSectionDomId(project.id)}
            onDragLeave={(event) => handleRowDragLeave(event, handlers.dragDrop)}
            onDragOver={(event) => handleRowDragOver(event, handlers.dragDrop, projectDropTargetForEvent(handlers.dragDrop.dragItem, project.projectId))}
            onDrop={(event) => handleRowDrop(event, handlers.dragDrop, projectDropTargetForEvent(handlers.dragDrop.dragItem, project.projectId))}
          >
            <ProjectHeader
              canCreateObjective={handlers.canCreateObjective}
              canManageProjects={handlers.canManageProjects}
              onAddObjective={handlers.onAddObjective}
              onDeleteProject={handlers.onDeleteProject}
              project={project}
            />
            {project.objectives.length > 0 && (
              <div className="orf-challenge-columns">
                <span>目标 / 指标 / 行动项 · 积分</span>
                <span>流程</span>
                <span>参与者</span>
                <span>状态</span>
                <span>剩余时间</span>
                <span>截止 / 更新</span>
                <span>进度</span>
                <span>操作</span>
              </div>
            )}
            <div className="orf-project-body">
              {project.objectives.length > 0 ? (
                project.objectives.map((group) => (
                  <ObjectiveTreeRow
                    key={group.objective.id}
                    group={group}
                    handlers={handlers}
                    now={now}
                    projects={projects}
                  />
                ))
              ) : (
                <div className="orf-project-empty">{project.isUnassigned ? "当前没有未归属目标。" : "当前项目还没有目标。"}</div>
              )}
            </div>
          </div>
        );
      })}
      {groups.length === 0 && visibleProjects.length === 0 && <div className="orf-card orf-card-padding orf-challenge-empty orf-text-secondary">{emptyText}</div>}
    </div>
  );
}

function ProjectHeader({
  canCreateObjective,
  canManageProjects,
  onAddObjective,
  onDeleteProject,
  project,
}: {
  canCreateObjective: boolean;
  canManageProjects: boolean;
  onAddObjective: (projectId: string | null) => void;
  onDeleteProject: (projectId: string) => Promise<boolean>;
  project: ObjectiveProjectGroup;
}) {
  const confirm = useConfirmDialog();
  const handleDeleteProject = async () => {
    if (!project.projectId || project.isUnassigned) return;
    const message =
      project.objectiveCount > 0
        ? `删除项目「${project.name}」？项目下 ${project.objectiveCount} 个目标不会删除，会移到“未归属目标”。`
        : `删除项目「${project.name}」？`;
    if (
      !(await confirm({
        title: "删除项目",
        description: message,
        confirmLabel: "删除项目",
        tone: "danger",
      }))
    ) {
      return;
    }
    void onDeleteProject(project.projectId);
  };

  return (
    <div className="orf-project-header">
      <div className="orf-project-heading min-w-0">
        <FolderKanban className="orf-project-heading-icon h-4 w-4" aria-hidden="true" />
        <h2 className="orf-project-title">{project.name}</h2>
        <span className="orf-project-count">{project.objectiveCount} 目标</span>
      </div>
      <div className="orf-project-header-actions">
        {canManageProjects && !project.isUnassigned && project.projectId && (
          <IconButton
            icon={Trash2}
            label={`删除项目${project.name}`}
            size="sm"
            variant="danger"
            type="button"
            onClick={handleDeleteProject}
          />
        )}
        {canCreateObjective && (
          <IconButton
            icon={Plus}
            label={project.isUnassigned ? "新增未归属目标" : `在${project.name}中新增目标`}
            size="sm"
            variant="secondary"
            type="button"
            onClick={() => onAddObjective(project.projectId)}
          />
        )}
      </div>
    </div>
  );
}
