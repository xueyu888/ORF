import { ChevronDown, ChevronUp, Link2 } from "lucide-react";
import { useEffect, useReducer, useState } from "react";
import { SelectMenu } from "../../../components/SelectMenu";
import { getFeedbackReferences, type FeedbackReferenceSummary } from "../../../feedback/feedbackWebClient";
import { getWorkLogParticipatedIssues } from "../../../state/apiClient";
import { useRealtimeInvalidations } from "../../../state/OrfProvider";
import type { WorkLogEntry } from "../../../types/orf";
import { readModelInvalidationKey } from "../../realtime/readModelInvalidations";
import { todayValue } from "./shared";

type Issue = Pick<FeedbackReferenceSummary, "id" | "issueKey" | "title">;

function label(issue: Issue) {
  return `${issue.issueKey}  ${issue.title}`;
}

export function WorkLogIssuePicker({ date, disabled, entry, selectedId, onChange }: {
  date: string;
  disabled: boolean;
  entry: WorkLogEntry | null;
  selectedId: string;
  onChange: (issueId: string | null) => void;
}) {
  const { readModelInvalidations, realtimeConnectionEpoch } = useRealtimeInvalidations();
  const revision = readModelInvalidationKey(readModelInvalidations, "feedback");
  const [localRevision, refresh] = useReducer((n) => n + 1, 0);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [participated, setParticipated] = useState<Issue[]>();
  const [results, setResults] = useState<Issue[]>();
  const [unavailable, setUnavailable] = useState(false);

  useEffect(() => {
    window.addEventListener("orf:issues-changed", refresh);
    return () => window.removeEventListener("orf:issues-changed", refresh);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void getWorkLogParticipatedIssues(date, controller.signal).then(
      ({ issues }) => { if (!controller.signal.aborted) setParticipated(issues); },
      () => { if (!controller.signal.aborted) setParticipated([]); },
    );
    return () => controller.abort();
  }, [date, revision, realtimeConnectionEpoch, localRevision]);

  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const { signal } = controller;
      // Fetch the selected ID independently. It can be older than the most recent page.
      void Promise.all([
        getFeedbackReferences({ query, limit: 50, signal }),
        selectedId ? getFeedbackReferences({ ids: [selectedId], signal }) : [],
      ]).then(([items, selected]) => {
        if (signal.aborted) return;
        setResults([...selected, ...items]);
        setUnavailable(false);
      }).catch(() => {
        if (!signal.aborted) setUnavailable(true);
      });
    }, query ? 180 : 0);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [selectedId, query, revision, realtimeConnectionEpoch, localRevision]);

  const candidates = new Map<string, Issue>();
  if (selectedId) candidates.set(selectedId, {
    id: selectedId,
    issueKey: entry?.issueId === selectedId && entry.issueKeySnapshot || "已关联问题",
    title: entry?.issueId === selectedId && entry.issueTitleSnapshot || "",
  });
  for (const issue of participated ?? []) candidates.set(issue.id, issue);
  for (const issue of results ?? []) candidates.set(issue.id, issue);
  const participationTitle = `${date === todayValue() ? "今日" : "当日"}我参与的问题`;

  return (
    <section className="work-logs-issues" aria-label="日志关联问题">
      <SelectMenu
        ariaLabel="关联问题"
        variant="chip"
        searchable
        searchPlaceholder="搜索编号或标题…"
        disabled={disabled}
        leadingIcon={<Link2 size={14} />}
        options={[
          { label: selectedId ? "取消关联" : "关联问题", value: "", alwaysVisible: true },
          ...Array.from(candidates.values(), (item) => ({ value: item.id, label: label(item) })),
        ]}
        onSearchQueryChange={setQuery}
        onChange={(id) => onChange(id || null)}
        value={selectedId}
      />
      {unavailable && <button type="button" className="work-logs-issues-retry" onClick={refresh}>问题列表暂不可用 · 重试</button>}
      {!!participated?.length && <>
        {participated.length <= 2 ? <span>{participationTitle}</span> : (
          <button type="button" className="work-logs-expand-issues"
            aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {participationTitle} · {participated.length}
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </button>
        )}
        <div className="work-logs-issue-choices">
          {(expanded ? participated : participated.slice(0, 2)).map((issue) => (
            <button key={issue.id} type="button" title={label(issue)} disabled={disabled}
              aria-pressed={issue.id === selectedId}
              onClick={() => onChange(issue.id === selectedId ? null : issue.id)}>
              <b>{issue.issueKey}</b><span>{issue.title}</span>
            </button>
          ))}
        </div>
      </>}
    </section>
  );
}
