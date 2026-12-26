import { ArrowUpRight, GitCommitHorizontal, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "lucide-react";
import type { FeedbackExternalLink } from "../contracts";

type Props = { links?: readonly FeedbackExternalLink[] };
const states = {
  committed: { label: "已提交", Icon: GitCommitHorizontal },
  opened: { label: "待合并", Icon: GitPullRequest },
  draft: { label: "草稿", Icon: GitPullRequestDraft },
  closed: { label: "已关闭", Icon: GitPullRequestClosed },
  merged: { label: "已合并", Icon: GitMerge },
};

function CodeBadge({ link, extra = 0 }: { link: FeedbackExternalLink; extra?: number }) {
  const status = link.state === "opened" && link.isDraft ? "draft" : link.state;
  const { Icon, label } = states[status];
  return <span className="issue-code-badge" data-state={status}
    title={["GitLab", !link.redacted && link.repoPath, link.displayRef, label, !link.redacted && link.title].filter(Boolean).join(" · ")}>
    <Icon size={14} aria-hidden />
    <span>{link.displayRef}</span>
    <span className="issue-code-label">{label}</span>
    {extra > 0 && <span>+{extra}</span>}
  </span>;
}

export function IssueMergeRequestBadge({ links }: Props) {
  const requests = links?.filter(link => link.linkKind === "merge_request");
  return requests?.length ? <CodeBadge link={requests[0]} extra={requests.length - 1} /> : null;
}

export function IssueExternalLinks({ links }: Props) {
  if (!links?.length) return null;
  return <section className="issue-code" aria-label="GitLab 代码关联">
    <h3>代码关联 <small>GitLab · {links.length}</small></h3>
    <ul>{links.map(link => {
      const details = !link.redacted && [link.repoPath, link.branchName, link.authorName].filter(Boolean).join(" · ");
      const label = link.title || link.repoPath || link.displayRef;
      return <li key={link.id}>
        <CodeBadge link={link} />
        <div>
          {link.redacted ? <small>仅显示编号和状态</small> : <>
            {/^https?:\/\//i.test(link.url) ? <a href={link.url} target="_blank" rel="noreferrer">{label} <ArrowUpRight size={14} aria-hidden /></a> : label}
            {details && <small>{details}</small>}
          </>}
        </div>
      </li>;
    })}</ul>
  </section>;
}
