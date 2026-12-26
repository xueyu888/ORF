import { BellOff, CheckCheck, Inbox, MailOpen, MoveDown, MoveUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { FeedbackInboxItem } from "../contracts";
import { apiJson, apiRequest, updateFeedbackSubscription } from "./api";
import { IssueStageGlyph } from "./IssueGlyphs";
import { IssueDetailPanel } from "./IssueDetailPanel";
import { useIssueMobile } from "./IssueProperties";
import { useFeedbackWebHost } from "./runtime";
import { issueShortcut } from "./shortcuts";
import { issueTime } from "./model/issue";

const reasons: Record<string, string> = {
  "comment.mention.created": "在评论里提到了你",
  "comment.reply.created": "回复了你的评论",
  "feedback.assignee.changed": "调整了负责人",
  "feedback.comment.created": "发表了评论",
  "feedback.created": "提交了问题",
  "feedback.follow_up.created": "发布了跟进",
  "feedback.lifecycle.changed": "更新了问题状态",
};

function InboxZero({ unread }: { unread: boolean }) {
  return <div className="issue-inbox-zero">
    <svg width="64" height="56" viewBox="0 0 64 56" aria-hidden="true" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path stroke="var(--orf-border-strong)" d="M16 48h32M11 28l6-16h17m13 4 6 12" />
      <path stroke="var(--orf-text-muted)" d="M10 28h15a7 7 0 0 0 14 0h15v10a4 4 0 0 1-4 4H14a4 4 0 0 1-4-4z" />
      <path stroke="var(--orf-success-text)" d="m28 17 5 5L48 7" />
    </svg>
    <strong>{unread ? "全部读完了" : "收件箱是空的"}</strong>
    <span>{unread ? "有新动态时，会在这里提醒你。" : "指派、提及和回复会汇集在这里。"}</span>
  </div>;
}

export function IssueInbox() {
  const host = useFeedbackWebHost();
  const { currentUser, feedbackInvalidationKey, notify } = host.useSession();
  const { UserAvatar, ProjectMark } = host.components;
  const mobile = useIssueMobile();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const filter = params.get("filter") === "all" ? "all" : "unread";
  const [data, setData] = useState<{ items: FeedbackInboxItem[]; unreadCount: number }>();
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<string | null>();
  const [ascending, setAscending] = useState(false);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const items = ascending ? [...(data?.items ?? [])].reverse() : data?.items ?? [];
  const mobileId = mobile ? params.get("issue") : null;
  const selected = mobileId ? items.find((item) => item.id === mobileId)
    : selection === null ? undefined : items.find((item) => item.id === selection) ?? items[0];
  const openId = mobile ? mobileId : selected?.id;
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    window.addEventListener("orf:issues-changed", refresh);
    window.addEventListener("orf:inbox-changed", refresh);
    return () => {
      window.removeEventListener("orf:issues-changed", refresh);
      window.removeEventListener("orf:inbox-changed", refresh);
    };
  }, []);

  useEffect(() => {
    setSelection(undefined);
    setData(undefined);
    if (list.current) list.current.scrollTop = 0;
  }, [filter, currentUser?.id]);

  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    void apiJson<NonNullable<typeof data>>(`/api/inbox?filter=${filter}`, { signal: controller.signal })
      .then((result) => { if (!controller.signal.aborted) setData(result); })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [filter, currentUser?.id, feedbackInvalidationKey, revision]);

  async function update(action: "read" | "mute" | "all", item?: FeedbackInboxItem) {
    if (busy) return;
    setBusy(true);
    try {
      if (action === "mute" && item) {
        await updateFeedbackSubscription(item.id, "muted");
        notify("已静音普通动态，仍会收到需要你处理的提醒");
        window.dispatchEvent(new Event("orf:issues-changed"));
      } else {
        await apiRequest(item ? `/api/inbox/${encodeURIComponent(item.id)}/read` : "/api/inbox/read-all", { method: "POST" });
        if (item && selected === item && filter === "unread") {
          const index = items.indexOf(item);
          setSelection((items[index + 1] ?? items[index - 1])?.id);
        }
        window.dispatchEvent(new Event("orf:inbox-changed"));
      }
    } catch {
      notify(action === "mute" ? "静音失败，请重试" : "标记已读失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  function open(item: FeedbackInboxItem) {
    setSelection(item.id);
    if (mobile) {
      const next = new URLSearchParams(params);
      next.set("issue", item.id);
      setParams(next, { replace: Boolean(mobileId), state: { inboxList: !mobileId || location.state?.inboxList } });
    }
  }

  function close() {
    if (!mobile) return setSelection(null);
    if (location.state?.inboxList) navigate(-1);
    else {
      const next = new URLSearchParams(params);
      next.delete("issue");
      setParams(next, { replace: true });
    }
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const key = issueShortcut(event);
      if (!key) return;
      if (key === "escape" && openId) close();
      else if (key === "e" && selected?.unread) void update("read", selected);
      else if (key === "enter" && selected) navigate(`/issues/${selected.issueKey}`, { state: { issueReturn: location.pathname + location.search } });
      else if (items.length && (key === "j" || key === "k")) {
        const index = selected ? items.indexOf(selected) : -1;
        const next = Math.min(items.length - 1, Math.max(0, index < 0 ? 0 : index + (key === "j" ? 1 : -1)));
        open(items[next]);
        list.current?.children[next]?.scrollIntoView({ block: "nearest" });
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const Sort = ascending ? MoveUp : MoveDown;
  return <div className="issue-inbox" data-detail={Boolean(openId)}>
    <section className="issue-inbox-left" aria-label="收件箱">
      <header>
        <strong>收件箱</strong>
        <div>
          {(["unread", "all"] as const).map((value) => <button type="button" key={value} aria-pressed={filter === value}
            onClick={() => setParams(value === "all" ? { filter: value } : {}, { replace: true })}>
            {value === "all" ? "全部" : "未读"}
          </button>)}
        </div>
        <button type="button" title={ascending ? "最新优先" : "最早优先"} aria-label="反转时间排序"
          onClick={() => setAscending(!ascending)}><Sort size={15} /></button>
        <button type="button" title="全部标为已读" aria-label="全部已读" disabled={!data?.unreadCount || busy}
          onClick={() => void update("all")}><CheckCheck size={16} />全部已读</button>
      </header>
      <div className="issue-inbox-stream" ref={list}>
        {error ? <button className="issue-retry" onClick={refresh}>收件箱加载失败，点击重试</button> :
          !data ? <span className="issue-retry">正在读取动态…</span> :
          !items.length ? (mobile ? <InboxZero unread={filter === "unread"} /> : <span className="issue-retry">{filter === "unread" ? "暂无未读动态" : "收件箱为空"}</span>) :
          items.map((item) => {
            const actor = item.actor?.name ?? (item.actorUserId ? "团队成员" : "系统");
            return <article key={item.id} aria-current={openId === item.id} data-unread={item.unread}>
              <button className="issue-inbox-target" type="button" onClick={() => open(item)}>
                <span className="issue-unread-dot" />
                <IssueStageGlyph stage={item.stage} resolution={item.resolution} />
                <span className="issue-inbox-copy">
                  <span>{item.projectId && <ProjectMark id={item.projectId} size={12} />}<b>{item.issueKey}</b><time dateTime={item.latestAt}>{issueTime(item.latestAt)}</time></span>
                  <strong>{item.title}</strong>
                  <span><UserAvatar name={actor} avatarUrl={item.actor?.avatarUrl} frame={false} className="issue-avatar" />
                    <span>{actor} {reasons[item.kinds[0]] ?? "更新了问题"}</span>
                    {item.count > 1 && <b>+{item.count - 1}</b>}
                  </span>
                </span>
              </button>
              <div className="issue-inbox-actions">
                {item.unread && <button type="button" disabled={busy} title="标为已读 (E)" aria-label="标为已读"
                  onClick={() => void update("read", item)}><MailOpen size={15} /></button>}
                <button type="button" disabled={busy} aria-label="静音" title="静音" onClick={() => void update("mute", item)}><BellOff size={15} /></button>
              </div>
            </article>;
          })}
      </div>
    </section>
    {openId ? <IssueDetailPanel idOrKey={openId} onClose={close} /> :
      !mobile && (items.length
        ? <div className="issue-blank-detail"><Inbox size={24} /><span>选择一条动态</span></div>
        : <div className="issue-blank-detail"><InboxZero unread={filter === "unread"} /></div>)}
  </div>;
}
