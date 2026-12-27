import { ArrowLeft, CheckCircle2, CircleDot, Tag } from "lucide-react";
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { issuesRootPath } from "../../contracts/links";
import {
  feedbackIssueLabelIndexItems,
  type FeedbackIssueLabelIndexItem,
  type FeedbackIssueLabelIndexSortKey,
} from "../model/issueMetadata";
import { useFeedbackWebHost } from "../runtime";
import { useFeedbackIssueReadModel } from "../hooks";

export function FeedbackLabelsPage() {
  const host = useFeedbackWebHost();
  const { SelectMenu } = host.components;
  const { currentUser, feedbackInvalidationKey } = host.useSession();
  const feedbackReadModel = useFeedbackIssueReadModel(Boolean(currentUser), feedbackInvalidationKey, "state=all");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<FeedbackIssueLabelIndexSortKey>("name-asc");
  const visibleFeedback = useMemo(
    () => currentUser?.status === "active" || currentUser?.role === "admin" ? feedbackReadModel.data.feedback : [],
    [currentUser, feedbackReadModel.data.feedback],
  );
  const labels = useMemo(() => feedbackIssueLabelIndexItems(visibleFeedback, sort), [sort, visibleFeedback]);
  const filteredLabels = useMemo(() => filterFeedbackIssueLabels(labels, query), [labels, query]);

  return (
    <div className="orf-feedback-workbench">
      <header className="feedback-index-header">
        <div className="feedback-index-title-block">
          <Link className="feedback-issue-back-link" to={issuesRootPath}>
            <ArrowLeft aria-hidden="true" />
            全部问题
          </Link>
          <h1>标签</h1>
          <p>按问题标签查看未关闭和已关闭的数量。</p>
        </div>
        <div className="feedback-index-summary">
          <Tag aria-hidden="true" />
          <strong>{labels.length}</strong>
          <span>个标签</span>
        </div>
      </header>

      <div className="feedback-index-toolbar">
        <input className="feedback-text-input" aria-label="搜索标签" value={query}
          onChange={(event) => setQuery(event.target.value)} placeholder="搜索全部标签" />
        <SelectMenu
          ariaLabel="排序"
          value={sort}
          onChange={setSort}
          options={[
            { value: "name-asc", label: "名称" },
            { value: "feedback-desc", label: "问题数最多" },
            { value: "open-desc", label: "未关闭数最多" },
          ]}
        />
      </div>

      <section className="feedback-label-list">
        <div className="feedback-label-list-head">
          <span>{filteredLabels.length} 个标签</span>
          <span>点击标签查看相关问题</span>
        </div>
        {feedbackReadModel.error ? (
          <div className="feedback-empty-state" role="alert">{feedbackReadModel.error}
            <button className="issue-control" onClick={() => void feedbackReadModel.reload()}>重试</button>
          </div>
        ) : filteredLabels.length > 0 ? (
          <div>
            {filteredLabels.map((label) => (
              <FeedbackLabelRow key={label.key} label={label} />
            ))}
          </div>
        ) : (
          <div className="feedback-empty-state" role="status">
            {feedbackReadModel.loading ? "正在加载标签…" : query.trim() ? "没有匹配的标签" : "暂无标签"}
          </div>
        )}
      </section>
    </div>
  );
}

function FeedbackLabelRow({ label }: { label: FeedbackIssueLabelIndexItem }) {
  return (
    <Link className="feedback-label-row" to={`${issuesRootPath}?label=${encodeURIComponent(label.name)}`}>
      <span className="feedback-badge" data-tone={label.tone}>{label.name}</span>
      <div className="feedback-label-stats" aria-label="标签下的问题统计">
        <span><CircleDot aria-hidden="true" /> {label.openCount} 未关闭</span>
        <span><CheckCircle2 aria-hidden="true" /> {label.closedCount} 已关闭</span>
        <strong>{label.feedbackCount}</strong>
      </div>
    </Link>
  );
}

function filterFeedbackIssueLabels(labels: readonly FeedbackIssueLabelIndexItem[], query: string) {
  const normalizedQuery = normalizeSearchText(query);
  if (!normalizedQuery) return labels;
  return labels.filter((label) => {
    const searchable = normalizeSearchText(label.name);
    return normalizedQuery.split(" ").every((token) => searchable.includes(token));
  });
}

function normalizeSearchText(value: string) {
  return value.replace(/\s+/g, " ").trim().toLocaleLowerCase();
}
