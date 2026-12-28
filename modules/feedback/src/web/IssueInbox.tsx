import { AlarmClock, BellOff, CheckCheck, Inbox, MailOpen, MoveDown, MoveUp, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { FeedbackInboxCounts, FeedbackInboxFilter, FeedbackInboxItem } from "../contracts";
import { feedbackIssueHref } from "../contracts/links";
import { apiJson, apiRequest, feedbackMutationFailureMessage, updateFeedbackSubscription } from "./api";
import { IssueStageGlyph } from "./IssueGlyphs";
import { IssueDetailPanel } from "./IssueDetailPanel";
import { IssuePicker, useIssueMobile } from "./IssueProperties";
import { useFeedbackWebHost } from "./runtime";
import { issueShortcut } from "./shortcuts";
import { issueTime } from "./model/issue";
import { inboxSelection } from "./model/inboxSelection";

const reasons: Record<string, string> = {
  "comment.mention.created": "在评论里提到了你",
  "comment.reply.created": "回复了你的评论",
  "feedback.assignee.changed": "调整了负责人",
  "feedback.comment.created": "评论了问题",
  "feedback.created": "提交了问题",
  "feedback.follow_up.created": "发布了跟进",
  "feedback.lifecycle.changed": "更新了问题状态",
};

const tabs = [
  { value: "unread", label: "未读" },
  { value: "all", label: "全部" },
  { value: "snoozed", label: "稍后" },
] as const;
type ReminderMenu = { item: FeedbackInboxItem; anchor: HTMLElement };
type InboxData = FeedbackInboxCounts & { items: FeedbackInboxItem[] };
type InboxState = { data?: InboxData; selection?: string | null; ascending: boolean };

function reverseOrder(items: FeedbackInboxItem[]) {
  return [...items].reverse().sort((a, b) => Number(b.snoozeDue) - Number(a.snoozeDue));
}

function tokenizeInboxSearch(search: string): string[] {
  return search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
}

function matchesInboxSearch(item: FeedbackInboxItem, tokens: readonly string[]) {
  if (!tokens.length) return true;
  const haystack = [item.issueKey, item.title, item.actor?.name ?? ""].join("\n").toLocaleLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function reminderTime(until: string) {
  return new Date(until).toLocaleString("zh-CN", {
    month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
  });
}

function SnoozePicker({ menu, onClose, onSave, busy }: {
  menu: ReminderMenu; onClose: () => void; onSave: (until: string | null) => void; busy: boolean;
}) {
  const [custom, setCustom] = useState("");
  const now = new Date();
  function at(day: number, hour: number) {
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, hour);
  }
  const options = [
    { label: "1 小时后", date: new Date(now.getTime() + 3_600_000) },
    { label: "今天 18:00", date: at(0, 18) },
    { label: "明天 09:00", date: at(1, 9) },
    { label: "下周一 09:00", date: at(8 - (now.getDay() || 7), 9) },
  ];
  const chosen = new Date(custom);
  return <IssuePicker title="稍后提醒" anchor={menu.anchor} onClose={onClose}>
    <fieldset disabled={busy}>
      {options.map(({ label, date }) => <button type="button" key={label} disabled={date <= now}
        onClick={() => onSave(date.toISOString())}>{label}</button>)}
      <label className="issue-snooze-custom">自定义
        <input type="datetime-local" value={custom} onChange={event => setCustom(event.target.value)} />
      </label>
      {custom && <button type="button" className="issue-primary" disabled={!(chosen > now)}
        onClick={() => onSave(chosen.toISOString())}>{chosen > now ? "设置提醒" : "请选择未来时间"}</button>}
      {menu.item.snoozedUntil && <button type="button" onClick={() => onSave(null)}>
        {menu.item.snoozeDue ? "清除提醒" : "取消稍后"}
      </button>}
    </fieldset>
  </IssuePicker>;
}

function InboxZero({ filter }: { filter: FeedbackInboxFilter }) {
  return <div className="issue-inbox-zero">
    <svg width="64" height="56" viewBox="0 0 64 56" aria-hidden="true" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round">
      <path stroke="var(--orf-border-strong)" d="M16 48h32M11 28l6-16h17m13 4 6 12" />
      <path stroke="var(--orf-text-muted)" d="M10 28h15a7 7 0 0 0 14 0h15v10a4 4 0 0 1-4 4H14a4 4 0 0 1-4-4z" />
      <path stroke="var(--orf-success-text)" d="m28 17 5 5L48 7" />
    </svg>
    <strong>{filter === "snoozed" ? "暂无稍后提醒" : filter === "unread" ? "全部处理完成" : "收件箱是空的"}</strong>
    <span>{filter === "snoozed" ? "设置提醒后，问题会在到期时回到未读列表。" : "指派、提及和回复会汇集在这里。"}</span>
  </div>;
}

export function IssueInbox() {
  const host = useFeedbackWebHost();
  const { currentUser, feedbackInvalidationKey, notify } = host.useSession();
  const { UserAvatar } = host.components;
  const mobile = useIssueMobile();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const location = useLocation();
  const breadcrumbContext = { label: "收件箱", to: location.pathname + location.search };
  const requested = params.get("filter");
  const filter = requested === "all" || requested === "snoozed" ? requested : "unread";
  const [menu, setMenu] = useState<ReminderMenu>();
  const [{ data, selection, ascending }, setInbox] = useState<InboxState>({ ascending: false });
  const [search, setSearch] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const mobileActions = useRef<HTMLDivElement>(null);
  const previousVisibleRef = useRef<FeedbackInboxItem[]>([]);
  const items = data?.items ?? [];
  const searchTokens = useMemo(() => tokenizeInboxSearch(search ?? ""), [search]);
  const hasSearch = searchTokens.length > 0;
  const visibleItems = useMemo(
    () => (hasSearch ? items.filter((item) => matchesInboxSearch(item, searchTokens)) : items),
    [hasSearch, items, searchTokens],
  );
  const mobileId = mobile ? params.get("issue") : null;
  const isInboxListNavigation = Boolean((location.state as { inboxList?: boolean } | null)?.inboxList);
  const resolvedSelection = mobile ? mobileId : inboxSelection(selection, previousVisibleRef.current, visibleItems);
  const selected = resolvedSelection ? visibleItems.find((item) => item.id === resolvedSelection) : undefined;
  const openId = mobile && mobileId && !hasSearch && !isInboxListNavigation ? mobileId : selected?.id;
  const showMobileActions = Boolean(mobile && openId && selected);
  const refresh = () => setRevision((value) => value + 1);

  useEffect(() => {
    if (!mobile || !mobileId || !data || selected) return;
    if (!hasSearch && !isInboxListNavigation) return;
    const next = new URLSearchParams(params);
    next.delete("issue");
    setParams(next, { replace: true });
  }, [data, hasSearch, isInboxListNavigation, mobile, mobileId, params, selected, setParams]);

  useEffect(() => {
    if (!visibleItems.length) return;
    previousVisibleRef.current = visibleItems;
    if (!mobile && resolvedSelection !== selection) {
      setInbox((current) => (current.selection === resolvedSelection ? current : { ...current, selection: resolvedSelection }));
    }
  }, [mobile, resolvedSelection, selection, visibleItems]);

  useEffect(() => {
    window.addEventListener("orf:issues-changed", refresh);
    window.addEventListener("orf:inbox-changed", refresh);
    return () => {
      window.removeEventListener("orf:issues-changed", refresh);
      window.removeEventListener("orf:inbox-changed", refresh);
    };
  }, []);

  useEffect(() => {
    setSearch(null);
  }, [currentUser?.id]);

  useEffect(() => {
    setInbox(current => ({ ascending: current.ascending }));
    setMenu(undefined);
    previousVisibleRef.current = [];
    if (list.current) list.current.scrollTop = 0;
  }, [filter, currentUser?.id]);

  useEffect(() => {
    const controller = new AbortController();
    setError(false);
    void apiJson<InboxData>(`/api/inbox?filter=${filter}`, { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        setInbox(current => ({
          ...current,
          data: current.ascending ? { ...result, items: reverseOrder(result.items) } : result,
        }));
      })
      .catch(() => { if (!controller.signal.aborted) setError(true); });
    return () => controller.abort();
  }, [filter, currentUser?.id, feedbackInvalidationKey, revision]);

  async function update(action: "read" | "mute" | "all" | "snooze", item?: FeedbackInboxItem, until?: string | null) {
    if (busy) return;
    setBusy(true);
    try {
      if (action === "snooze" && item) {
        await apiRequest(`/api/inbox/${encodeURIComponent(item.id)}/snooze`, { method: "PUT", body: JSON.stringify({ until }) });
        setMenu(undefined);
        notify(until ? "已设为稍后处理" : "已清除提醒");
        window.dispatchEvent(new Event("orf:inbox-changed"));
      } else if (action === "mute" && item) {
        await updateFeedbackSubscription(item.id, "muted");
        notify("已静音普通动态，仍会收到需要你处理的提醒");
        window.dispatchEvent(new Event("orf:issues-changed"));
      } else {
        await apiRequest(item ? `/api/inbox/${encodeURIComponent(item.id)}/read` : "/api/inbox/read-all", { method: "POST" });
        if (mobile && item) notify("已标为已读");
        window.dispatchEvent(new Event("orf:inbox-changed"));
      }
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, action === "snooze" ? "提醒设置失败，请重试" :
        action === "mute" ? "静音失败，请重试" : "标记已读失败，请重试"));
    } finally {
      setBusy(false);
    }
  }

  function open(item: FeedbackInboxItem) {
    setInbox(current => ({ ...current, selection: item.id }));
    if (mobile) {
      const next = new URLSearchParams(params);
      next.set("issue", item.id);
      setParams(next, { replace: Boolean(mobileId), state: { inboxList: !mobileId || location.state?.inboxList } });
    }
  }

  function openPage(item: FeedbackInboxItem) {
    const base = feedbackIssueHref(item.issueKey);
    const href = item.focusCommentId ? `${base}?comment=${encodeURIComponent(item.focusCommentId)}` : base;
    navigate(href, {
      state: { issueReturn: breadcrumbContext.to, issueReturnLabel: breadcrumbContext.label },
    });
  }

  function close() {
    if (!mobile) return setInbox(current => ({ ...current, selection: null }));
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
      if (key === "escape") {
        if (openId) close();
        else if (search !== null) setSearch(null);
        else return;
      } else if (key === "h" && selected && !busy) {
        const anchor = (showMobileActions ? mobileActions.current : list.current?.querySelector<HTMLElement>('article[aria-current="true"]'))
          ?.querySelector<HTMLElement>("[data-snooze]");
        if (!anchor) return;
        setMenu({ item: selected, anchor });
      } else if (key === "e" && selected && !busy && (selected.unread || selected.snoozedUntil)) void update("read", selected);
      else if (key === "m" && selected && !busy) void update("mute", selected);
      else if (key === "enter" && selected) openPage(selected);
      else if (visibleItems.length && (key === "j" || key === "k" || key === "arrowdown" || key === "arrowup")) {
        const down = key === "j" || key === "arrowdown";
        const index = selected ? visibleItems.indexOf(selected) : -1;
        const next = index < 0 ? (down ? 0 : visibleItems.length - 1) : Math.min(visibleItems.length - 1, Math.max(0, index + (down ? 1 : -1)));
        const row = list.current?.children[next];
        if (!mobile && list.current?.contains(document.activeElement)) {
          row?.querySelector<HTMLButtonElement>(".issue-inbox-target")?.focus({ preventScroll: true });
        }
        open(visibleItems[next]);
        row?.scrollIntoView({ block: "nearest" });
      } else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  function actions(item: FeedbackInboxItem) {
    return <>
      {(item.unread || item.snoozedUntil) && <button className="issue-control" type="button" disabled={busy} title="标为已读 (E)" aria-label="标为已读"
        onClick={() => void update("read", item)}><MailOpen size={15} />{mobile && "标为已读"}</button>}
      <button className="issue-control" type="button" data-snooze disabled={busy} title="稍后提醒 (H)" aria-label="稍后提醒"
        aria-pressed={Boolean(item.snoozedUntil)} onClick={event => setMenu({ item, anchor: event.currentTarget })}>
        <AlarmClock size={15} />{mobile && (item.snoozedUntil ? "调整提醒" : "稍后提醒")}
      </button>
      <button className="issue-control" type="button" disabled={busy} aria-label="静音" title="静音 (M)" onClick={() => void update("mute", item)}>
        <BellOff size={15} />{mobile && "静音"}
      </button>
    </>;
  }

  const Sort = ascending ? MoveUp : MoveDown;
  return <div className="issue-inbox" data-detail={Boolean(openId)} data-mobile-actions={showMobileActions}>
    <section className="issue-inbox-left" aria-label="收件箱">
      <header>
        <strong>收件箱</strong>
        <div>
          {tabs.map(({ value, label }) => <button className="issue-control" type="button" key={value} aria-pressed={filter === value}
            onClick={() => setParams(value === "unread" ? {} : { filter: value }, { replace: true })}>
            {label}
          </button>)}
        </div>
        <button className="issue-control" type="button" title={ascending ? "最新优先" : "最早优先"} aria-label="反转时间排序"
          onClick={() => setInbox(current => ({
            ...current, ascending: !current.ascending,
            data: current.data && { ...current.data, items: reverseOrder(current.data.items) },
          }))}><Sort size={15} /></button>
        <button className="issue-control" type="button" title="全部标为已读" aria-label="全部已读" disabled={busy || !data || (!data.activeCount && !data.snoozedCount)}
          onClick={() => void update("all")}><CheckCheck size={16} /></button>
        <button className="issue-control" type="button" title="搜索" aria-label="搜索收件箱" aria-expanded={search !== null}
          onClick={() => setSearch(search === null ? "" : null)}><Search size={15} /></button>
      </header>
      {search !== null && <div className="issue-inbox-search">
        <Search size={14} aria-hidden="true" />
        <input autoFocus type="search" value={search} placeholder="搜索编号、标题或成员…" aria-label="筛选收件箱动态"
          onChange={event => setSearch(event.target.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Escape") {
              event.preventDefault();
              setSearch(search ? "" : null);
            } else if (event.key === "Enter" && visibleItems.length) {
              event.preventDefault();
              open(visibleItems[0]);
              event.currentTarget.blur();
            }
          }} />
        <button type="button" className="issue-control" aria-label="关闭搜索" onClick={() => setSearch(null)}><X size={14} /></button>
      </div>}
      <div className="issue-inbox-stream" ref={list}>
        {error ? <button className="issue-retry" onClick={refresh}>收件箱加载失败，点击重试</button> :
          !data ? <span className="issue-retry">正在读取动态…</span> :
          !visibleItems.length && hasSearch ? <div className="issue-inbox-zero">
            <Search size={24} />
            <strong>没有匹配的动态</strong>
            <button type="button" className="issue-control" onClick={() => setSearch("")}>清除搜索</button>
          </div> :
          !items.length ? <InboxZero filter={filter} /> :
          visibleItems.map((item) => {
            const actor = item.actor?.name ?? (item.actorUserId ? "团队成员" : "系统");
            const reminder = item.snoozedUntil && reminderTime(item.snoozedUntil);
            return <article key={item.id} aria-current={openId === item.id} data-unread={item.unread}
              onFocus={event => {
                if (!mobile && openId !== item.id && event.target.matches(":focus-visible")) open(item);
              }}>
              <button className="issue-inbox-target" type="button" onClick={() => open(item)}
                onKeyDown={event => {
                  if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
                      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
                  event.preventDefault();
                  if (!event.repeat) openPage(item);
                }}>
                <span className="issue-unread-dot" aria-label={item.unread ? "未读" : undefined} />
                <IssueStageGlyph stage={item.stage} resolution={item.resolution} />
                <strong title={item.title}>{item.title}</strong>
                <time dateTime={item.latestAt}>{item.count ? issueTime(item.latestAt) : reminder}</time>
                <span className="issue-inbox-meta">
                  <span className="issue-number">{item.issueKey}</span>
                  {item.count > 0 && <>
                    <UserAvatar name={actor} avatarUrl={item.actor?.avatarUrl} frame={false} className="issue-avatar" />
                    <span className="issue-inbox-event">{actor} {reasons[item.kinds[0]] ?? "更新了问题"}</span>
                    {item.count > 1 && <span>+{item.count - 1}</span>}
                  </>}
                  {reminder && <span className="issue-reminder" title={reminder}>
                    <AlarmClock size={13} />{item.snoozeDue ? "提醒到期" : item.count ? reminder : "稍后提醒"}
                  </span>}
                </span>
              </button>
              {!mobile && <div className="issue-inbox-actions">{actions(item)}</div>}
            </article>;
          })}
      </div>
    </section>
    {menu && <SnoozePicker menu={menu} busy={busy} onClose={() => setMenu(undefined)}
      onSave={until => void update("snooze", menu.item, until)} />}
    {showMobileActions && selected && (
      <div className="issue-inbox-mobile-bar" ref={mobileActions} role="toolbar" aria-label="收件箱快捷操作">
        {actions(selected)}
      </div>
    )}
    {openId ? <IssueDetailPanel idOrKey={openId} focusCommentId={selected?.focusCommentId} onClose={close}
      onOpenFullPage={selected ? () => openPage(selected) : undefined}
      breadcrumbContext={breadcrumbContext} /> :
      !mobile && visibleItems.length > 0 && <div className="issue-blank-detail"><Inbox size={24} /><span>选择一条动态</span></div>}
  </div>;
}
