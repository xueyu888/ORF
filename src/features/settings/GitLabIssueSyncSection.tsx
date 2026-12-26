import { AlertTriangle, CheckCircle2, Download, GitBranch, GitPullRequest, RefreshCw, Unlink, Users } from "lucide-react";
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Button } from "../../components/ui";
import { SelectMenu } from "../../components/SelectMenu";
import { useDirectory, useUiFeedbackActions } from "../../state/contexts";
import { apiJson, type ApiEnvelope, type GitLabOrfChatProjectOption } from "../../state/apiClient";
import {
  formatImportSummaryMessage,
  GitLabBatchOnboardDialog,
  type DiscoverableGitLabRepo,
  type GitLabImportSummary,
} from "../projects/GitLabOnboardingDialog";
import "./gitLabIssueSync.css";

type UserMapping = {
  gitlabUserId: number;
  gitlabUsername: string;
  gitlabName: string;
  gitlabEmail: string;
  orfUserId: string | null;
  orfUserName: string | null;
  matchMethod: "manual" | "email" | "name" | "unmatched";
  updatedAt: string;
};

type TeamMemberOption = {
  id: string;
  name: string;
  email: string;
  avatarUrl: string | null;
};

type DiagnosticIssue = {
  feedbackId: string;
  issueKey: string;
  title: string;
  gitlabProjectPath: string;
  issueIid: number;
  syncStatus: "synced" | "pending" | "failed" | "conflict";
  lastError: string | null;
  updatedAt: string;
};

type DiagnosticNote = {
  id: string;
  feedbackId: string;
  issueKey: string;
  authorName: string;
  bodyPreview: string;
  deliveryState: "pending" | "synced" | "failed" | "uncertain";
  lastError: string | null;
  updatedAt: string;
};

type SyncOverview = {
  configured: boolean;
  instanceKey: string;
  groupPath: string;
  repositories: DiscoverableGitLabRepo[];
  unboundCount: number;
  discoveryError: string | null;
  userMappings: UserMapping[];
  teamMembers: TeamMemberOption[];
  diagnostics: {
    counts: { synced: number; pending: number; failed: number; conflict: number };
    issues: DiagnosticIssue[];
    notes: DiagnosticNote[];
  };
};

const matchLabel: Record<UserMapping["matchMethod"], string> = {
  manual: "手动绑定",
  email: "邮箱匹配",
  name: "姓名匹配",
  unmatched: "未匹配",
};

export function GitLabIssueSyncSection(_props: { projects?: readonly GitLabOrfChatProjectOption[] }) {
  const { projects, refreshProjects } = useDirectory();
  const { notify } = useUiFeedbackActions();
  const [overview, setOverview] = useState<SyncOverview | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [onboardOpen, setOnboardOpen] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [revision, reload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setLoadError("");
    void apiJson<ApiEnvelope<SyncOverview>>("/api/settings/gitlab/sync-overview", { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setOverview(res.data);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setLoadError(err instanceof Error ? err.message : "读取同步状态失败");
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy(false);
      });
    return () => controller.abort();
  }, [revision]);

  const boundRepos = (overview?.repositories ?? []).filter((repo) => Boolean(repo.boundProjectId));

  async function handleImport(gitlabProjectIds?: string[], projectId?: string) {
    if (importing) return;
    setImporting(true);
    setActionError("");
    try {
      const res = await apiJson<ApiEnvelope<GitLabImportSummary>>("/api/gitlab/issues/import", {
        method: "POST",
        body: JSON.stringify({
          ...(projectId ? { projectId } : {}),
          ...(overview?.instanceKey ? { instanceKey: overview.instanceKey } : {}),
          ...(gitlabProjectIds?.length ? { gitlabProjectIds } : {}),
          includeClosed: false,
          includeNotes: true,
        }),
      });
      notify(formatImportSummaryMessage(res.data));
      reload((v) => v + 1);
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "导入历史问题失败");
    } finally {
      setImporting(false);
    }
  }

  async function handleUnbind(projectId: string, gitlabProjectId: string) {
    if (busy) return;
    setBusy(true);
    setActionError("");
    try {
      const query = overview?.instanceKey ? `?instanceKey=${encodeURIComponent(overview.instanceKey)}` : "";
      await apiJson(
        `/api/projects/${encodeURIComponent(projectId)}/gitlab-repositories/${encodeURIComponent(gitlabProjectId)}${query}`,
        { method: "DELETE" },
      );
      await refreshProjects();
      reload((v) => v + 1);
      notify("已解除仓库绑定");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "解除绑定失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleRefreshMembers() {
    if (busy) return;
    setBusy(true);
    setActionError("");
    try {
      const res = await apiJson<ApiEnvelope<SyncOverview>>("/api/settings/gitlab/user-mappings/refresh", {
        method: "POST",
      });
      setOverview(res.data);
      notify("已拉取 GitLab 群组成员并刷新自动匹配");
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "刷新 GitLab 成员失败");
    } finally {
      setBusy(false);
    }
  }

  async function handleMappingChange(gitlabUserId: number, nextOrfUserId: string) {
    if (busy || !overview?.instanceKey) return;
    setBusy(true);
    setActionError("");
    try {
      const res = await apiJson<ApiEnvelope<{ userMappings: UserMapping[] }>>(
        `/api/settings/gitlab/user-mappings/${gitlabUserId}`,
        {
          method: "PUT",
          body: JSON.stringify({ orfUserId: nextOrfUserId || null, instanceKey: overview.instanceKey }),
        },
      );
      setOverview((prev) => (prev ? { ...prev, userMappings: res.data.userMappings } : prev));
      notify("成员映射已更新");
    } catch (err) {
      // R7-P2-02: keep actionError visible across background reload AND emit toast so 409 feedback is never wiped!
      const message = err instanceof Error ? err.message : "更新成员映射失败";
      setActionError(message);
      notify(message);
      reload((v) => v + 1);
    } finally {
      setBusy(false);
    }
  }

  async function handleRetryIssue(feedbackId: string) {
    try {
      await apiJson(`/api/issues/${encodeURIComponent(feedbackId)}/gitlab-sync/retry`, { method: "POST" });
      notify("已重新排队同步");
      reload((v) => v + 1);
    } catch (err) {
      notify(err instanceof Error ? err.message : "触发重试失败");
    }
  }

  async function handleRetryNote(feedbackId: string, noteId: string) {
    try {
      await apiJson(`/api/issues/${encodeURIComponent(feedbackId)}/gitlab-notes/${encodeURIComponent(noteId)}/retry`, {
        method: "POST",
      });
      notify("已重新排队发送评论");
      reload((v) => v + 1);
    } catch (err) {
      notify(err instanceof Error ? err.message : "触发重试失败");
    }
  }

  const memberOptions = [
    { value: "", label: "未绑定（不映射负责人）" },
    ...(overview?.teamMembers ?? []).map((member) => ({
      value: member.id,
      label: member.email ? `${member.name} (${member.email})` : member.name,
    })),
  ];

  return (
    <section className="orf-gitlab-issues" aria-labelledby="gitlab-issue-heading">
      <header>
        <h3 id="gitlab-issue-heading"><GitPullRequest size={16} />项目仓库纳管与 Issue 双向同步</h3>
        <div className="orf-gitlab-header-actions">
          <Button type="button" size="sm" variant="secondary" disabled={busy || importing} onClick={() => setOnboardOpen(true)}>
            <GitBranch size={14} /> 批量纳管仓库
            {(overview?.unboundCount ?? 0) > 0 && ` (+${overview!.unboundCount})`}
          </Button>
          {boundRepos.length > 0 && (
            <Button type="button" size="sm" variant="secondary" disabled={importing || busy} onClick={() => void handleImport()}>
              <Download size={14} /> {importing ? "导入中…" : "导入全部开放 Issue"}
            </Button>
          )}
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => { setActionError(""); reload((v) => v + 1); }}>
            <RefreshCw size={14} /> 刷新
          </Button>
        </div>
      </header>

      <p>
        已纳管的 GitLab 仓库自动启用 <strong>Issue 双向同步</strong>（GitLab 新增/变更自动进 ORF 原生问题，ORF 修改标题/正文/负责人/开关与同步评论自动写回 GitLab）和 <strong>MR / Commit 代码关联</strong>。与下方聊天订阅分开生效。
      </p>

      {(actionError || loadError) && <div className="orf-settings-inline-error" role="alert">{actionError || loadError}</div>}
      {overview?.discoveryError && <div className="orf-settings-inline-error" role="alert">读取 GitLab 仓库失败：{overview.discoveryError}</div>}

      {overview && (
        <>
          <div className="orf-gitlab-summary-strip">
            <span className="orf-gitlab-stat"><CheckCircle2 size={13} /> 已同步 {overview.diagnostics.counts.synced}</span>
            <span className="orf-gitlab-stat">同步中 {overview.diagnostics.counts.pending}</span>
            <span className="orf-gitlab-stat" data-warn={overview.diagnostics.counts.failed > 0}>
              失败 {overview.diagnostics.counts.failed}
            </span>
            <span className="orf-gitlab-stat" data-warn={overview.diagnostics.counts.conflict > 0}>
              冲突 {overview.diagnostics.counts.conflict}
            </span>
            <span className="orf-gitlab-stat">已纳管仓库 {boundRepos.length}</span>
          </div>

          <div className="orf-gitlab-subsection">
            <h4><GitBranch size={14} /> 已纳管仓库</h4>
            {boundRepos.length === 0 ? (
              <p>尚未纳管任何仓库。点击上方「批量纳管仓库」或前往「项目管理」绑定仓库并导入现有开放问题。</p>
            ) : (
              boundRepos.map((repo) => (
                <div key={repo.id} className="orf-gitlab-issues-rule">
                  <div>
                    <strong>{repo.path}</strong>
                    <p>
                      归属 ORF 项目：
                      <Link to={`/projects/${encodeURIComponent(repo.boundProjectId!)}`}>{repo.boundProjectName}</Link>
                      {repo.lastSyncedAt ? ` · 上次同步检查 ${new Date(repo.lastSyncedAt).toLocaleString("zh-CN")}` : " · 等待增量同步"}
                      {repo.lastSyncError ? ` · 异常：${repo.lastSyncError}` : ""}
                    </p>
                  </div>
                  <div className="orf-settings-gitlab-channel-control">
                    <Button type="button" size="sm" variant="secondary" disabled={importing} onClick={() => void handleImport([repo.id], repo.boundProjectId!)}>
                      <Download size={13} /> 导入
                    </Button>
                    <Button type="button" size="sm" variant="danger" disabled={busy} onClick={() => void handleUnbind(repo.boundProjectId!, repo.id)}>
                      <Unlink size={13} /> 解绑
                    </Button>
                  </div>
                </div>
              ))
            )}
          </div>

          <div className="orf-gitlab-subsection">
            <div className="orf-gitlab-subhead">
              <h4><Users size={14} /> 成员身份映射（GitLab ↔ ORF）</h4>
              <Button type="button" size="sm" variant="secondary" disabled={busy || !overview.configured} onClick={() => void handleRefreshMembers()}>
                <RefreshCw size={13} /> 刷新 GitLab 成员
              </Button>
            </div>
            <p>按邮箱与姓名自动匹配，用于把 GitLab 负责人直接路由进「我负责的」以及双向改派回写；匹配不上时可在此手动指定。</p>
            {overview.userMappings.length === 0 ? (
              <p>暂无已发现的 GitLab 成员记录。点击「刷新 GitLab 成员」或导入一次 Issue 后即可在此配置。</p>
            ) : (
              overview.userMappings.map((mapping) => (
                <div key={mapping.gitlabUserId} className="orf-gitlab-mapping-row">
                  <div className="orf-gitlab-mapping-user">
                    <strong>{mapping.gitlabName || mapping.gitlabUsername || `#${mapping.gitlabUserId}`}</strong>
                    <p>
                      {mapping.gitlabUsername && `@${mapping.gitlabUsername}`}
                      {mapping.gitlabEmail && ` · ${mapping.gitlabEmail}`}
                      {" · "}
                      <span className="orf-gitlab-match-tag" data-method={mapping.matchMethod}>{matchLabel[mapping.matchMethod]}</span>
                    </p>
                  </div>
                  <SelectMenu
                    ariaLabel={`${mapping.gitlabName || mapping.gitlabUsername} 映射的 ORF 成员`}
                    value={mapping.orfUserId ?? ""}
                    onChange={(val) => void handleMappingChange(mapping.gitlabUserId, val)}
                    options={memberOptions}
                    disabled={busy}
                    searchable
                  />
                </div>
              ))
            )}
          </div>

          {(overview.diagnostics.issues.length > 0 || overview.diagnostics.notes.length > 0) && (
            <div className="orf-gitlab-subsection">
              <h4><AlertTriangle size={14} /> 待处理与异常同步项</h4>
              {overview.diagnostics.issues.map((item) => (
                <div key={item.feedbackId} className="orf-gitlab-diag-row">
                  <div>
                    <Link to={`/issues/${item.issueKey}`}><strong>{item.issueKey}</strong> {item.title}</Link>
                    <p>{item.gitlabProjectPath} #{item.issueIid} · 状态：{item.syncStatus}{item.lastError ? ` · ${item.lastError}` : ""}</p>
                  </div>
                  {item.syncStatus === "failed" ? (
                    <Button type="button" size="sm" variant="secondary" onClick={() => void handleRetryIssue(item.feedbackId)}>重试</Button>
                  ) : item.syncStatus === "conflict" ? (
                    <Link className="orf-gitlab-resolve-link" to={`/issues/${item.issueKey}`}>去处理冲突</Link>
                  ) : (
                    <span className="orf-gitlab-match-tag" data-method="name">排队中</span>
                  )}
                </div>
              ))}
              {overview.diagnostics.notes.map((note) => (
                <div key={note.id} className="orf-gitlab-diag-row">
                  <div>
                    <Link to={`/issues/${note.issueKey}`}><strong>{note.issueKey} 同步评论</strong>（{note.authorName}）</Link>
                    <p>{note.bodyPreview} · 状态：{note.deliveryState}{note.lastError ? ` · ${note.lastError}` : ""}</p>
                  </div>
                  {(note.deliveryState === "failed" || note.deliveryState === "uncertain") ? (
                    <Button type="button" size="sm" variant="secondary" onClick={() => void handleRetryNote(note.feedbackId, note.id)}>
                      {note.deliveryState === "uncertain" ? "核实并重试" : "重试发送"}
                    </Button>
                  ) : (
                    <span className="orf-gitlab-match-tag" data-method="name">发送中</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </>
      )}

      <GitLabBatchOnboardDialog
        open={onboardOpen}
        onClose={() => setOnboardOpen(false)}
        projects={projects}
        notify={notify}
        onCompleted={async () => {
          await refreshProjects();
          reload((v) => v + 1);
          window.dispatchEvent(new Event("orf:issues-changed"));
        }}
      />
    </section>
  );
}
