import {
  AlertTriangle, Archive, ArchiveRestore, ArrowDown, ArrowUp, ArrowUpRight, Ban, CalendarDays,
  CheckCircle2, ChevronRight, CircleHelp, CircleX, Clock, Ellipsis, FolderKanban, GitBranch,
  Pencil, Plus, RefreshCw, ScanLine, Trash2, type LucideIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { FeedbackIssueReadModelData } from "@orf/feedback-module/contracts";
import { projectTab, projectTabs } from "../components/appShellBreadcrumb";
import { Dialog, Popover, Tabs } from "../components/primitives";
import { SelectMenu } from "../components/SelectMenu";
import { UserAvatar } from "../components/UserAvatar";
import { feedbackWebContribution } from "../feedback/feedbackWebContribution";
import { RelatedResourcesPanel } from "../features/drive/RelatedResourcesPanel";
import {
  formatImportSummaryMessage,
  GitLabBatchOnboardDialog,
  ProjectGitLabReposDialog,
  type DiscoverableGitLabResponse,
  type GitLabImportSummary,
} from "../features/projects/GitLabOnboardingDialog";
import { ProjectHealthDot, ProjectMark, ProjectStatusGlyph, projectHealthLabel, projectStatusLabel } from "../features/projects/ProjectGlyphs";
import { useAuthSession, useDirectory, useUiFeedbackActions } from "../state/contexts";
import { ApiError, apiJson } from "../state/api/httpClient";
import type { ApiEnvelope } from "../state/apiClient";
import type { ProjectWithStats } from "../state/useProjects";
import { projectStatusValues, projectUpdateHealthValues, type ProjectMilestone, type ProjectPatch, type ProjectUpdate } from "../types/orf";
import "../styles/pages/projects.css";

const { ProjectIssues, IssueStageGlyph } = feedbackWebContribution;
const filters = { active: "活跃", all: "全部", archived: "已归档" };
type ProjectTab = typeof projectTabs[number]["value"];

function Lead({ id }: { id: string | null }) {
  const { members } = useDirectory();
  if (!id) return null;
  const lead = members.find((member) => member.id === id);
  const name = lead?.name ?? "原负责人";
  return <div className="pj-lead" role="group" title={name} aria-label={`负责人 ${name}`}>
    {lead && <UserAvatar name={name} avatarUrl={lead.avatarUrl} size="sm" frame={false} aria-hidden />}
    <span>{name}</span>
  </div>;
}

function Status({ project }: { project: ProjectWithStats }) {
  return <span className="pj-status">
    {project.archivedAt ? <Archive size={14} /> : <ProjectStatusGlyph status={project.status} />}
    {project.archivedAt ? "已归档" : projectStatusLabel[project.status]}
  </span>;
}

type Stats = ProjectWithStats["issueStats"];

function resolutionProgress({ resolutionRate, adoptedTotal }: Stats) {
  if (resolutionRate === null || !Number.isFinite(resolutionRate) || resolutionRate < 0) return null;
  const rate = Math.min(1, resolutionRate);
  return { percent: `${Math.round(100 * rate)}%`, resolved: Math.round(adoptedTotal * rate) };
}

function ResolutionProgress({ stats }: { stats: Stats }) {
  const progress = resolutionProgress(stats);
  const summary = progress
    ? `已采纳问题解决比例 ${progress.resolved} / ${stats.adoptedTotal} · ${progress.percent}`
    : "暂无解决比例";
  const stages = ([
    ["已解决", stats.resolved], ["待验证", stats.pendingVerification],
    ["处理中", stats.inProgress], ["待办", stats.todo],
  ] as const).filter(([, count]) => count > 0).map(([label, count]) => `${label} ${count}`);
  const details = stages.length ? `${summary}\n阶段分布 · ${stages.join(" · ")}` : summary;
  return <div className="pj-rate" title={details} aria-label={details} role="img">
    {progress && <span className="pj-bar"><i style={{ width: progress.percent }} /></span>}
    {progress?.percent ?? "—"}
  </div>;
}

const riskItems = [
  { field: "triage", label: "待分诊", icon: ScanLine },
  { field: "blocked", label: "阻塞", icon: Ban },
  { field: "cannotResolve", label: "无法解决", icon: CircleX },
  { field: "unspecified", label: "历史未注明", icon: CircleHelp },
] as const;

function Risks({ stats }: { stats: Stats }) {
  return riskItems.map(({ field, label, icon: Icon }) => stats[field] > 0 && (
    <span className="pj-risk" key={field} role="img" aria-label={`${label} ${stats[field]}`} data-risk={field} title={`${label} ${stats[field]}`}>
      <Icon size={13} aria-hidden /><span>{label}</span>{stats[field]}
    </span>
  ));
}

type ProjectAction = {
  label: string;
  icon: LucideIcon;
  run: () => void;
  disabled?: boolean;
  danger?: boolean;
};

function ProjectMenu({ label, actions, disabled }: { label: string; actions: ProjectAction[]; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const id = useId();
  return <>
    <button type="button" ref={anchor} disabled={disabled} className="pj-more" aria-label={label} title={label}
      aria-expanded={open} aria-haspopup="menu" aria-controls={open ? id : undefined}
      onClick={() => setOpen(!open)}
      onKeyDown={event => {
        if (event.key === "ArrowDown") { event.preventDefault(); setOpen(true); }
      }}>
      <Ellipsis size={17} />
    </button>
    <Popover align="end" anchorRef={anchor} open={open} onClose={() => setOpen(false)} role="presentation">
      <div className="pj-menu" id={id} role="menu" aria-label={label}
        onKeyDown={event => {
          if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
          event.preventDefault();
          event.stopPropagation();
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("button:enabled"));
          if (!items.length) return;
          const index = items.findIndex(item => item === document.activeElement);
          const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
            : (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
          items[next].focus();
        }}>
        {actions.map(({ label, icon: Icon, run, disabled, danger }, index) =>
          <button key={label} type="button" role="menuitem" disabled={disabled} data-danger={danger}
            data-autofocus={index === 0} onClick={() => {
              anchor.current?.focus({ preventScroll: true });
              setOpen(false);
              run();
            }}>
            <Icon size={15} />{label}
          </button>)}
      </div>
    </Popover>
  </>;
}

export default function ProjectsPage() {
  const { projectId } = useParams();
  const { projects, projectsLoaded, createProject, refreshProjects } = useDirectory();
  const { isAdmin, currentUser } = useAuthSession();
  const { notify } = useUiFeedbackActions();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [saving, setSaving] = useState(false);
  const [onboardOpen, setOnboardOpen] = useState(false);
  const [unboundRepoCount, setUnboundRepoCount] = useState(0);
  const filter = params.get("filter") ?? "active";
  const [archive, setArchive] = useState<ProjectWithStats[] | null>(null);
  const [error, setError] = useState("");
  const loadArchive = projectId ? projectsLoaded && !projects.some((item) => item.id === projectId) : filter !== "active";
  useEffect(() => {
    setError("");
    if (!loadArchive) return;
    const controller = new AbortController();
    void apiJson<{ projects: ProjectWithStats[] }>("/api/projects?includeArchived=true", { signal: controller.signal })
      .then(({ projects }) => { if (!controller.signal.aborted) setArchive(projects.filter((p) => p.archivedAt)); })
      .catch(() => { if (!controller.signal.aborted) setError("暂时无法加载归档项目"); });
    return () => controller.abort();
  }, [loadArchive, projects]);

  useEffect(() => {
    if (projectId || !isAdmin) return;
    const controller = new AbortController();
    void apiJson<ApiEnvelope<DiscoverableGitLabResponse>>("/api/gitlab/repositories", { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setUnboundRepoCount(res.data.unboundCount);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [projectId, isAdmin, projects]);

  const list = filter === "archived" ? archive ?? [] : filter === "all" ? [...projects, ...archive ?? []] :
    projects.filter((project) => project.status === "active");
  const project = projects.find((item) => item.id === projectId) ?? archive?.find((item) => item.id === projectId);
  const loading = !projectsLoaded || (loadArchive && !archive && !error);
  if (projectId) return project ? <ProjectDetail key={`${currentUser?.id}-${project.id}`} project={project} /> :
    <div className="pj-empty">{loading ? "正在加载项目…" : error || "项目不存在或不可见"}<Link to="/projects">查看全部项目</Link></div>;

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name")).trim();
    if (!name || saving) return;
    setSaving(true);
    const created = await createProject({ name });
    setSaving(false);
    if (created) navigate(`/projects/${encodeURIComponent(created.id)}`, { replace: true });
  }

  return <section className="pj-root">
    <header className="pj-filter">
      <h1>全部项目</h1>
      {Object.entries(filters).map(([key, label]) => <button key={key} aria-pressed={filter === key}
        onClick={() => setParams({ filter: key })}>{label}{key === filter && <small>{list.length}</small>}</button>)}
      <div className="pj-filter-actions">
        {isAdmin && (
          <button type="button" className="pj-action" title={unboundRepoCount ? `GitLab 有 ${unboundRepoCount} 个未纳管仓库` : "从 GitLab 纳管"}
            aria-label="从 GitLab 纳管" onClick={() => setOnboardOpen(true)}>
            <GitBranch size={14} /><span>从 GitLab 纳管</span>
            {unboundRepoCount > 0 && <span className="pj-unbound-pill">+{unboundRepoCount}</span>}
          </button>
        )}
        {isAdmin && <button type="button" className="pj-action" title="新建项目" aria-label="新建项目"
          onClick={() => setParams({ filter, new: "1" })}><Plus size={15} /><span>新建项目</span></button>}
      </div>
    </header>
    <div className="pj-scroll">
      {error && <div role="alert">{error}</div>}
      {list.length > 0 && <div className="pj-columns">
        <span>项目</span><span>状态</span><span>负责人</span><span>已采纳问题解决比例</span><span>目标日期</span>
      </div>}
      {list.map((p) => <Link key={p.id} className="pj-row" to={`/projects/${encodeURIComponent(p.id)}`}>
        <div className="pj-name">
          <ProjectMark id={p.id} size={18} />
          <div className="pj-copy">
            <strong title={p.name}>{p.name}</strong>
            {p.summary?.trim() && <p>{p.summary}</p>}
          </div>
          <Risks stats={p.issueStats} />
        </div>
        <Status project={p} />
        <Lead id={p.leadUserId} />
        <ResolutionProgress stats={p.issueStats} />
        {p.targetDate && <time className="pj-date">{p.targetDate}</time>}
      </Link>)}
      {!list.length && !error && <div className="pj-empty"><FolderKanban size={32} strokeWidth={1.25} />
        {loading ? "加载中…" : filter === "archived" ? "还没有归档的项目" : filter === "active" ? "暂无进行中的项目" : "还没有项目"}</div>}
    </div>
    <Dialog title="新建项目" open={isAdmin && params.has("new")} onClose={() => setParams({ filter })} size="sm">
      <form className="pj-form" onSubmit={create}>
        <label>项目名称<input required autoFocus name="name" placeholder="例如，知识库检索升级" /></label>
        <button type="submit" className="pj-action" disabled={saving}>创建项目</button>
      </form>
    </Dialog>
    <GitLabBatchOnboardDialog
      open={onboardOpen}
      onClose={() => setOnboardOpen(false)}
      projects={projects}
      notify={notify}
      onCompleted={async () => {
        await refreshProjects();
        window.dispatchEvent(new Event("orf:issues-changed"));
      }}
    />
  </section>;
}

function ProjectDetail({ project }: { project: ProjectWithStats }) {
  const { isAdmin, currentUser } = useAuthSession();
  const { members, refreshProjects, projects } = useDirectory();
  const { notify } = useUiFeedbackActions();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const [modal, setModal] = useState<"edit" | "progress" | "archive" | "gitlab" | null>(null);
  const [editStatus, setEditStatus] = useState<ProjectWithStats["status"]>(project.status);
  const [editLead, setEditLead] = useState("");
  const [progressHealth, setProgressHealth] = useState<ProjectUpdate["health"]>(projectUpdateHealthValues[0]);
  const [importingGitLab, setImportingGitLab] = useState(false);
  const [updates, setUpdates] = useState<ProjectUpdate[] | null>(null);
  const [saving, setSaving] = useState(false);
  const [progressError, setProgressError] = useState("");
  const [activityError, setActivityError] = useState("");
  const [issues, setIssues] = useState<FeedbackIssueReadModelData["feedback"] | null>(null);
  const tab = projectTab(params).value;
  const syncSection = useRef<HTMLElement>(null);
  function tabParams(id: ProjectTab) {
    const next = new URLSearchParams(params);
    next.set("tab", id);
    return next;
  }

  useEffect(() => {
    if (location.hash === "#gitlab") syncSection.current?.scrollIntoView({ block: "nearest" });
  }, [location]);

  const canMaintain = isAdmin || currentUser?.id === project.leadUserId;
  const endpoint = `/api/projects/${encodeURIComponent(project.id)}`;
  const latest = updates?.[0];
  const authLinkedMembers = members.filter((member) => member.authLinked);
  const leadOptions = [
    { value: "", label: "未指定", alwaysVisible: true },
    ...authLinkedMembers.map((member) => ({ value: member.id, label: member.name })),
  ];
  const statusOptions = projectStatusValues.map((value) => ({ value, label: projectStatusLabel[value] }));
  const healthOptions = projectUpdateHealthValues.map((value) => ({ value, label: projectHealthLabel[value] }));

  function openModal(next: "edit" | "progress" | "archive" | "gitlab") {
    if (next === "edit") {
      setEditStatus(project.status);
      setEditLead(authLinkedMembers.some((member) => member.id === project.leadUserId) ? (project.leadUserId ?? "") : "");
    } else if (next === "progress") {
      setProgressHealth(latest?.health ?? projectUpdateHealthValues[0]);
    }
    setModal(next);
  }

  const showUpdates = tab === "overview" || tab === "activity";
  useEffect(() => {
    if (!showUpdates) return;
    const controller = new AbortController();
    const { signal } = controller;
    setProgressError("");
    void apiJson<{ updates: ProjectUpdate[] }>(endpoint + "/updates", { signal })
      .then((response) => { if (!signal.aborted) setUpdates(response.updates); })
      .catch(() => { if (!signal.aborted) setProgressError("暂时无法读取项目进展"); });
    return () => controller.abort();
  }, [endpoint, projects, showUpdates]);

  useEffect(() => {
    if (tab !== "activity") return;
    const controller = new AbortController();
    const { signal } = controller;
    setActivityError("");
    const query = new URLSearchParams({ project: project.id, sort: "updated-desc", limit: "20" });
    void apiJson<FeedbackIssueReadModelData>(`/api/issues?${query}`, { signal })
      .then((result) => { if (!signal.aborted) setIssues(result.feedback); })
      .catch(() => { if (!signal.aborted) setActivityError("暂时无法加载问题动态"); });
    return () => controller.abort();
  }, [projects, project.id, tab]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const data = new FormData(event.currentTarget);
    const value = (key: string) => String(data.get(key) ?? "").trim();
    const patch: ProjectPatch = modal === "archive" ? { archived: !project.archivedAt } : {
      summary: value("summary"), targetDate: value("date") || null, status: editStatus,
      ...(isAdmin ? { leadUserId: editLead || null, name: value("name") } : {}),
    };
    setSaving(true);
    try {
      if (modal === "progress") {
        const { update } = await apiJson<{ update: ProjectUpdate }>(endpoint + "/updates", {
          method: "POST", body: JSON.stringify({ health: progressHealth, bodyMarkdown: value("progress") }),
        });
        setUpdates((previous) => [update, ...(previous ?? []).filter((item) => item.id !== update.id)]);
      } else {
        await apiJson(endpoint, { method: "PATCH", body: JSON.stringify(patch) });
      }
      setModal(null);
      notify(modal === "progress" ? "项目进展已发布" : "项目已更新");
      await refreshProjects().catch(() => notify("保存成功，刷新项目目录失败"));
    } catch (error) {
      notify(error instanceof Error ? error.message : "保存失败，请重试");
    } finally {
      setSaving(false);
    }
  }

  function progress(update: ProjectUpdate) {
    return <article className="pj-progress" key={update.id}>
      <div><ProjectHealthDot health={update.health} /><strong>{projectHealthLabel[update.health]}</strong>
        <span>{members.find((m) => m.id === update.authorUserId)?.name ?? "原成员"}</span>
        <time>{update.createdAt.slice(0, 10)}</time></div>
      <p>{update.bodyMarkdown}</p>
    </article>;
  }

  const boundRepos = project.gitlabRepositories ?? [];

  async function importProjectGitLabIssues() {
    if (importingGitLab || boundRepos.length === 0) return;
    setImportingGitLab(true);
    try {
      const res = await apiJson<ApiEnvelope<GitLabImportSummary>>("/api/gitlab/issues/import", {
        method: "POST",
        body: JSON.stringify({
          projectId: project.id,
          includeClosed: false,
          includeNotes: true,
        }),
      });
      notify(formatImportSummaryMessage(res.data));
      window.dispatchEvent(new Event("orf:issues-changed"));
      await refreshProjects().catch(() => notify("同步已完成，刷新项目目录失败"));
    } catch (err) {
      notify(err instanceof Error ? err.message : "同步 GitLab 问题失败");
    } finally {
      setImportingGitLab(false);
    }
  }

  const hasSyncError = boundRepos.some((repo) => repo.lastSyncError || repo.failedCount || repo.conflictCount || repo.failedNoteCount);
  const overallSyncHealth = hasSyncError ? "error"
    : boundRepos.some((repo) => repo.pendingCount) ? "pending"
    : boundRepos.some((repo) => !repo.lastSyncedAt) ? "initial" : "healthy";
  const syncLabel = { error: "存在异常", pending: "待同步", initial: "尚未同步", healthy: "正常" }[overallSyncHealth];
  const SyncIcon = hasSyncError ? AlertTriangle : overallSyncHealth === "healthy" ? CheckCircle2 : Clock;
  const progressMessage = progressError || (updates ? "还没有发布进展" : "正在加载进展…");

  const archiveAction = project.archivedAt ? "恢复项目" : "归档项目";
  const manageActions: ProjectAction[] = [
    { label: "编辑项目", icon: Pencil, run: () => openModal("edit") },
  ];
  if (isAdmin) manageActions.push(
    { label: "管理 GitLab 仓库", icon: GitBranch, run: () => openModal("gitlab") },
    { label: archiveAction, icon: project.archivedAt ? ArchiveRestore : Archive, run: () => openModal("archive") },
  );
  const publish = canMaintain && <button type="button" className="pj-publish" onClick={() => openModal("progress")}>
    <Plus size={14} />发布进展
  </button>;
  const syncHint = `GitLab 同步${syncLabel}，查看仓库详情`;
  return <section className="pj-root">
    <header className="pj-title">
      <ProjectMark id={project.id} size={18} />
      <h1 title={project.name}>{project.name}</h1>
      <Status project={project} />
      <Lead id={project.leadUserId} />
      {boundRepos.length > 0 && <Link className="pj-sync" data-health={overallSyncHealth}
        aria-label={syncHint} title={syncHint} to={`?${tabParams("overview")}#gitlab`}>
        <SyncIcon size={15} />{hasSyncError && <span>同步异常</span>}
      </Link>}
      {canMaintain && <ProjectMenu label="管理项目" actions={manageActions} />}
    </header>
    <Tabs className="pj-tabs" ariaLabel="项目视图" variant="underline" items={projectTabs}
      value={tab} onChange={id => setParams(tabParams(id))} />
    {tab === "overview" && <section className="pj-overview pj-scroll">
      <div className="pj-meta">
        <Lead id={project.leadUserId} />
        {project.targetDate && <span className="pj-date"><CalendarDays size={14} />目标日期 {project.targetDate}</span>}
        <ResolutionProgress stats={project.issueStats} />
        <Risks stats={project.issueStats} />
        {isAdmin && !boundRepos.length && <button type="button" className="pj-repo-action" onClick={() => openModal("gitlab")}>
          <GitBranch size={13} aria-hidden />绑定 GitLab 仓库
        </button>}
      </div>
      {project.summary?.trim() && <p>{project.summary}</p>}
      {boundRepos.length > 0 && (
        <section id="gitlab" ref={syncSection} className="pj-gitlab-health" data-health={overallSyncHealth} aria-label="GitLab 同步健康状态">
          <div className="pj-gitlab-health-head">
            <span className="pj-gitlab-health-title">
              <GitBranch size={13} aria-hidden />
              <strong>GitLab 同步</strong>
              <span className="pj-gitlab-health-state" role="status">
                <SyncIcon size={12} aria-hidden />{syncLabel}
              </span>
            </span>
            {isAdmin && (
              <div className="pj-gitlab-health-actions">
                <button
                  type="button"
                  className="pj-repo-action"
                  disabled={importingGitLab}
                  onClick={() => void importProjectGitLabIssues()}
                >
                  <RefreshCw size={12} aria-hidden />
                  {importingGitLab ? "同步中…" : "立即同步"}
                </button>
                <button type="button" className="pj-repo-action" onClick={() => openModal("gitlab")}>
                  <GitBranch size={12} aria-hidden />
                  管理仓库
                </button>
              </div>
            )}
          </div>
          <ul className="pj-gitlab-health-list">
            {boundRepos.map((repo) => {
              const failedTotal = (repo.failedCount ?? 0) + (repo.failedNoteCount ?? 0);
              const conflictTotal = repo.conflictCount ?? 0;
              const pendingTotal = repo.pendingCount ?? 0;
              const syncedTotal = repo.syncedCount ?? 0;
              const syncTimeLabel = repo.lastSyncedAt ? formatGitLabSyncTime(repo.lastSyncedAt) : "尚未同步";
              const syncTimeTitle = repo.lastSyncedAt
                ? `上次同步：${new Date(repo.lastSyncedAt).toLocaleString("zh-CN")}`
                : "尚未同步";

              return (
                <li
                  key={`${repo.instanceKey}:${repo.gitlabProjectId}`}
                  className="pj-gitlab-health-row"
                >
                  <div className="pj-gitlab-health-row-main">
                    {/^https?:\/\//i.test(repo.gitlabProjectUrl) ? (
                      <a className="pj-repo-tag pj-repo-link" href={repo.gitlabProjectUrl} target="_blank" rel="noreferrer">
                        <GitBranch size={12} aria-hidden />
                        <span>{repo.gitlabProjectPath}</span>
                        <ArrowUpRight size={11} aria-hidden />
                      </a>
                    ) : (
                      <span className="pj-repo-tag">
                        <GitBranch size={12} aria-hidden />
                        <span>{repo.gitlabProjectPath}</span>
                      </span>
                    )}
                    <span className="pj-gitlab-health-time" title={syncTimeTitle}>
                      {repo.lastSyncedAt ? `上次同步 ${syncTimeLabel}` : "尚未同步"}
                    </span>
                    {failedTotal > 0 && <span className="pj-gitlab-health-pill" data-tone="danger">异常 {failedTotal}</span>}
                    {conflictTotal > 0 && <span className="pj-gitlab-health-pill" data-tone="danger">冲突 {conflictTotal}</span>}
                    {pendingTotal > 0 && <span className="pj-gitlab-health-pill" data-tone="warning">待同步 {pendingTotal}</span>}
                    {!repo.lastSyncError && failedTotal === 0 && conflictTotal === 0 && pendingTotal === 0 && syncedTotal > 0 && (
                      <span className="pj-gitlab-health-pill" data-tone="ok">已同步 {syncedTotal}</span>
                    )}
                  </div>
                  {repo.lastSyncError && (
                    <p className="pj-gitlab-health-error" role="alert">
                      <AlertTriangle size={12} aria-hidden />
                      <span>{repo.lastSyncError}</span>
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <section className="pj-latest">
        <header><h3>最新项目进展</h3>{publish}</header>
        {latest && progress(latest)}
        {(!latest || progressError) && <p role={progressError ? "alert" : "status"}>{progressMessage}</p>}
      </section>
    </section>}
    {tab === "milestones" && <ProjectMilestones endpoint={endpoint + "/milestones"} canMaintain={canMaintain} />}
    {tab === "resources" && <div className="pj-scroll pj-content">
      <RelatedResourcesPanel contextId={project.id} contextType="project" title="项目资源" canEdit notify={notify} />
    </div>}
    {tab === "activity" && <div className="pj-scroll pj-content">
      <header><h3>进展记录</h3>{publish}</header>
      {updates?.map(progress)}
      {(!updates?.length || progressError) && <p role={progressError ? "alert" : "status"}>{progressMessage}</p>}
      <h3>最近更新的问题</h3>
      {activityError ? <p role="alert">{activityError}</p> : !issues?.length &&
        <p>{issues ? "暂无问题动态" : "正在加载问题动态…"}</p>}
      {issues?.map((issue) => (
        <Link
          key={issue.id}
          to={`/issues/${encodeURIComponent(issue.issueKey)}`}
          state={{ issueReturn: location.pathname + location.search }}
          className="pj-node"
        >
          <IssueStageGlyph stage={issue.stage} resolution={issue.resolution} /><code>{issue.issueKey}</code>
          <span>{issue.title}</span><time>{issue.updatedAt.slice(0, 10)}</time>
        </Link>
      ))}
    </div>}
    {tab === "issues" && <div className="pj-issues"><ProjectIssues projectId={project.id} /></div>}
    <Dialog open={!!modal && modal !== "gitlab"} title={modal === "edit" ? "编辑交付信息" : modal === "progress" ? "发布项目进展" : archiveAction}
      onClose={() => setModal(null)} size="sm">
      <form onSubmit={save} className="pj-form">
        {modal === "archive" ? <p>{project.archivedAt ? "恢复后，项目将重新出现在项目目录中。" : "归档后，保留全部问题、资源和进展记录。"}</p> :
          modal === "progress" ? <>
            <div className="pj-field">
              <span>健康度</span>
              <SelectMenu
                ariaLabel="健康度"
                value={progressHealth}
                leadingIcon={<ProjectHealthDot health={progressHealth} />}
                options={healthOptions}
                disabled={saving}
                onChange={setProgressHealth}
              />
            </div>
            <label>进展、风险或下一步<textarea name="progress" required autoFocus rows={4} /></label>
          </> : <>
            {isAdmin && <label>项目名称<input name="name" defaultValue={project.name} required /></label>}
            <label>交付说明<textarea autoFocus rows={3} name="summary" defaultValue={project.summary} /></label>
            <div className="pj-field">
              <span>状态</span>
              <SelectMenu
                ariaLabel="状态"
                value={editStatus}
                leadingIcon={<ProjectStatusGlyph status={editStatus} />}
                options={statusOptions}
                disabled={saving}
                onChange={setEditStatus}
              />
            </div>
            {isAdmin && (
              <div className="pj-field">
                <span>负责人</span>
                <SelectMenu
                  ariaLabel="负责人"
                  value={editLead}
                  searchable={authLinkedMembers.length >= 8}
                  searchPlaceholder="搜索负责人"
                  options={leadOptions}
                  disabled={saving}
                  onChange={setEditLead}
                />
              </div>
            )}
            <label>目标日期<input type="date" name="date" defaultValue={project.targetDate ?? ""} /></label>
          </>}
        <button className="pj-action" type="submit" disabled={saving}>{modal === "progress" ? "发布进展" : modal === "archive" ? archiveAction : "保存"}</button>
      </form>
    </Dialog>
    <ProjectGitLabReposDialog
      open={modal === "gitlab"}
      onClose={() => setModal(null)}
      project={project}
      notify={notify}
      onCompleted={refreshProjects}
    />
  </section>;
}

function formatGitLabSyncTime(value: string): string {
  const date = new Date(value);
  const minutes = Math.floor((Date.now() - date.valueOf()) / 60000);
  if (!Number.isFinite(minutes)) return value;
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  if (minutes < 10080) return `${Math.floor(minutes / 1440)} 天前`;
  return date.toLocaleDateString("zh-CN", { month: "short", day: "numeric" });
}

type MilestoneWithStats = ProjectMilestone & Pick<ProjectWithStats, "issueStats">;
type MilestoneDialog = { mode: "create" } | { mode: "edit" | "delete" | "archiveRequired"; item: ProjectMilestone };

function ProjectMilestones({ endpoint, canMaintain }: { endpoint: string; canMaintain: boolean }) {
  const { projects } = useDirectory();
  const { notify } = useUiFeedbackActions();
  const [items, setItems] = useState<MilestoneWithStats[]>();
  const [dialog, setDialog] = useState<MilestoneDialog>();
  const [saving, setSaving] = useState(false);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const current = dialog && dialog.mode !== "create" ? dialog.item : undefined;
  const refresh = () => setRevision(value => value + 1);

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void apiJson<{ milestones: MilestoneWithStats[] }>(endpoint, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setItems(result.milestones); })
      .catch(() => { if (!controller.signal.aborted) setError("无法读取里程碑，点击重试"); });
    return () => controller.abort();
  }, [endpoint, projects, revision]);

  type Patch = Partial<Pick<ProjectMilestone, "name" | "description" | "targetDate" | "sortOrder">> & { archived?: boolean };
  async function save(item: ProjectMilestone | undefined, patch: Patch | null) {
    if (saving) return;
    setSaving(true);
    try {
      await apiJson(item ? endpoint + "/" + encodeURIComponent(item.id) : endpoint, {
        method: !patch ? "DELETE" : item ? "PATCH" : "POST", body: patch ? JSON.stringify(patch) : undefined,
      });
      setDialog(undefined);
      refresh();
      notify(!patch ? "已删除里程碑" : item ? "里程碑已更新" : "已创建里程碑");
    } catch (error) {
      if (!patch && item && error instanceof ApiError && error.status === 409) {
        setDialog({ mode: "archiveRequired", item });
      } else {
        notify(error instanceof Error ? error.message : "保存失败，请重试");
      }
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (dialog?.mode === "delete") return void save(current, null);
    if (dialog?.mode === "archiveRequired") return void save(current, { archived: true });
    const form = new FormData(event.currentTarget);
    const value = (key: string) => String(form.get(key) ?? "").trim();
    if (!value("name")) return notify("请填写里程碑名称");
    void save(current, { name: value("name"), description: value("description"), targetDate: value("targetDate") || null });
  }

  const title = dialog?.mode === "delete" ? "删除里程碑" : dialog?.mode === "archiveRequired" ? "里程碑已有问题关联" :
    current ? "编辑里程碑" : "新建里程碑";
  return <section className="pj-scroll pj-content pj-milestones">
    <header><h3>项目里程碑</h3>
      {canMaintain && <button className="pj-action" onClick={() => setDialog({ mode: "create" })}>
        <Plus size={15} />新建里程碑
      </button>}
    </header>
    {error ? <button onClick={refresh}>{error}</button> :
      !items?.length && <p>{items ? "还没有里程碑" : "正在读取里程碑…"}</p>}
    {items?.map((item, index) => <article key={item.id}>
      <Link to={`?tab=issues&q=${encodeURIComponent("milestone:" + item.id)}`} title="查看关联问题">
        <strong>{item.name} <ChevronRight size={14} /></strong>
        {item.description && <p>{item.description}</p>}
        {(item.targetDate || item.archivedAt) && <span className="pj-date">
          {item.targetDate && <><CalendarDays size={14} />{item.targetDate}</>}
          {item.archivedAt && <small>已归档</small>}
        </span>}
      </Link>
      <div className="pj-milestone-stats">
        <ResolutionProgress stats={item.issueStats} />
        <Risks stats={item.issueStats} />
      </div>
      {canMaintain && <ProjectMenu label={`管理里程碑 ${item.name}`} disabled={saving} actions={[
        { label: "编辑里程碑", icon: Pencil, run: () => setDialog({ mode: "edit", item }) },
        { label: "上移", icon: ArrowUp, disabled: !index,
          run: () => void save(item, { sortOrder: items[index - 1].sortOrder }) },
        { label: "下移", icon: ArrowDown, disabled: index === items.length - 1,
          run: () => void save(item, { sortOrder: items[index + 1].sortOrder }) },
        { label: item.archivedAt ? "恢复里程碑" : "归档里程碑", icon: item.archivedAt ? ArchiveRestore : Archive,
          run: () => void save(item, { archived: !item.archivedAt }) },
        { label: "删除里程碑", icon: Trash2, danger: true, run: () => setDialog({ mode: "delete", item }) },
      ]} />}
    </article>)}
    <Dialog open={!!dialog && canMaintain} title={title} onClose={() => !saving && setDialog(undefined)} size="sm">
      <form className="pj-form" onSubmit={submit}>
        {dialog?.mode === "archiveRequired" ? <p>「{current?.name}」已关联问题，无法删除。{current?.archivedAt ?
          "该里程碑已归档。" : "可改为归档，保留原来的问题及进度。"}</p>
          : dialog?.mode === "delete" ? <p>确定删除「{current?.name}」吗？删除后无法恢复。</p> : <>
            <label>里程碑名称<input name="name" autoFocus required defaultValue={current?.name} /></label>
            <label>说明<textarea name="description" rows={3} defaultValue={current?.description} /></label>
            <label>目标日期<input type="date" name="targetDate" defaultValue={current?.targetDate ?? ""} /></label>
          </>}
        {!(dialog?.mode === "archiveRequired" && current?.archivedAt) && <button type="submit" className="pj-action" disabled={saving}>
          {dialog?.mode === "archiveRequired" ? "改为归档" : dialog?.mode === "delete" ? "确认删除" : "保存"}
        </button>}
      </form>
    </Dialog>
  </section>;
}
