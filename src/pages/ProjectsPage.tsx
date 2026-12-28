import { Activity, AlertTriangle, Archive, ArchiveRestore, ArrowDown, ArrowUp, ArrowUpRight, CalendarDays, CheckCircle2, ChevronRight, Clock, File, FolderKanban, GitBranch, Layers, Milestone, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import type { FeedbackIssueReadModelData } from "@orf/feedback-module/contracts";
import { Dialog } from "../components/primitives/Dialog";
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
const tabs = [
  { id: "issues", label: "问题", icon: Layers },
  { id: "milestones", label: "里程碑", icon: Milestone },
  { id: "resources", label: "资源", icon: File },
  { id: "activity", label: "动态", icon: Activity },
];

function Lead({ id }: { id: string | null }) {
  const { members } = useDirectory();
  const lead = members.find((member) => member.id === id);
  return <span className="pj-lead">
    {lead && <UserAvatar name={lead.name} avatarUrl={lead.avatarUrl} size="sm" frame={false} />}
    {lead?.name ?? (id ? "原负责人" : "未指定")}
  </span>;
}

function Status({ project }: { project: ProjectWithStats }) {
  return <span className="pj-status"><ProjectStatusGlyph status={project.status} />
    {project.archivedAt ? "已归档" : projectStatusLabel[project.status]}</span>;
}

function Distribution({ issueStats: stats }: Pick<ProjectWithStats, "issueStats">) {
  const parts = [
    [stats.resolved, "已解决", "success-text"], [stats.pendingVerification, "待验证", "info-text"],
    [stats.inProgress, "处理中", "warning-text"], [stats.todo, "待办", "border-strong"],
  ] as const;
  const summary = parts.map(([count, name]) => `${name} ${count}`).join(" · ");
  return <div className="pj-stats">
    <div className="pj-rate">
      <span>项目任务解决比例</span>
      <strong>{stats.resolutionRate === null ? "—" :
        `${Math.round(stats.adoptedTotal * stats.resolutionRate)} / ${stats.adoptedTotal} · ${Math.round(100 * stats.resolutionRate)}%`}</strong>
      <span className="pj-triage">待分诊 {stats.triage}</span>
    </div>
    <div className="pj-bar" title={summary} aria-label={summary} role="img">
      {parts.map(([count, name, tone]) => count > 0 &&
        <i key={name} style={{ flex: count, background: `var(--orf-${tone})` }} />)}
    </div>
    <small>阻塞 {stats.blocked} · 无法解决 {stats.cannotResolve}
      {stats.unspecified > 0 && ` · 历史未注明 ${stats.unspecified}`}</small>
  </div>;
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
  const [gitlabGroupPath, setGitlabGroupPath] = useState("develop");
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
        setGitlabGroupPath(res.data.groupPath || "develop");
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [projectId, isAdmin, projects]);

  const list = filter === "archived" ? archive ?? [] : filter === "all" ? [...projects, ...archive ?? []] :
    projects.filter((project) => project.status === "active");
  const project = projects.find((item) => item.id === projectId) ?? archive?.find((item) => item.id === projectId);
  const loading = !projectsLoaded || (loadArchive && !archive && !error);
  if (projectId) return project ? <ProjectOverview key={`${currentUser?.id}-${project.id}`} project={project} /> :
    <div className="pj-empty">{loading ? "正在加载项目…" : error || "项目不存在或不可见"}<Link to="/projects">查看全部项目</Link></div>;

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name")).trim();
    if (!name || saving) return;
    setSaving(true);
    const created = await createProject({ name });
    setSaving(false);
    if (created) navigate(`/projects/${created.id}`, { replace: true });
  }

  return <section className="pj-root">
    <header className="pj-filter">
      <h1>全部项目</h1>
      {Object.entries(filters).map(([key, label]) => <button key={key} aria-pressed={filter === key}
        onClick={() => setParams({ filter: key })}>{label}{key === filter && <small>{list.length}</small>}</button>)}
      <div className="pj-filter-actions">
        {isAdmin && (
          <button type="button" className="pj-action" title="从 GitLab 纳管" aria-label="从 GitLab 纳管" onClick={() => setOnboardOpen(true)}>
            <GitBranch size={14} /><span>从 GitLab 纳管</span>
            {unboundRepoCount > 0 && <span className="pj-unbound-pill">+{unboundRepoCount}</span>}
          </button>
        )}
        {isAdmin && <button type="button" className="pj-action" title="新建项目" aria-label="新建项目"
          onClick={() => setParams({ filter, new: "1" })}><Plus size={15} /><span>新建项目</span></button>}
      </div>
    </header>
    {isAdmin && unboundRepoCount > 0 && (
      <div className="pj-discovery-bar">
        <span><GitBranch size={14} aria-hidden />在 GitLab <code>{gitlabGroupPath}</code> 群组发现 <strong>{unboundRepoCount}</strong> 个尚未纳管的仓库</span>
        <button type="button" onClick={() => setOnboardOpen(true)}>批量纳管仓库</button>
      </div>
    )}
    <div className="pj-scroll">
      {error && <div role="alert">{error}</div>}
      {list.length > 0 && <div className="pj-columns">
        <span>项目</span><span>状态</span><span>负责人</span><span>目标日期</span><span>项目任务解决比例</span>
      </div>}
      {list.map((p) => <Link key={p.id} className="pj-row" to={`/projects/${p.id}`}>
        <div className="pj-name"><ProjectMark id={p.id} size={22} />
          <div>
            <strong>{p.name}</strong>
            <p>{p.summary || "尚未填写交付说明"}</p>
            {Boolean(p.gitlabRepositories?.length) && (
              <div className="pj-repo-tags">
                {p.gitlabRepositories!.slice(0, 3).map((repo) => (
                  <span key={`${repo.instanceKey}:${repo.gitlabProjectId}`} className="pj-repo-tag">
                    <GitBranch size={11} aria-hidden />{repo.gitlabProjectPath}
                  </span>
                ))}
                {p.gitlabRepositories!.length > 3 && <span className="pj-repo-tag">+{p.gitlabRepositories!.length - 3}</span>}
              </div>
            )}
          </div>
        </div>
        <Status project={p} />
        <Lead id={p.leadUserId} />
        <span className="pj-date"><CalendarDays size={14} />{p.targetDate || "未设日期"}</span>
        <Distribution {...p} />
        <ChevronRight className="pj-chevron" size={15} />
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

function ProjectOverview({ project }: { project: ProjectWithStats }) {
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
  const tab = params.get("tab") ?? "issues";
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
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setProgressError("");
    void apiJson<{ updates: ProjectUpdate[] }>(endpoint + "/updates", { signal })
      .then((response) => { if (!signal.aborted) setUpdates(response.updates); })
      .catch(() => { if (!signal.aborted) setProgressError("暂时无法读取项目进展"); });
    return () => controller.abort();
  }, [endpoint, projects]);

  useEffect(() => {
    if (tab !== "activity") return;
    const controller = new AbortController();
    const { signal } = controller;
    setActivityError("");
    const query = new URLSearchParams({ project: project.id, kind: "task", sort: "updated-desc", limit: "20" });
    void apiJson<FeedbackIssueReadModelData>(`/api/issues?${query}`, { signal })
      .then((result) => { if (!signal.aborted) setIssues(result.feedback); })
      .catch(() => { if (!signal.aborted) setActivityError("暂时无法加载任务动态"); });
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
  return <section className="pj-root">
    <header className="pj-overview">
      <div className="pj-title">
        <ProjectMark id={project.id} size={22} />
        <h1 title={project.name}>{project.name}</h1>
        <Status project={project} />
        {canMaintain && (
          <div className="pj-title-actions">
            <button type="button" onClick={() => openModal("edit")} aria-label="编辑项目" title="编辑项目"><Pencil size={15} /></button>
            {isAdmin && <button type="button" onClick={() => openModal("gitlab")} aria-label="管理 GitLab 仓库" title="管理 GitLab 仓库"><GitBranch size={15} /></button>}
            {isAdmin && <button type="button" onClick={() => openModal("archive")} aria-label={archiveAction} title={archiveAction}>
              {project.archivedAt ? <ArchiveRestore size={15} /> : <Archive size={15} />}</button>}
          </div>
        )}
      </div>
      <p>{project.summary || "尚未填写交付说明"}</p>
      <div className="pj-meta">
        <Lead id={project.leadUserId} />
        <span className="pj-date"><CalendarDays size={14} />{project.targetDate ?? "未设目标日期"}</span>
      </div>
      {boundRepos.length > 0 ? (
        <section className="pj-gitlab-health" data-health={overallSyncHealth} aria-label="GitLab 同步健康状态">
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
      ) : isAdmin ? (
        <div className="pj-overview-repos">
          <button type="button" className="pj-repo-action" onClick={() => openModal("gitlab")}>
            <GitBranch size={12} aria-hidden />绑定 GitLab 仓库
          </button>
        </div>
      ) : null}
      <section className="pj-latest">
        <div><span>最新项目进展</span>{canMaintain && <button type="button" onClick={() => openModal("progress")}><Plus size={14} />发布进展</button>}</div>
        {latest && progress(latest)}
        {(!latest || progressError) && <p role={progressError ? "alert" : "status"}>{progressMessage}</p>}
      </section>
    </header>
    <nav className="pj-tabs">
      {tabs.map(({ id, label, icon: Icon }) => <button key={id} aria-pressed={tab === id} onClick={() => {
        const next = new URLSearchParams(params);
        next.set("tab", id);
        setParams(next);
      }}><Icon size={15} />{label}</button>)}
    </nav>
    {tab === "milestones" ? <ProjectMilestones endpoint={endpoint + "/milestones"} canMaintain={canMaintain} /> :
      tab === "resources" ? <div className="pj-scroll pj-content">
      <RelatedResourcesPanel contextId={project.id} contextType="project" title="项目资源" canEdit notify={notify} />
    </div> : tab === "activity" ? <div className="pj-scroll pj-content">
      <h3>进展记录</h3>
      {updates?.map(progress)}
      {!updates?.length && <p>{progressMessage}</p>}
      <h3>最近更新的项目任务</h3>
      {activityError ? <p role="alert">{activityError}</p> : !issues?.length &&
        <p>{issues ? "暂无任务动态" : "正在加载任务动态…"}</p>}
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
    </div> : <div className="pj-issues"><ProjectIssues projectId={project.id} /></div>}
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
        <span className="pj-date"><CalendarDays size={14} />{item.targetDate || "未设目标日期"}
          {item.archivedAt && <small>已归档</small>}
        </span>
      </Link>
      <Distribution issueStats={item.issueStats} />
      {canMaintain && <div role="group" aria-label={item.name + "操作"}>
        <button disabled={saving || !index} aria-label="上移" title="上移"
          onClick={() => void save(item, { sortOrder: items[index - 1].sortOrder })}><ArrowUp size={15} /></button>
        <button disabled={saving || index === items.length - 1} aria-label="下移" title="下移"
          onClick={() => void save(item, { sortOrder: items[index + 1].sortOrder })}><ArrowDown size={15} /></button>
        <button disabled={saving} aria-label="编辑里程碑" title="编辑里程碑"
          onClick={() => setDialog({ mode: "edit", item })}><Pencil size={15} /></button>
        <button disabled={saving} aria-label={item.archivedAt ? "恢复里程碑" : "归档里程碑"} title={item.archivedAt ? "恢复里程碑" : "归档里程碑"}
          onClick={() => void save(item, { archived: !item.archivedAt })}>
          {item.archivedAt ? <ArchiveRestore size={15} /> : <Archive size={15} />}
        </button>
        <button disabled={saving} aria-label="删除里程碑" title="删除里程碑"
          onClick={() => setDialog({ mode: "delete", item })}><Trash2 size={15} /></button>
      </div>}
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
