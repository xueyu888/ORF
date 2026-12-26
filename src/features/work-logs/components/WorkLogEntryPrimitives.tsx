import { ExternalLink, MessageCircle } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "../../../components/ui";
import type { WorkLogEntry, WorkLogReportDayCell } from "../../../types/orf";
import { OrfRichTextMarkdownViewer } from "../../rich-text/OrfRichTextMarkdownViewer";
import { formatWorkLogDurationMinutes, formatWorkLogProgressEstimate } from "../workLogEditorModel";
import { formatActivityTime } from "./shared";

export function WorkLogIssueLink({ entry }: { entry: WorkLogEntry }) {
  if (!entry.issueId) return null;
  return (
    <Link className="work-logs-issue-link" to={`/issues/${encodeURIComponent(entry.issueKeySnapshot || entry.issueId)}`}
      title={entry.issueTitleSnapshot || undefined}>
      {entry.issueKeySnapshot || "关联问题"}
    </Link>
  );
}

export function WorkLogCommentButton({
  count,
  label,
  onClick,
}: {
  count: number;
  label: string;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant="secondary"
      className="work-logs-comment-button"
      aria-label={label}
      onClick={onClick}
    >
      <MessageCircle className="h-4 w-4" />
      {count > 0 ? `评论 ${count}` : "评论"}
    </Button>
  );
}

export function WorkLogMarkdown({ body }: { body: string }) {
  return (
    <div className="work-logs-activity-markdown">
      <OrfRichTextMarkdownViewer
        body={body}
        compact
      />
    </div>
  );
}

export function WorkLogReportEntries({
  cell,
  onClose,
}: {
  cell: WorkLogReportDayCell;
  onClose?: () => void;
}) {
  return (
    <div className="work-logs-report-entries">
      {cell.entries.map((entry) => {
        const duration = formatWorkLogDurationMinutes(entry.durationMinutes);
        const progress = formatWorkLogProgressEstimate(entry.remainingEstimatePercent);
        return (
          <article className="work-logs-report-entry" key={entry.id}>
            <div className="work-logs-report-entry-meta">
              {entry.objectiveId ? (
                <Link
                  to={`/tasks#objective:${encodeURIComponent(entry.objectiveId)}`}
                  onClick={onClose}
                >
                  {entry.classificationTitle}
                </Link>
              ) : (
                <strong>{entry.classificationTitle}</strong>
              )}
              <time>{formatActivityTime(entry.updatedAt)}</time>
              {duration && <span className="work-logs-duration-pill">{duration}</span>}
              {progress && <span className="work-logs-progress-pill">{progress}</span>}
            </div>
            <WorkLogMarkdown body={entry.bodyMarkdown} />
            <Link
              className="work-logs-report-entry-link"
              to={`/work-logs?view=today&date=${cell.date}&entry=${encodeURIComponent(entry.id)}`}
              onClick={onClose}
            >
              在团队动态中查看
              <ExternalLink size={14} aria-hidden="true" />
            </Link>
          </article>
        );
      })}
    </div>
  );
}
