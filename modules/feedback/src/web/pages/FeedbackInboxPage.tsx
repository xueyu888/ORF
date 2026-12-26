import {
  CheckCircle2,
  ChevronDown,
  CircleDot,
  Clock3,
  Flag,
  Inbox,
  MessageSquare,
  RotateCcw,
  SlidersHorizontal,
  Tag,
  UserCheck,
} from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { feedbackLabelsPath } from "../../contracts/links";
import { feedbackImpactLabel } from "../../contracts/labels";
import { getFeedbackIssueReadModel, getProjectChatChannels, getUserPreferences, saveUserPreferences } from "../api";
import { FeedbackTransferMenu } from "../components/transfer";
import { FeedbackBadge, FeedbackButton, FeedbackEmptyState, FeedbackSelect, FeedbackTextInput } from "../components/controls";
import { canImportExportTeamFeedback } from "../model/capabilities";
import { feedbackIssueHref, feedbackIssueStateLabel, isFeedbackIssueOpen } from "../model/issue";
import {
  emptyFeedbackIssueListProjection,
  defaultFeedbackIssueListFilters,
  type FeedbackIssueListItem,
} from "../../contracts/issueList";
import {
  buildFeedbackIssueCurrentViewCsv,
  feedbackIssueCsvExportFileName,
} from "../../contracts/currentViewCsv";
import { downloadTextFile } from "../transfer/download";
import {
  clearStoredFeedbackIssueListFilterParams,
  feedbackIssueListFilterParamsFromPreferenceRecord,
  feedbackIssueListFilterPreferenceKey,
  feedbackIssueListFilterPreferenceRecordFromSearchParams,
  feedbackIssueListFilterQueryFromSearchParams,
  feedbackIssueListUrlStateFromSearchParams,
  readStoredFeedbackIssueListFilterParams,
} from "../model/issueListViewState";
import { useFeedbackWebHost } from "../runtime";
import { useFeedbackIssueListReadModel } from "../hooks";
import type { FeedbackWebProjectChatChannel } from "../types";

const workQueues = [
  { key: "assigned", label: "待我处理", icon: UserCheck },
  { key: "verification", label: "待我验证", icon: CheckCircle2 },
  { key: "unread", label: "新动态", icon: Inbox },
  { key: "triage", label: "待分诊", icon: Flag },
] as const;

export function FeedbackInboxPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const host = useFeedbackWebHost();
  const { currentUser, feedbackInvalidationKey, notify, projects } = host.useSession();
  const currentUserId = currentUser?.id ?? null;
  const suppressNextPreferenceRestoreRef = useRef(false);
  const searchParamSignature = searchParams.toString();
  const listQuery = useMemo(() => feedbackIssueListFilterQueryFromSearchParams(searchParams), [searchParamSignature, searchParams]);
  const feedbackReadModel = useFeedbackIssueListReadModel(Boolean(currentUser), `${feedbackInvalidationKey}:${listQuery}`, listQuery);
  const feedbackData = feedbackReadModel.data;
  const issueList = feedbackData.list ?? emptyFeedbackIssueListProjection;
  const {
    assigneeUserId,
    authorUserId,
    cause,
    impact,
    listState,
    priority,
    projectId,
    query,
    resolution,
    sort,
    stage,
  } = useMemo(() => feedbackIssueListUrlStateFromSearchParams(searchParams), [searchParamSignature, searchParams]);
  const [projectChannels, setProjectChannels] = useState<FeedbackWebProjectChatChannel[]>([]);
  const [projectChannelsLoading, setProjectChannelsLoading] = useState(false);
  const [csvExporting, setCsvExporting] = useState(false);
  const [filtersExpanded, setFiltersExpanded] = useState(false);
  const selectedProject = useMemo(
    () => projects.find((project) => project.id === projectId) ?? null,
    [projects, projectId],
  );
  const canImportExport = canImportExportTeamFeedback(currentUser);
  const issueCounts = issueList.counts;
  const labelOptions = issueList.labelOptions;
  const assigneeOptions = issueList.assigneeOptions;
  const authorOptions = issueList.authorOptions;
  const projectOptions = useMemo(
    () => [...projects].sort((left, right) => left.name.localeCompare(right.name, "zh-Hans-CN")),
    [projects],
  );

  const persistFilterPreference = useCallback((nextSearchParams: URLSearchParams) => {
    const record = feedbackIssueListFilterPreferenceRecordFromSearchParams(nextSearchParams);
    clearStoredFeedbackIssueListFilterParams();
    if (!record) suppressNextPreferenceRestoreRef.current = true;
    if (!currentUserId) return;
    void saveUserPreferences({
      filterPreferences: {
        [feedbackIssueListFilterPreferenceKey]: record,
      },
    }).catch(() => {
      // Filter persistence is an optional personal preference; the URL remains the current view state.
    });
  }, [currentUserId]);

  useEffect(() => {
    let cancelled = false;
    if (searchParamSignature) return () => {
      cancelled = true;
    };
    if (suppressNextPreferenceRestoreRef.current) {
      suppressNextPreferenceRestoreRef.current = false;
      return () => {
        cancelled = true;
      };
    }

    async function restoreFilterPreference() {
      if (currentUserId) {
        try {
          const preferences = await getUserPreferences({ userId: currentUserId });
          if (cancelled) return;
          const preferenceParams = feedbackIssueListFilterParamsFromPreferenceRecord(
            preferences.filterPreferences[feedbackIssueListFilterPreferenceKey],
          );
          if (preferenceParams) {
            setSearchParams(preferenceParams, { replace: true });
            return;
          }
        } catch {
          // Fall through to the legacy local preference migration path.
        }
      }

      const storedParams = readStoredFeedbackIssueListFilterParams();
      if (storedParams) {
        setSearchParams(storedParams, { replace: true });
        const record = feedbackIssueListFilterPreferenceRecordFromSearchParams(storedParams);
        if (currentUserId && record) {
          void saveUserPreferences({
            filterPreferences: {
              [feedbackIssueListFilterPreferenceKey]: record,
            },
          }).catch(() => {
            // Legacy migration failure does not affect the current URL-restored view.
          });
        }
        clearStoredFeedbackIssueListFilterParams();
        return;
      }
      clearStoredFeedbackIssueListFilterParams();
    }

    void restoreFilterPreference();
    return () => {
      cancelled = true;
    };
  }, [currentUserId, searchParamSignature, setSearchParams]);

  useEffect(() => {
    let cancelled = false;
    if (!selectedProject) {
      setProjectChannels([]);
      setProjectChannelsLoading(false);
      return () => {
        cancelled = true;
      };
    }

    setProjectChannelsLoading(true);
    getProjectChatChannels(selectedProject.id)
      .then((response) => {
        if (cancelled) return;
        setProjectChannels(response.channels);
      })
      .catch(() => {
        if (cancelled) return;
        setProjectChannels([]);
      })
      .finally(() => {
        if (!cancelled) setProjectChannelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProject]);

  const filteredFeedback = issueList.items;

  const selectedQueue = workQueues.find((queue) => queue.key === listState);
  const activeFilterCount = [
    query.trim().length > 0,
    listState !== "open",
    stage !== "All",
    resolution !== "All",
    cause !== "All",
    impact !== "All",
    priority !== "All",
    assigneeUserId !== "All",
    authorUserId !== "All",
    projectId !== "All",
    sort !== defaultFeedbackIssueListFilters.sort,
  ].filter(Boolean).length;
  const hasActiveFilters = activeFilterCount > 0;
  const setFilter = (key: string, value: string, defaultValue: string) => {
    const next = new URLSearchParams(searchParams);
    if (key === "state") next.delete("view");
    if (value === defaultValue || !value.trim()) {
      next.delete(key);
    } else {
      next.set(key, value);
    }
    persistFilterPreference(next);
    setSearchParams(next, { replace: true });
  };

  const resetFilters = () => {
    const next = new URLSearchParams();
    persistFilterPreference(next);
    setSearchParams(next, { replace: true });
  };
  const exportCurrentViewCsv = useCallback(async () => {
    if (csvExporting) return;
    setCsvExporting(true);
    const exportedAt = new Date().toISOString();
    try {
      const exportData = await getFeedbackIssueReadModel(listQuery);
      const exportList = exportData.list ?? issueList;
      const csv = buildFeedbackIssueCurrentViewCsv({
        exportedAt,
        filters: exportList.filters,
        items: exportList.items,
      });
      downloadTextFile({
        content: csv,
        fileName: feedbackIssueCsvExportFileName(exportedAt),
        mimeType: "text/csv;charset=utf-8",
      });
      notify(`已导出 ${exportList.items.length} 条反馈`);
    } catch {
      notify("反馈导出失败");
    } finally {
      setCsvExporting(false);
    }
  }, [csvExporting, issueList, listQuery, notify]);

  return (
    <div className="orf-feedback-workbench feedback-issue-page">
      <header className="feedback-issue-header">
        <div>
          <h1 className="sr-only">反馈</h1>
          <div className="feedback-issue-header-counts">
            <span><CircleDot aria-hidden="true" /> {issueCounts.open} 未关闭</span>
            <span><CheckCircle2 aria-hidden="true" /> {issueCounts.closed} 已关闭</span>
          </div>
        </div>
        <div className="feedback-issue-header-actions">
          <FeedbackTransferMenu
            canImportExport={canImportExport}
            csvDisabled={feedbackReadModel.loading || csvExporting}
            notify={notify}
            onExportCurrentViewCsv={exportCurrentViewCsv}
            onImportCommitted={feedbackReadModel.reload}
          />
          <div className="feedback-issue-index-links" aria-label="反馈索引">
            <Link className="feedback-issue-index-link" to={feedbackLabelsPath}><Tag aria-hidden="true" /> 分类 <strong>{labelOptions.length}</strong></Link>
          </div>
        </div>
      </header>

      {selectedProject && (
        <section className="feedback-project-chat-panel" aria-label="项目绑定群">
          <div className="feedback-project-chat-summary">
            <span>绑定群</span>
            <strong>{projectChannelsLoading ? "..." : projectChannels.length}</strong>
          </div>
          <div className="feedback-project-chat-list">
            {projectChannelsLoading ? (
              <span>加载中</span>
            ) : projectChannels.length > 0 ? (
              projectChannels.slice(0, 4).map((channel) => (
                <Link key={channel.id} className="feedback-project-chat-link" to={`/chat/${encodeURIComponent(channel.id)}`}>
                  <MessageSquare aria-hidden="true" />
                  {channel.displayName}
                </Link>
              ))
            ) : (
              <span>未绑定</span>
            )}
          </div>
          <div className="feedback-project-chat-actions">
            <Link to={`/chat?create=channel&projectId=${encodeURIComponent(selectedProject.id)}`}>新建项目群</Link>
            <Link to="/chat">去聊天</Link>
          </div>
        </section>
      )}

      <div className="feedback-query-bar" data-expanded={filtersExpanded}>
        <button
          aria-controls="feedback-issue-query-panel"
          aria-expanded={filtersExpanded}
          className="feedback-mobile-filter-toggle"
          type="button"
          onClick={() => setFiltersExpanded((value) => !value)}
        >
          <SlidersHorizontal aria-hidden="true" /> 筛选条件
          {activeFilterCount > 0 && <strong>{activeFilterCount}</strong>}
          <ChevronDown aria-hidden="true" />
        </button>
        <div id="feedback-issue-query-panel" className="feedback-issue-query-panel" role="search" aria-label="反馈筛选">
          <FeedbackTextInput
            ariaLabel="搜索反馈"
            value={query}
            onValueChange={(value) => setFilter("q", value, "")}
            placeholder="搜索标题、ID 或正文"
            title="支持 is:open label:技术问题 等筛选语法"
          />
          <FeedbackSelect
            label="项目"
            searchable
            value={projectId}
            onChange={(value) => setFilter("project", value, "All")}
            options={[
              { value: "All", label: "全部项目" },
              { value: "unassigned", label: "未归属项目" },
              ...projectOptions.map((item) => ({ value: item.id, label: item.name })),
            ]}
          />
          <FeedbackSelect label="处理人" searchable value={assigneeUserId} onChange={(value) => setFilter("assignee", value, "All")}
            options={[{ value: "All", label: "全部处理人" }, ...assigneeOptions]} />
          <FeedbackSelect label="分类" searchable value={cause} onChange={(value) => setFilter("label", value, "All")}
            options={[{ value: "All", label: "全部分类" }, ...labelOptions]} />
          {filtersExpanded && (
            <>
              <FeedbackSelect label="作者" searchable value={authorUserId} onChange={(value) => setFilter("author", value, "All")}
                options={[{ value: "All", label: "全部作者" }, ...authorOptions]} />
              <FeedbackSelect label="影响" value={impact} onChange={(value) => setFilter("impact", value, "All")}
                options={[
                  { value: "All", label: "全部影响" },
                  ...(["critical", "high", "medium", "low"] as const).map((value) => ({ value, label: feedbackImpactLabel[value] })),
                ]} />
              <FeedbackSelect label="排序" value={sort} onChange={(value) => setFilter("sort", value, defaultFeedbackIssueListFilters.sort)}
                options={[
                  { value: "updated-desc", label: "最近更新" },
                  { value: "created-desc", label: "最近创建" },
                  { value: "priority", label: "优先级" },
                ]} />
              <FeedbackButton disabled={!hasActiveFilters} onClick={resetFilters} variant="secondary">
                <RotateCcw aria-hidden="true" />
                重置
              </FeedbackButton>
            </>
          )}
        </div>
      </div>

      <section className="feedback-issue-list">
        <div className="feedback-issue-work-queue" aria-label="反馈工作队列">
          {workQueues.map(({ key, label, icon: Icon }) => (
            <IssueStateButton key={key} active={listState === key} onClick={() => setFilter("state", key, "open")}>
              <Icon aria-hidden="true" /> {label} <strong>{issueCounts[key]}</strong>
            </IssueStateButton>
          ))}
        </div>
        <div className="feedback-issue-list-head">
          <div className="feedback-issue-state-tabs">
            {selectedQueue ? (
              <>
                <strong>{selectedQueue.label}</strong>
                <FeedbackButton variant="ghost" size="sm" onClick={() => setFilter("state", "all", "open")}>
                  <RotateCcw aria-hidden="true" /> 返回全部列表
                </FeedbackButton>
              </>
            ) : (
              <>
                <IssueStateButton active={listState === "open"} onClick={() => setFilter("state", "open", "open")}>
                  <CircleDot aria-hidden="true" />
                  未关闭 <strong>{issueCounts.open}</strong>
                </IssueStateButton>
                <IssueStateButton active={listState === "closed"} onClick={() => setFilter("state", "closed", "open")}>
                  <CheckCircle2 aria-hidden="true" />
                  已关闭 <strong>{issueCounts.closed}</strong>
                </IssueStateButton>
                <IssueStateButton active={listState === "all"} onClick={() => setFilter("state", "all", "open")}>
                  全部 <strong>{issueCounts.all}</strong>
                </IssueStateButton>
              </>
            )}
          </div>
          <span className="feedback-issue-match-count">已加载 {filteredFeedback.length} / {issueList.matchedCount} 条匹配</span>
        </div>

        {filteredFeedback.length > 0 ? (
          <div className="feedback-issue-rows">
            {filteredFeedback.map((item) => (
              <FeedbackIssueRow key={item.feedback.id} item={item} />
            ))}
          </div>
        ) : feedbackReadModel.loading ? (
          <FeedbackEmptyState title="反馈加载中" description="正在读取反馈列表。" />
        ) : feedbackReadModel.error ? (
          <FeedbackEmptyState title="反馈读取失败" description={feedbackReadModel.error} />
        ) : !hasActiveFilters && issueCounts.all === 0 ? (
          <FeedbackEmptyState
            description="新反馈出现后，会在这里进入分诊、处理和验证队列。"
            icon={<Inbox />}
            title="还没有反馈"
          />
        ) : (
          <FeedbackEmptyState title="没有匹配的反馈" description="调整搜索或筛选条件后再看。" />
        )}
        {filteredFeedback.length > 0 && (
          <div className="feedback-issue-list-footer">
            <span>已显示 {filteredFeedback.length} / {issueList.matchedCount}</span>
            {feedbackReadModel.hasMore ? (
              <FeedbackButton loading={feedbackReadModel.loadingMore} onClick={feedbackReadModel.loadMore} variant="secondary">
                加载更多
              </FeedbackButton>
            ) : (
              <span>已全部加载</span>
            )}
          </div>
        )}
      </section>
    </div>
  );
}

function IssueStateButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button className="feedback-issue-state-button" aria-pressed={active} type="button" onClick={onClick}>
      {children}
    </button>
  );
}

function FeedbackIssueRow({ item }: { item: FeedbackIssueListItem }) {
  const { UserAvatar } = useFeedbackWebHost().components;
  const feedback = item.feedback;
  const open = isFeedbackIssueOpen(feedback);

  return (
    <Link className="feedback-issue-row" data-requires-action={feedback.requiresAction ? "true" : "false"} data-unread={feedback.unread ? "true" : "false"} to={feedbackIssueHref(feedback.id)}>
      <div className="feedback-issue-row-icon" data-open={open ? "true" : "false"}>
        {feedback.unread && <span className="feedback-issue-row-unread-dot" aria-label="有新动态" />}
        {open ? <CircleDot aria-hidden="true" /> : <CheckCircle2 aria-hidden="true" />}
      </div>
      <div className="feedback-issue-row-main">
        <div className="feedback-issue-row-title-line">
          <span className="feedback-issue-number" title={feedback.id}>{feedback.issueKey}</span>
          <h2 title={feedback.title}>{feedback.title}</h2>
          <div className="feedback-issue-labels">
            {feedback.unread && <FeedbackBadge tone="accent">新动态</FeedbackBadge>}
            {feedback.requiresAction && <FeedbackBadge tone="warning">
              {feedback.capabilities.verificationRole === "admin_takeover" ? "待接管" : feedback.capabilities.canAcceptVerification ? "待我验证" : "待处理"}
            </FeedbackBadge>}
            {item.labels.map((label) => (
              <FeedbackBadge key={label.key} tone={label.tone}>{label.name}</FeedbackBadge>
            ))}
          </div>
        </div>
        {item.preview && (
          <p className="feedback-issue-preview">
            {item.preview}
          </p>
        )}
        <div className="feedback-issue-meta">
          <span>{item.authorName} 创建于 {formatFeedbackDate(feedback.createdAt)}</span>
          <span>{item.projectName ?? "未归属项目"}</span>
          <span>{feedbackIssueStateLabel(feedback)}</span>
        </div>
      </div>
      <div className="feedback-issue-row-side" aria-label="反馈元数据">
        <div className="feedback-issue-assignee" title={`处理人：${item.assigneeName}`}>
          <UserAvatar avatarUrl={item.assigneeAvatarUrl} className="feedback-avatar-24" frame={false} name={item.assigneeName} />
          <span>{item.assigneeName}</span>
        </div>
        <div className="feedback-issue-side-stat" title="评论">
          <MessageSquare aria-hidden="true" />
          <span>{item.commentCount}</span>
        </div>
        <div className="feedback-issue-side-stat" title="最近更新">
          <Clock3 aria-hidden="true" />
          <time dateTime={item.lastActivityAt} title={new Date(item.lastActivityAt).toLocaleString("zh-CN")}>{formatLastActivity(item.lastActivityAt)}</time>
        </div>
      </div>
    </Link>
  );
}

function formatLastActivity(value: string) {
  const minutes = Math.floor((Date.now() - Date.parse(value)) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return formatFeedbackDate(value);
}

function formatFeedbackDate(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) {
    return value;
  }

  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit" }).format(date);
}
