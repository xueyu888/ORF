import { Check, Download, GitBranch, Loader2, Unlink } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Dialog } from "../../components/primitives/Dialog";
import { ApiError, apiJson, type ApiEnvelope } from "../../state/apiClient";
import type { ProjectWithStats } from "../../state/useProjects";
import "./gitLabOnboardingDialog.css";

export type DiscoverableGitLabRepo = {
  id: string;
  name: string;
  path: string;
  url: string;
  boundProjectId: string | null;
  boundProjectName: string | null;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
};

export type GitLabImportSummary = {
  scanned: number;
  created: number;
  updated: number;
  unchanged: number;
  conflicts: number;
  notesSynced: number;
  truncated?: boolean;
  errors: string[];
};

export type DiscoverableGitLabResponse = {
  instanceKey: string;
  groupPath: string;
  repositories: DiscoverableGitLabRepo[];
  unboundCount: number;
  error: string | null;
};

export function formatImportSummaryMessage(result: GitLabImportSummary) {
  const parts = [
    `扫描 ${result.scanned} 条`,
    `新增 ${result.created} 条`,
    `更新 ${result.updated} 条`,
  ];
  if (result.notesSynced > 0) parts.push(`同步讨论 ${result.notesSynced} 条`);
  if (result.conflicts > 0) parts.push(`冲突 ${result.conflicts} 条`);
  if (result.truncated) parts.push("仍有分页剩余未导入");
  if (result.errors.length > 0) parts.push(`异常 ${result.errors.length} 项`);
  return `GitLab 导入完成：${parts.join("，")}`;
}

const importHint = "默认仅绑定仓库用于 MR/Commit 联动与按需关联，勾选后才批量导入当前打开的历史 Issue";

type CleanupPreview = { bindingCreatedAt: string; cleanableIssueCount: number; skippedIssueCount: number };
export function GitLabUnbindDialog({ repo, instanceKey, notify, onClose, onCompleted }: {
  repo: DiscoverableGitLabRepo;
  instanceKey: string;
  notify: (message: string) => void;
  onClose: () => void;
  onCompleted: () => Promise<void>;
}) {
  const endpoint = `/api/projects/${encodeURIComponent(repo.boundProjectId!)}/gitlab-repositories/${encodeURIComponent(repo.id)}`;
  const [preview, setPreview] = useState<CleanupPreview>();
  const [cleanupUneditedIssues, setCleanup] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void apiJson<ApiEnvelope<CleanupPreview>>(endpoint, { cache: "no-store", signal })
      .then(({ data }) => {
        if (signal.aborted) return;
        if (!data.bindingCreatedAt) throw new Error("未取得仓库绑定时间，请刷新后重试");
        setPreview(data);
      })
      .catch(err => { if (!signal.aborted) setError(err instanceof Error ? err.message : "解绑预览失败，请重试"); });
    return () => controller.abort();
  }, [endpoint]);

  async function confirm() {
    if (busy || !preview) return;
    setBusy(true);
    setError("");
    const query = instanceKey ? `?instanceKey=${encodeURIComponent(instanceKey)}` : "";
    try {
      const { data } = await apiJson<ApiEnvelope<{ cleanedIssueCount: number; skippedIssueCount: number }>>(
        endpoint + query, { method: "DELETE", body: JSON.stringify({ cleanupUneditedIssues, expectedBindingCreatedAt: preview.bindingCreatedAt }) },
      );
      const kept = cleanupUneditedIssues ? data.skippedIssueCount : preview.cleanableIssueCount + preview.skippedIssueCount;
      notify(`已解绑 GitLab 仓库，清理 ${data.cleanedIssueCount} 条，保留 ${kept} 条${cleanupUneditedIssues ? "" : "（按预览）"}`);
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        setPreview(undefined);
        setCleanup(false);
        setError(err.message.includes("刷新") ? err.message : "该仓库绑定已变更，请刷新后重试");
      } else setError(err instanceof Error ? err.message : "解绑失败");
      setBusy(false);
      return;
    }
    onClose();
    await onCompleted().catch(() => notify("已解绑，刷新项目目录失败，请重新加载"));
  }

  return <Dialog open title="确认解绑 GitLab 仓库" onClose={() => !busy && onClose()} size="md">
    <div className="pj-gitlab-modal">
      <strong>{repo.path}</strong>
      {error && <div className="pj-gitlab-error" role="alert">{error}</div>}
      {preview ? <>
        <p className="pj-gitlab-desc" role="status">可清理纯镜像 {preview.cleanableIssueCount} 条，受保护跳过 {preview.skippedIssueCount} 条。默认保留全部问题。</p>
        <label className="pj-gitlab-checkbox">
          <input type="checkbox" checked={cleanupUneditedIssues} disabled={busy || !preview.cleanableIssueCount}
            onChange={event => setCleanup(event.target.checked)} />
          <span>同时清理该仓库导入且未在 ORF 编辑或评论过的纯镜像问题（{preview.cleanableIssueCount} 条）</span>
        </label>
      </> : !error && <p role="status">正在检查可清理的问题…</p>}
      <div className="pj-gitlab-modal-foot">
        <button type="button" className="pj-gitlab-link-btn" disabled={busy} onClick={onClose}>取消</button>
        <button type="button" className="pj-gitlab-danger-btn" disabled={busy || !preview} onClick={() => void confirm()}>
          {busy ? "解绑中…" : cleanupUneditedIssues ? "确认解绑并清理" : "确认解绑"}
        </button>
      </div>
    </div>
  </Dialog>;
}

export function GitLabBatchOnboardDialog({
  open,
  onClose,
  projects,
  onCompleted,
  notify,
}: {
  open: boolean;
  onClose: () => void;
  projects: readonly ProjectWithStats[];
  onCompleted: () => Promise<void> | void;
  notify: (message: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [data, setData] = useState<DiscoverableGitLabResponse | null>(null);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [mode, setMode] = useState<"create_each" | "existing" | "create_one">("create_each");
  const [targetProjectId, setTargetProjectId] = useState("");
  const [newProjectName, setNewProjectName] = useState("");
  const [importOpenIssues, setImportOpenIssues] = useState(false);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setLoading(true);
    setSelectedIds([]);
    setImportOpenIssues(false);
    setError("");
    void apiJson<ApiEnvelope<DiscoverableGitLabResponse>>("/api/gitlab/repositories", { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        setData(res.data);
        setSelectedIds(res.data.repositories.filter((r) => !r.boundProjectId).map((r) => r.id));
        if (!targetProjectId && projects.length > 0) setTargetProjectId(projects[0].id);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "无法读取 GitLab 仓库列表");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [open]);

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    const list = data?.repositories ?? [];
    if (!keyword) return list;
    return list.filter((repo) => repo.path.toLowerCase().includes(keyword) || repo.name.toLowerCase().includes(keyword));
  }, [data, search]);

  const unboundRepos = useMemo(() => (data?.repositories ?? []).filter((repo) => !repo.boundProjectId), [data]);

  function toggleRepo(id: string) {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]));
  }

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (submitting || selectedIds.length === 0) return;
    if (mode === "existing" && !targetProjectId) {
      notify("请选择目标 ORF 项目");
      return;
    }
    if (mode === "create_one" && !newProjectName.trim()) {
      notify("请填写新项目名称");
      return;
    }

    setSubmitting(true);
    setError("");
    try {
      const instanceKeyField = data?.instanceKey ? { instanceKey: data.instanceKey } : {};
      const body =
        mode === "existing"
          ? { mode, projectId: targetProjectId, ...instanceKeyField, gitlabProjectIds: selectedIds, importOpenIssues }
          : mode === "create_one"
            ? { mode, projectName: newProjectName.trim(), ...instanceKeyField, gitlabProjectIds: selectedIds, importOpenIssues }
            : { mode, ...instanceKeyField, gitlabProjectIds: selectedIds, importOpenIssues };
      const res = await apiJson<ApiEnvelope<{
        boundGitLabProjectIds: string[];
        createdProjectIds: string[];
        importResult: GitLabImportSummary | null;
      }>>("/api/gitlab/repositories/batch-onboard", {
        method: "POST",
        body: JSON.stringify(body),
      });
      await onCompleted();
      if (res.data.importResult) {
        notify(`已纳管 ${res.data.boundGitLabProjectIds.length} 个仓库。${formatImportSummaryMessage(res.data.importResult)}`);
      } else {
        notify(`已纳管 ${res.data.boundGitLabProjectIds.length} 个 GitLab 仓库`);
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "纳管仓库失败");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} title="从 GitLab 批量纳管仓库" onClose={() => !submitting && onClose()} size="md">
      <form className="pj-gitlab-modal" onSubmit={(event) => void handleSubmit(event)}>
        <p className="pj-gitlab-desc">
          同一仓库只能归属一个 ORF 项目。
        </p>
        {error && <div className="pj-gitlab-error" role="alert">{error}</div>}
        {data?.error && <div className="pj-gitlab-error" role="alert">读取群组仓库失败：{data.error}</div>}

        <div className="pj-gitlab-toolbar">
          <input
            type="search"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={`搜索 ${data?.groupPath ?? "develop"} 群组下的仓库…`}
            aria-label="搜索 GitLab 仓库"
          />
          <button
            type="button"
            className="pj-gitlab-link-btn"
            disabled={loading || unboundRepos.length === 0}
            onClick={() => setSelectedIds(unboundRepos.map((repo) => repo.id))}
          >
            全选未纳管 ({unboundRepos.length})
          </button>
          <button
            type="button"
            className="pj-gitlab-link-btn"
            disabled={selectedIds.length === 0}
            onClick={() => setSelectedIds([])}
          >
            清空
          </button>
        </div>

        <div className="pj-gitlab-repo-list" role="group" aria-label="GitLab 仓库列表">
          {loading ? (
            <div className="pj-gitlab-loading"><Loader2 size={15} className="spin" /> 正在读取 GitLab 仓库…</div>
          ) : filtered.length === 0 ? (
            <div className="pj-gitlab-loading">
              {!data?.instanceKey && !data?.error ? "尚未配置 GitLab 实例地址（GITLAB_URL）与访问令牌" : "没有匹配的仓库"}
            </div>
          ) : (
            filtered.map((repo) => {
              const bound = Boolean(repo.boundProjectId);
              const checked = selectedIds.includes(repo.id);
              return (
                <label key={repo.id} className="pj-gitlab-repo-item" data-bound={bound}>
                  <input
                    type="checkbox"
                    disabled={bound || submitting}
                    checked={bound ? false : checked}
                    onChange={() => toggleRepo(repo.id)}
                  />
                  <div className="pj-gitlab-repo-info">
                    <strong><GitBranch size={13} aria-hidden />{repo.path}</strong>
                    {bound ? (
                      <small className="pj-gitlab-bound-tag"><Check size={12} /> 已归属「{repo.boundProjectName}」</small>
                    ) : (
                      <small>未纳管</small>
                    )}
                  </div>
                </label>
              );
            })
          )}
        </div>

        <div className="pj-gitlab-mode">
          <label>
            归属方式
            <select value={mode} disabled={submitting} onChange={(event) => setMode(event.target.value as typeof mode)}>
              <option value="create_each">为每个选中仓库自动创建同名 ORF 项目</option>
              <option value="existing">全部绑定到一个已有 ORF 项目</option>
              <option value="create_one">合并创建一个新的 ORF 项目并绑定</option>
            </select>
          </label>
          {mode === "existing" && (
            <label>
              目标 ORF 项目
              <select value={targetProjectId} disabled={submitting} onChange={(event) => setTargetProjectId(event.target.value)}>
                <option value="">请选择项目…</option>
                {projects.filter((p) => !p.archivedAt).map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </label>
          )}
          {mode === "create_one" && (
            <label>
              新项目名称
              <input
                value={newProjectName}
                disabled={submitting}
                onChange={(event) => setNewProjectName(event.target.value)}
                placeholder="例如：AIO 产品线"
              />
            </label>
          )}
        </div>

        <label className="pj-gitlab-checkbox">
          <input
            type="checkbox"
            checked={importOpenIssues}
            disabled={submitting}
            onChange={(event) => setImportOpenIssues(event.target.checked)}
          />
          <span>{importHint}</span>
        </label>

        <div className="pj-gitlab-modal-foot">
          <small>已选 {selectedIds.length} 个仓库</small>
          <button type="submit" className="pj-action" disabled={loading || submitting || selectedIds.length === 0}>
            {submitting ? "纳管中…" : importOpenIssues ? "确认纳管并导入问题" : "确认纳管"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function ProjectGitLabReposDialog({
  open,
  onClose,
  project,
  onCompleted,
  notify,
}: {
  open: boolean;
  onClose: () => void;
  project: ProjectWithStats;
  onCompleted: () => Promise<void> | void;
  notify: (message: string) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [data, setData] = useState<DiscoverableGitLabResponse | null>(null);
  const [selectedRepoId, setSelectedRepoId] = useState("");
  const [importOnBind, setImportOnBind] = useState(false);
  const [unbind, setUnbind] = useState<DiscoverableGitLabRepo>();
  const [error, setError] = useState("");

  async function load(signal?: AbortSignal) {
    setLoading(true);
    setError("");
    try {
      const res = await apiJson<ApiEnvelope<DiscoverableGitLabResponse>>("/api/gitlab/repositories", { signal });
      if (!signal?.aborted) setData(res.data);
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : "读取 GitLab 仓库失败");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }

  useEffect(() => {
    if (!open) return;
    setSelectedRepoId("");
    setImportOnBind(false);
    setUnbind(undefined);
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [open, project.id]);

  const boundHere = useMemo(
    () => (data?.repositories ?? []).filter((repo) => repo.boundProjectId === project.id),
    [data, project.id],
  );
  const available = useMemo(
    () => (data?.repositories ?? []).filter((repo) => !repo.boundProjectId),
    [data],
  );
  const pickedAvailable = useMemo(
    () => available.find((repo) => repo.id === selectedRepoId) ?? null,
    [available, selectedRepoId],
  );

  async function handleBind() {
    if (!pickedAvailable || loading || busy) return;
    setBusy(true);
    setError("");
    try {
      const res = await apiJson<ApiEnvelope<{ importResult: GitLabImportSummary | null }>>(
        `/api/projects/${encodeURIComponent(project.id)}/gitlab-repositories`,
        {
          method: "POST",
          body: JSON.stringify({
            gitlabProjectId: pickedAvailable.id,
            ...(data?.instanceKey ? { instanceKey: data.instanceKey } : {}),
            importOpenIssues: importOnBind,
          }),
        },
      );
      setSelectedRepoId("");
      setImportOnBind(false);
      if (res.data.importResult) window.dispatchEvent(new Event("orf:issues-changed"));
      await Promise.all([load(), onCompleted()]);
      notify(res.data.importResult ? `已绑定仓库。${formatImportSummaryMessage(res.data.importResult)}` : "已绑定 GitLab 仓库");
    } catch (err) {
      setError(err instanceof Error ? err.message : "绑定失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleImport(includeClosed: boolean) {
    if (busy || boundHere.length === 0) return;
    setBusy(true);
    setError("");
    try {
      const res = await apiJson<ApiEnvelope<GitLabImportSummary>>("/api/gitlab/issues/import", {
        method: "POST",
        body: JSON.stringify({
          projectId: project.id,
          ...(data?.instanceKey ? { instanceKey: data.instanceKey } : {}),
          gitlabProjectIds: boundHere.map((repo) => repo.id),
          includeClosed,
          includeNotes: true,
        }),
      });
      await Promise.all([load(), onCompleted()]);
      notify(formatImportSummaryMessage(res.data));
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (err) {
      setError(err instanceof Error ? err.message : "导入失败");
    } finally {
      setBusy(false);
    }
  }

  if (open && unbind && data) return <GitLabUnbindDialog repo={unbind} instanceKey={data.instanceKey} notify={notify}
    onClose={() => setUnbind(undefined)} onCompleted={async () => { await Promise.all([load(), onCompleted()]); }} />;

  return (
    <Dialog open={open} title={`管理 GitLab 仓库 · ${project.name}`} onClose={() => !busy && onClose()} size="md">
      <div className="pj-gitlab-modal">
        {error && <div className="pj-gitlab-error" role="alert">{error}</div>}
        {data?.error && <div className="pj-gitlab-error" role="alert">读取群组仓库失败：{data.error}</div>}
        <div className="pj-gitlab-add-row">
          <select value={selectedRepoId} disabled={loading || busy} onChange={(event) => setSelectedRepoId(event.target.value)}>
            <option value="">{loading ? "正在加载仓库…" : available.length ? "选择要绑定到此项目的 GitLab 仓库…" : "暂无未纳管仓库"}</option>
            {available.map((repo) => (
              <option key={repo.id} value={repo.id}>{repo.path}</option>
            ))}
          </select>
          <button type="button" className="pj-action" disabled={!pickedAvailable || loading || busy} onClick={() => void handleBind()}>
            {busy ? "处理中…" : "绑定"}
          </button>
        </div>

        <label className="pj-gitlab-checkbox">
          <input type="checkbox" checked={importOnBind} disabled={busy} onChange={(event) => setImportOnBind(event.target.checked)} />
          <span>{importHint}</span>
        </label>

        <div className="pj-gitlab-bound-list">
          <strong>当前已绑定仓库（{boundHere.length}）</strong>
          {boundHere.length === 0 ? (
            <p className="pj-gitlab-desc">尚未绑定 GitLab 仓库。</p>
          ) : (
            boundHere.map((repo) => (
              <div key={repo.id} className="pj-gitlab-bound-row">
                <div>
                  <strong><GitBranch size={13} aria-hidden />{repo.path}</strong>
                  <small>
                    {repo.lastSyncedAt ? `上次同步检查：${new Date(repo.lastSyncedAt).toLocaleString("zh-CN")}` : "等待增量同步"}
                    {repo.lastSyncError ? ` · ${repo.lastSyncError}` : ""}
                  </small>
                </div>
                <button type="button" className="pj-gitlab-danger-btn" disabled={busy || loading} onClick={() => setUnbind(repo)}>
                  <Unlink size={13} aria-hidden /> 解绑
                </button>
              </div>
            ))
          )}
        </div>

        {boundHere.length > 0 && (
          <div className="pj-gitlab-modal-foot">
            <button type="button" className="pj-gitlab-link-btn" disabled={busy} onClick={() => void handleImport(true)}>
              导入全部历史（含已关闭）
            </button>
            <button type="button" className="pj-action" disabled={busy} onClick={() => void handleImport(false)}>
              <Download size={14} aria-hidden /> {busy ? "导入中…" : "立即导入开放问题"}
            </button>
          </div>
        )}
      </div>
    </Dialog>
  );
}
