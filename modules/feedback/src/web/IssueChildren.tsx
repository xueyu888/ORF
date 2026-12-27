import { Link2Off, Plus, Search, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { feedbackIssueHref, type FeedbackSubIssue, type FeedbackWebIssue } from "../contracts";
import { feedbackMutationFailureMessage, updateIssueParent } from "./api";
import { openIssueComposer } from "./compose";
import { useFeedbackIssueListReadModel } from "./hooks";
import { IssueStageGlyph } from "./IssueGlyphs";
import { useFeedbackWebHost } from "./runtime";

export function canAddChild(issue: FeedbackWebIssue) {
  return !issue.parentId && issue.stage !== "closed" && issue.capabilities.canView;
}

export function newChild(issue: FeedbackWebIssue) {
  openIssueComposer({
    parent: { id: issue.id, issueKey: issue.issueKey },
    projectId: issue.projectId ?? null,
    priority: issue.priority ?? null,
    assigneeUserId: issue.assigneeUserId ?? null,
  });
}

function FindChild({ parent, pick, disabled }: {
  parent: FeedbackWebIssue; pick: (child: FeedbackSubIssue) => void; disabled: boolean;
}) {
  const [input, setInput] = useState("");
  const [q, setQuery] = useState("");
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(input.trim()), 180);
    return () => window.clearTimeout(timer);
  }, [input]);
  const { data, loading, error, hasMore, loadMore, loadingMore } = useFeedbackIssueListReadModel(
    true, "", new URLSearchParams({ view: "all", sort: "updated-desc", q }).toString(),
  );
  const matches = data.list?.items.filter(({ feedback: item }) => item.id !== parent.id && !item.parentId &&
    !item.subIssueStats?.total && item.capabilities.canEditReport) ?? [];
  return <div className="issue-find-child">
    <label><Search size={14} /><input aria-label="搜索独立问题" placeholder="输入编号或标题关联已有问题" value={input}
      onChange={event => setInput(event.target.value)} /></label>
    <div>
      {loading || q !== input.trim() ? <small>搜索中…</small> : error ? <small role="alert">{error}</small> : <>
        {matches.map(({ feedback: item }) => <button key={item.id} disabled={disabled} onClick={() => pick(item)}>
          <IssueStageGlyph stage={item.stage} resolution={item.resolution} /><b>{item.issueKey}</b><span>{item.title}</span>
        </button>)}
        {!matches.length && !hasMore && <small>没有可关联的独立问题</small>}
        {hasMore && <button disabled={loadingMore} onClick={() => void loadMore()}>加载更多</button>}
      </>}
    </div>
  </div>;
}

export function IssueChildren({ issue }: { issue: FeedbackWebIssue }) {
  const location = useLocation();
  const section = useRef<HTMLElement>(null);
  const { notify } = useFeedbackWebHost().useSession();
  const [adding, setAdding] = useState(false);
  const [pending, setPending] = useState(false);
  const stats = issue.subIssueStats;
  useEffect(() => {
    if (location.hash === "#sub-issues") section.current?.scrollIntoView({ block: "center" });
  }, [location.hash]);
  if (issue.parentId || !stats || (!stats.total && !canAddChild(issue))) return null;

  async function change(child: FeedbackSubIssue, parentId: string | null) {
    if (pending) return;
    setPending(true);
    try {
      await updateIssueParent(child.id, { expectedVersion: child.version, parentId });
      setAdding(false);
      notify(child.issueKey + (parentId ? " 已关联" : " 已解除关联"));
    } catch (error) {
      setAdding(false);
      notify(feedbackMutationFailureMessage(error, "更新子问题失败"));
    } finally {
      window.dispatchEvent(new Event("orf:issues-changed"));
      setPending(false);
    }
  }

  return <section ref={section} className="issue-children" aria-label="子问题">
    <header>子问题 <b>{stats.resolved} / {stats.total}</b>
      {stats.total > 0 && <progress aria-label="子问题解决比例" max={stats.total} value={stats.resolved} />}
      {issue.stage === "closed" && stats.open > 0 && <small>仍有 {stats.open} 项未关闭</small>}
    </header>
    {issue.subIssues?.map(child => <div className="issue-child" key={child.id}>
      <Link to={feedbackIssueHref(child.issueKey)} state={{ issueReturn: location.pathname + location.search }}>
        <IssueStageGlyph stage={child.stage} resolution={child.resolution} />
        <b>{child.issueKey}</b><span>{child.title}</span>
      </Link>
      <button className="issue-control" title="解除关联" aria-label={"解除关联 " + child.issueKey} disabled={pending}
        onClick={() => void change(child, null)}><Link2Off size={14} /></button>
    </div>)}
    {canAddChild(issue) && (adding ? <>
      <div className="issue-child">
        <button className="issue-control" onClick={() => newChild(issue)}><Plus size={15} />新建子问题</button>
        <button className="issue-control" aria-label="取消添加" onClick={() => setAdding(false)}><X size={15} /></button>
      </div>
      <FindChild parent={issue} pick={child => void change(child, issue.id)} disabled={pending} />
    </> : <button className="issue-control" onClick={() => setAdding(true)}><Plus size={15} />添加子问题</button>)}
  </section>;
}
