import { ArrowRight, Bookmark, CircleAlert, LockKeyhole, Plus, UsersRound } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, Navigate, useNavigate } from "react-router-dom";
import type { Column } from "./model/columns";
import type { IssueSavedView, IssueViewInput } from "../contracts/issueViews";
import type { FeedbackWebProject, FeedbackWebUser } from "../contracts";
import { apiJson, apiRequest } from "./api";
import { issueViewUrl, type WorkbenchLocation } from "./model/workbench";
import { issueViewSummary } from "./model/issueViewSummary";

const path = "/api/issues/views";
type ViewDirectory = { views: IssueSavedView[]; projects?: FeedbackWebProject[] };

export function useSavedViews(enabled: boolean, userId?: string) {
  const [data, setData] = useState<Partial<ViewDirectory> & { error?: string }>({});
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const reload = () => setRevision((current) => current + 1);
    window.addEventListener("orf:issue-views-changed", reload);
    apiJson<ViewDirectory>(path, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch(() => { if (!controller.signal.aborted) setData({ error: "无法加载已保存视图" }); });
    return () => {
      controller.abort();
      window.removeEventListener("orf:issue-views-changed", reload);
    };
  }, [enabled, userId, revision]);
  return data;
}

export function SavedViews({ data, savedId }: {
  data: ReturnType<typeof useSavedViews>;
  savedId: string;
}) {
  const selected = data.views?.find((view) => view.id === savedId);
  if (selected) return <Navigate replace to={issueViewUrl(selected)} />;
  const error = data.error ?? (data.views && savedId !== "1" ? "视图已删除或你没有访问权限" : null);
  return (
    <>
      <header className="iw-toolbar">
        <Bookmark size={16} />
        <h1>已保存视图</h1>
        <span className="iw-count">{data.views?.length ?? "…"}</span>
        <Link className="iw-control iw-accent" to="/issues" style={{ marginInlineStart: "auto" }}>
          <Plus size={15} /> 从全部问题创建
        </Link>
      </header>
      {error && <div className="iw-error"><CircleAlert size={15} />{error}</div>}
      <div className="iw-views">
        {data.views?.map((view) => {
          const summary = issueViewSummary(view, data.projects);
          return (
            <Link to={issueViewUrl(view)} key={view.id}>
              {view.scope === "personal" ? <LockKeyhole size={16} /> : <UsersRound size={16} />}
              <strong>{view.name}</strong>
              <span>{view.scope === "personal" ? "仅自己" : "全团队"}</span>
              <span title={summary}>{summary}</span>
              <ArrowRight size={15} />
            </Link>
          );
        })}
        {!error && !data.views?.length && (
          <div className="iw-quiet"><Bookmark size={26} />
            {data.views ? "在问题列表设置筛选条件后，选择「更多 → 保存当前视图」。" : "正在加载视图…"}
          </div>
        )}
      </div>
    </>
  );
}

export function SaveIssueView({ state, hiddenColumns, user, saved, onClose, notify }: {
  hiddenColumns: Column[];
  state: WorkbenchLocation;
  user: FeedbackWebUser;
  saved?: IssueSavedView;
  onClose: () => void;
  notify: (message: string) => void;
}) {
  const navigate = useNavigate();
  const editable = saved && (saved.scope === "personal" ? saved.ownerUserId === user.id : user.role === "admin");
  const [name, setName] = useState(saved?.name ?? "");
  const [scope, setScope] = useState<IssueViewInput["scope"]>(editable ? saved.scope : "personal");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");

  async function commit(method: "POST" | "PATCH" | "DELETE") {
    if (busy || (method !== "POST" && !editable)) return;
    setBusy(true);
    setError("");
    try {
      const target = method === "POST" ? path : `${path}/${encodeURIComponent(saved!.id)}`;
      if (method === "DELETE") {
        await apiRequest(target, { method });
        navigate("/issues?saved=1", { replace: true });
      } else {
        const { filtersJson } = state.save;
        const input: IssueViewInput = {
          ...state.save, name: name.trim(), scope,
          filtersJson: { ...filtersJson, display: { ...filtersJson.display, hiddenColumns } },
        };
        const { view } = await apiJson<{ view: IssueSavedView }>(target, { method, body: JSON.stringify(input) });
        navigate(issueViewUrl(view), { replace: method === "PATCH" });
      }
      window.dispatchEvent(new Event("orf:issue-views-changed"));
      notify(method === "DELETE" ? "已删除视图" : "已保存视图");
      onClose();
    } catch {
      setError("操作失败，请检查权限或网络后重试");
      setBusy(false);
    }
  }

  return (
    <form className="iw-form" onSubmit={(event) => {
      event.preventDefault();
      if (name.trim() && !deleting) void commit(editable ? "PATCH" : "POST");
    }}>
      <label>视图名称<input aria-label="视图名称" data-autofocus="true" value={name} required
        placeholder="例如，本周待验证" onChange={(event) => setName(event.target.value)} /></label>
      {user.role === "admin" && !editable && (
        <section className="iw-options"><strong>谁可以查看</strong><div>
          <button type="button" className="iw-control" aria-pressed={scope === "personal"} onClick={() => setScope("personal")}>仅自己</button>
          <button type="button" className="iw-control" aria-pressed={scope === "team"} onClick={() => setScope("team")}>全团队</button>
        </div></section>
      )}
      <p>{scope === "team" ? "全团队可读，管理员可编辑" : "仅自己可读写"} · 保存查询条件、排序和显示列</p>
      {error && <p role="alert">{error}</p>}
      <footer>
        {editable && <button type="button" className="iw-control iw-delete" disabled={busy}
          onClick={() => deleting ? void commit("DELETE") : setDeleting(true)}>
          {deleting ? "确认删除" : "删除"}
        </button>}
        {deleting ? (
          <button type="button" className="iw-control" onClick={() => setDeleting(false)}>取消</button>
        ) : (
          <>
            {editable && <button type="button" className="iw-control" disabled={busy || !name.trim()}
              onClick={() => void commit("POST")}>另存为</button>}
            <button className="iw-control iw-accent" disabled={busy || !name.trim()}>{editable ? "更新视图" : "保存"}</button>
          </>
        )}
      </footer>
    </form>
  );
}

