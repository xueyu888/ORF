import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Unlink,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FeedbackExternalLink, FeedbackExternalPipelineStatus } from "../contracts";
import { feedbackMutationFailureMessage, removeFeedbackExternalLink } from "./api";
import { issueTime } from "./model/issue";
import { useFeedbackWebHost } from "./runtime";

type ExternalLinksProps = {
  links?: readonly FeedbackExternalLink[];
  feedbackId?: string;
  canUnlink?: boolean;
};

const linkStates = {
  committed: { label: "已提交", Icon: GitCommitHorizontal },
  opened: { label: "待合并", Icon: GitPullRequest },
  draft: { label: "草稿", Icon: GitPullRequestDraft },
  closed: { label: "已关闭", Icon: GitPullRequestClosed },
  merged: { label: "已合并", Icon: GitMerge },
} as const;

const pipelineLabels: Record<FeedbackExternalPipelineStatus, string> = {
  success: "通过",
  failed: "失败",
  running: "运行中",
  pending: "等待中",
  canceled: "已取消",
};

const collapsedLinkLimit = 2;

type MergeWarning = { label: string; conflict?: true };

function mergeWarning(status: FeedbackExternalLink["mergeStatus"]): MergeWarning | undefined {
  switch (status) {
    case "conflict":
    case "cannot_be_merged": return { label: "存在合并冲突", conflict: true };
    case "need_rebase": return { label: "需要变基" };
    case "not_approved": return { label: "等待审批" };
    case "discussions_not_resolved": return { label: "讨论未解决" };
    case "needs_attention":
    case "blocked_status": return { label: "需要处理" };
  }
}

function summarizeRequests(links: readonly FeedbackExternalLink[]) {
  const requests = links.filter(link => link.linkKind === "merge_request").map(link => {
    const warning = mergeWarning(link.mergeStatus);
    const rank = link.pipelineStatus === "failed" || warning?.conflict ? 0
      : warning ? 1
      : link.pipelineStatus === "running" || link.pipelineStatus === "pending" || link.isDraft ? 2
      : link.state === "opened" ? 3 : link.state === "merged" ? 4 : 5;
    return { link, warning, rank };
  }).sort((a, b) => a.rank - b.rank);
  return { requests, attentionCount: requests.filter(item => item.rank <= 1).length };
}

function CodeBadge({
  link,
  extra = 0,
  summary,
}: {
  link: FeedbackExternalLink;
  extra?: number;
  summary?: { warning?: string; critical: boolean; attentionCount: number };
}) {
  const status = link.state === "opened" && link.isDraft ? "draft" : link.state;
  const { Icon, label } = linkStates[status];
  const pipelineLabel = link.pipelineStatus ? `CI ${pipelineLabels[link.pipelineStatus]}` : "";
  return (
    <span
      className="issue-code-badge"
      data-state={status}
      title={["GitLab", link.repoPath, link.displayRef, label, pipelineLabel, summary?.warning, link.title,
        summary?.attentionCount ? `${summary.attentionCount} 个合并请求需处理` : ""].filter(Boolean).join(" · ")}
    >
      <Icon size={14} aria-hidden />
      <span>{link.displayRef}</span>
      <span className="issue-code-label">{label}</span>
      {summary && link.pipelineStatus && (
        <i className="issue-code-pipeline-dot" data-pipeline={link.pipelineStatus} role="img"
          aria-label={pipelineLabel} />
      )}
      {summary && summary.attentionCount > 0 && <AlertTriangle size={13} className="issue-code-warning"
        data-critical={summary.critical} role="img" aria-label={summary.warning ?? pipelineLabel} />}
      {extra > 0 && <span>+{extra}</span>}
    </span>
  );
}

export function IssueMergeRequestBadge({ links }: { links?: readonly FeedbackExternalLink[] }) {
  const { requests, attentionCount } = summarizeRequests(links ?? []);
  const [first] = requests;
  if (!first) return null;
  return <CodeBadge link={first.link} extra={requests.length - 1}
    summary={{ warning: first.warning?.label, critical: first.rank === 0, attentionCount }} />;
}

export function IssueExternalLinks({ links, feedbackId, canUnlink }: ExternalLinksProps) {
  const { notify } = useFeedbackWebHost().useSession();
  const [expanded, setExpanded] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [unlinkingId, setUnlinkingId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
  }, []);

  if (!links?.length) return null;

  const { requests, attentionCount } = summarizeRequests(links);
  const commits = links.filter(link => link.linkKind === "commit");
  const limit = Math.max(collapsedLinkLimit, attentionCount);
  const remaining = links.length - limit;
  const visibleRequests = expanded ? requests : requests.slice(0, limit);
  const visibleCommits = expanded ? commits : commits.slice(0, limit - visibleRequests.length);
  const allowUnlink = Boolean(canUnlink && feedbackId);

  async function handleCopyBranch(link: FeedbackExternalLink) {
    if (!link.branchName) return;
    try {
      await navigator.clipboard.writeText(link.branchName);
      setCopiedId(link.id);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1500);
      notify("已复制分支名");
    } catch {
      notify("无法访问剪贴板，请手动复制分支名");
    }
  }

  async function handleUnlink(link: FeedbackExternalLink) {
    if (!feedbackId || unlinkingId) return;
    if (!window.confirm(`解除与 ${link.repoPath} ${link.displayRef} 的关联？\n不会删除 GitLab 上的代码。解除后无法在此撤销。`)) return;
    setUnlinkingId(link.id);
    try {
      await removeFeedbackExternalLink(feedbackId, link.id);
      notify(`已解除 ${link.displayRef} 的关联`);
      window.dispatchEvent(new Event("orf:issues-changed"));
    } catch (error) {
      notify(feedbackMutationFailureMessage(error, "解除代码关联失败"));
    } finally {
      setUnlinkingId(null);
    }
  }

  function unlinkButton(link: FeedbackExternalLink) {
    if (!allowUnlink) return null;
    return (
      <button
        type="button"
        className="issue-code-unlink"
        aria-label={`解除关联 ${link.displayRef}`}
        title="解除关联"
        disabled={unlinkingId !== null}
        onClick={() => void handleUnlink(link)}
      >
        <Unlink size={14} aria-hidden />
      </button>
    );
  }

  return (
    <section className="issue-code" aria-label="GitLab 代码关联">
      <h3>
        代码关联
        <small>{[
          requests.length && `${requests.length} 个合并请求`,
          commits.length && `${commits.length} 个提交`,
        ].filter(Boolean).join(" · ")}</small>
        {attentionCount > 0 && <span className="issue-code-attention">{attentionCount} 个需处理</span>}
      </h3>

      {visibleRequests.length > 0 && (
        <ul className="issue-code-mr-list">
          {visibleRequests.map(({ link, warning }) => {
            const label = link.title || link.repoPath || link.displayRef;
            const hasUrl = /^https?:\/\//i.test(link.url);
            const showClosing = Boolean(link.hasClosingKeyword && link.state !== "merged" && link.state !== "closed");
            const showApprovals = link.approvalCount != null;
            const approvalsMet = link.approvalsRequired != null && link.approvalsRequired > 0
              ? (link.approvalCount ?? 0) >= link.approvalsRequired
              : (link.approvalCount ?? 0) > 0;
            const approvalText = link.approvalsRequired != null && link.approvalsRequired > 0
              ? `${link.approvalCount}/${link.approvalsRequired} 审批`
              : `${link.approvalCount} 审批`;
            const footerMeta = [
              link.repoPath,
              link.authorName,
              link.updatedAt ? issueTime(link.updatedAt) : "",
            ].filter(Boolean).join(" · ");
            const hasChips = Boolean(
              link.branchName || link.pipelineStatus || showApprovals || warning || showClosing,
            );

            return (
              <li key={link.id} className="issue-code-mr-card">
                <div className="issue-code-mr-head">
                  <CodeBadge link={link} />
                  <div className="issue-code-mr-title">
                    {hasUrl ? (
                      <a href={link.url} target="_blank" rel="noreferrer">
                        <span>{label}</span>
                        <ArrowUpRight size={14} aria-hidden />
                      </a>
                    ) : (
                      <span>{label}</span>
                    )}
                  </div>
                  {unlinkButton(link)}
                </div>

                {hasChips && (
                  <div className="issue-code-mr-chips">
                    {link.pipelineStatus && (
                      <span
                        className="issue-code-pipeline"
                        data-pipeline={link.pipelineStatus}
                        title={`CI 流水线：${pipelineLabels[link.pipelineStatus]}`}
                      >
                        <i className="issue-code-pipeline-dot" data-pipeline={link.pipelineStatus} aria-hidden />
                        <span>CI {pipelineLabels[link.pipelineStatus]}</span>
                      </span>
                    )}

                    {showApprovals && (
                      <span className="issue-code-approvals" data-approved={approvalsMet ? "true" : "false"}>
                        {approvalsMet && <Check size={12} aria-hidden />}{approvalText}
                      </span>
                    )}

                    {warning && (
                      <span className="issue-code-warning" data-critical={warning.conflict} role="status">
                        <AlertTriangle size={12} aria-hidden />
                        {warning.label}
                      </span>
                    )}

                    {showClosing && (
                      <span className="issue-code-closing">合并自动关闭</span>
                    )}
                    {link.branchName && (
                      <span className="issue-code-branch" title={link.targetBranch ? `${link.branchName} → ${link.targetBranch}` : link.branchName}>
                        <GitBranch size={12} aria-hidden />
                        <code>
                          {link.branchName}
                          {link.targetBranch ? ` → ${link.targetBranch}` : ""}
                        </code>
                        <button
                          type="button"
                          className="issue-code-copy-btn"
                          aria-label="复制分支名"
                          title="复制分支名"
                          onClick={() => void handleCopyBranch(link)}
                        >
                          {copiedId === link.id ? <Check size={14} aria-hidden /> : <Copy size={14} aria-hidden />}
                        </button>
                      </span>
                    )}
                  </div>
                )}

                {footerMeta && <small>{footerMeta}</small>}
              </li>
            );
          })}
        </ul>
      )}

      {visibleCommits.length > 0 && (
        <ul className="issue-code-commit-list">
          {visibleCommits.map((link) => {
            const details = [link.repoPath, link.branchName, link.authorName].filter(Boolean).join(" · ");
            const label = link.title || link.repoPath || link.displayRef;
            return (
              <li key={link.id} className="issue-code-commit-row">
                <CodeBadge link={link} />
                <div className="issue-code-commit-main">
                  {/^https?:\/\//i.test(link.url) ? (
                    <a href={link.url} target="_blank" rel="noreferrer">
                      {label} <ArrowUpRight size={13} aria-hidden />
                    </a>
                  ) : (
                    <span>{label}</span>
                  )}
                  {details && <small>{details}</small>}
                </div>
                {unlinkButton(link)}
              </li>
            );
          })}
        </ul>
      )}
      {remaining > 0 && (
        <button type="button" className="issue-control issue-code-toggle" aria-expanded={expanded}
          onClick={() => setExpanded(value => !value)}>
          {expanded ? <ChevronUp size={14} aria-hidden /> : <ChevronDown size={14} aria-hidden />}
          {expanded ? "收起关联" : `展开其余 ${remaining} 条关联`}
        </button>
      )}
    </section>
  );
}
