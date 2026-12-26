import { useEffect, useState } from "react";
import { GitPullRequest, Plus, RefreshCw } from "lucide-react";
import { Button } from "../../components/ui";
import { useConfirmDialog } from "../../components/ConfirmDialog";
import { SelectMenu } from "../../components/SelectMenu";
import { apiJson, type ApiEnvelope, type GitLabOrfChatProjectOption } from "../../state/apiClient";
import "./gitLabIssueSync.css";

type Mode = "minimal" | "full";
type Rule = {
  id: string;
  scope: "group" | "project";
  gitlabInstanceKey: string;
  gitlabGroupPath: string;
  gitlabProjectPath: string | null;
  metadataMode: Mode;
  enabled: boolean;
};
type Settings = { rules: Rule[]; instanceKey: string; groupPath: string };
type Change = { enabled?: boolean; metadataMode?: Mode; scope?: Rule["scope"]; projectId?: string };

const path = "/api/settings/gitlab/issue-sync-rules";
const modes = [{ value: "minimal", label: "仅编号和状态" }, { value: "full", label: "完整摘要" }] as const;
const fullDescription = "团队所有成员都能看到仓库路径、标题、分支、作者和链接。请确认这些信息可向全员公开。";

export function GitLabIssueSyncSection({ projects }: { projects: readonly GitLabOrfChatProjectOption[] }) {
  const confirm = useConfirmDialog();
  const [settings, setSettings] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [target, setTarget] = useState("");
  const [mode, setMode] = useState<Mode>("minimal");
  const [revision, reload] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setBusy(true);
    setError("");
    void apiJson<ApiEnvelope<Settings>>(path, { signal: controller.signal })
      .then(({ data }) => { if (!controller.signal.aborted) setSettings(data); })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [revision]);

  async function change(next: Change | null, rule?: Rule) {
    if (busy) return;
    const full = (next?.metadataMode ?? rule?.metadataMode) === "full" && (next?.enabled ?? rule?.enabled ?? true);
    if (!next || full || rule?.enabled && rule.metadataMode === "full") {
      const label = !next ? "删除授权" : full ? "授权完整摘要" : "调整授权";
      if (!await confirm({
        title: label + "？", confirmLabel: label, cancelLabel: "取消", tone: "danger",
        description: full && next ? fullDescription : "权限降低时会清空历史摘要，失去授权的关联和活动将从问题中隐藏。",
      })) return;
    }
    setBusy(true);
    setError("");
    try {
      const result = await apiJson<ApiEnvelope<Settings>>(rule ? path + "/" + encodeURIComponent(rule.id) : path, {
        method: !next ? "DELETE" : rule ? "PATCH" : "POST",
        body: next ? JSON.stringify(next) : undefined,
      });
      setSettings(result.data);
      if (!rule) { setTarget(""); setMode("minimal"); }
    } catch (error) {
      setError(error instanceof Error ? error.message : "授权修改失败");
    } finally {
      setBusy(false);
    }
  }

  return <section className="orf-gitlab-issues" aria-labelledby="gitlab-issue-heading">
    <header>
      <h3 id="gitlab-issue-heading"><GitPullRequest size={16} />问题代码关联授权</h3>
      <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => reload(value => value + 1)}>
        <RefreshCw size={14} /> 刷新授权
      </Button>
    </header>
    <p>授权后，包含问题编号的合并请求和提交会自动关联到问题。合并不会关闭问题。与聊天订阅分开生效。</p>
    <p>默认只显示编号和状态。重叠时采用更严格的规则。{fullDescription}</p>
    {error && <div className="orf-settings-inline-error" role="alert">{error}</div>}
    {settings && <>
      {settings.instanceKey ? <div className="orf-gitlab-issues-new">
        <SelectMenu ariaLabel="代码关联范围" value={target} onChange={setTarget} disabled={busy} searchable
          placeholder="选择项目或整个群组" options={[
            { value: "group", label: "整个群组 · " + settings.groupPath, alwaysVisible: true },
            ...projects.map(project => ({ value: project.id, label: project.path })),
          ]} />
        <SelectMenu<Mode> ariaLabel="代码可见范围" value={mode} onChange={setMode} options={[...modes]} disabled={busy} />
        <Button type="button" size="sm" disabled={busy || !target} onClick={() => void change(target === "group"
          ? { scope: "group", metadataMode: mode } : { scope: "project", projectId: target, metadataMode: mode })}>
          <Plus size={14} /> 添加授权
        </Button>
      </div> : <p>请先配置 GitLab 实例。</p>}
      {settings.rules.length === 0 && <p>尚未授权任何仓库。</p>}
      {settings.rules.map(rule => {
        const name = rule.scope === "group" ? "整个群组 · " + rule.gitlabGroupPath : rule.gitlabProjectPath;
        return <div className="orf-gitlab-issues-rule" role="group" aria-label={name ?? undefined} key={rule.id}>
          <div><strong>{name}</strong><p>{rule.gitlabInstanceKey} · {rule.enabled ? "已启用" : "已停用"}</p></div>
          <SelectMenu<Mode> ariaLabel={name + " 可见范围"} value={rule.metadataMode} disabled={busy} options={[...modes]}
            onChange={metadataMode => void change({ metadataMode }, rule)} />
          <div className="orf-settings-gitlab-channel-control">
            <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => void change({ enabled: !rule.enabled }, rule)}>
              {rule.enabled ? "停用" : "启用"}
            </Button>
            <Button type="button" size="sm" variant="danger" disabled={busy} onClick={() => void change(null, rule)}>删除</Button>
          </div>
        </div>;
      })}
    </>}
  </section>;
}
