import {
  formatGitPushChatMessage,
  newestFirstPushCommits,
  type GitPushAction,
  type GitPushCommit,
} from "../git-push-chat-message";
import type {
  GitHubApiCommit,
  GitHubDeliveryContext,
  GitHubDeliverySource,
  GitHubIssue,
  GitHubIssuesWebhookPayload,
  GitHubPushPayload,
} from "./config";

export function shortSha(sha: string | undefined) {
  return sha ? sha.slice(0, 7) : "unknown";
}

export function refName(ref: string) {
  if (ref.startsWith("refs/heads/")) {
    return ref.slice("refs/heads/".length);
  }

  if (ref.startsWith("refs/tags/")) {
    return ref.slice("refs/tags/".length);
  }

  return ref;
}

export function stablePushSha(sha: string | undefined) {
  if (!sha || /^0+$/.test(sha)) {
    return "deleted";
  }

  return sha;
}

export function gitHubPushDeliveryKey(input: { repository: string; ref: string; afterSha: string | undefined }) {
  return `github-push:${input.repository}:${input.ref}:${stablePushSha(input.afterSha)}`;
}

export function gitHubIssueDeliveryKey(input: {
  action: string;
  issueNumber: number;
  occurrence: string | undefined;
  repository: string;
}) {
  return `github-issue:${input.repository}:${input.issueNumber}:${input.action}:${input.occurrence ?? "unknown"}`;
}

function issueOccurrence(issue: GitHubIssue) {
  return issue.updated_at || issue.created_at || issue.state || "unknown";
}

export function issueNumbers(issues: GitHubIssue[]) {
  return issues.map((issue) => issue.number).sort((left, right) => left - right);
}

export function sameIssueNumbers(left: number[] | undefined, right: number[]) {
  if (!left || left.length !== right.length) {
    return false;
  }

  return left.every((value, index) => value === right[index]);
}

export function gitHubPushPayloadDeliveryContext(payload: GitHubPushPayload): GitHubDeliveryContext {
  const ref = refName(payload.ref);
  const afterSha = stablePushSha(payload.after);

  return {
    deliveryKey: gitHubPushDeliveryKey({
      repository: payload.repository.full_name,
      ref,
      afterSha,
    }),
    eventType: "push",
    externalId: afterSha,
    repository: payload.repository.full_name,
    source: "webhook",
    subject: ref,
  };
}

export function gitHubPolledPushDeliveryContext(input: {
  repository: string;
  branch: string;
  afterSha: string;
  source: Exclude<GitHubDeliverySource, "webhook">;
}): GitHubDeliveryContext {
  const afterSha = stablePushSha(input.afterSha);
  return {
    deliveryKey: gitHubPushDeliveryKey({
      repository: input.repository,
      ref: input.branch,
      afterSha: input.afterSha,
    }),
    eventType: "push",
    externalId: afterSha,
    repository: input.repository,
    source: input.source,
    subject: input.branch,
  };
}

export function gitHubIssueWebhookDeliveryContext(payload: GitHubIssuesWebhookPayload): GitHubDeliveryContext {
  const occurrence = issueOccurrence(payload.issue);
  return {
    deliveryKey: gitHubIssueDeliveryKey({
      action: payload.action,
      issueNumber: payload.issue.number,
      occurrence,
      repository: payload.repository.full_name,
    }),
    eventType: "issue",
    externalId: occurrence,
    repository: payload.repository.full_name,
    source: "webhook",
    subject: `#${payload.issue.number}:${payload.action}`,
  };
}

export function gitHubIssuesSnapshotDeliveryContext(input: {
  issues: GitHubIssue[];
  mode: "current" | "new";
  repository: string;
}): GitHubDeliveryContext {
  const snapshotIssueNumbers = issueNumbers(input.issues).join(",");
  const latestOccurrence = input.issues
    .map(issueOccurrence)
    .sort()
    .at(-1) ?? "empty";

  return {
    deliveryKey: `github-issues:${input.repository}:${input.mode}:${snapshotIssueNumbers}:${latestOccurrence}`,
    eventType: "issues-snapshot",
    externalId: latestOccurrence,
    repository: input.repository,
    source: "api-poll",
    subject: `${input.mode}:${snapshotIssueNumbers || "empty"}`,
  };
}

function commitAuthor(commit: GitHubPushPayload["commits"][number]) {
  return commit.author?.username || commit.author?.name || commit.author?.email || "unknown";
}

function githubPushAction(payload: GitHubPushPayload): GitPushAction {
  if (payload.after && /^0+$/.test(payload.after)) return "deleted";
  if (payload.before && /^0+$/.test(payload.before)) return "created";
  return "pushed";
}

function githubPushCommit(commit: GitHubPushPayload["commits"][number]): GitPushCommit {
  const username = commit.author?.username;
  return {
    authorName: commitAuthor(commit),
    authorUrl: username ? `https://github.com/${encodeURIComponent(username)}` : undefined,
    message: commit.message,
    sha: commit.id,
    timestamp: commit.timestamp,
    url: commit.url,
  };
}

function githubApiPushCommit(commit: GitHubApiCommit): GitPushCommit {
  return {
    authorName: commit.author?.login || commit.commit.author?.name || "unknown",
    authorUrl: commit.author?.html_url,
    message: commit.commit.message,
    sha: commit.sha,
    url: commit.html_url,
  };
}

function issueAuthor(issue: GitHubIssue) {
  return issue.user?.login || "unknown";
}

function issueOpenedDate(issue: GitHubIssue) {
  if (!issue.created_at) {
    return "unknown date";
  }

  const openedAt = new Date(issue.created_at);
  if (Number.isNaN(openedAt.getTime())) {
    return "unknown date";
  }

  return openedAt.toISOString().slice(0, 10);
}

function issueLine(issue: GitHubIssue) {
  return `- [#${issue.number}](${issue.html_url}) ${issue.title} - ${issueAuthor(issue)}, opened ${issueOpenedDate(issue)}`;
}

export function formatGitHubPushMessage(payload: GitHubPushPayload) {
  const payloadCommits = [...payload.commits];
  if (payload.head_commit && !payloadCommits.some((commit) => commit.id === payload.head_commit?.id)) {
    payloadCommits.push(payload.head_commit);
  }
  const commits = newestFirstPushCommits(payloadCommits.map(githubPushCommit), payload.after);
  return formatGitPushChatMessage({
    action: githubPushAction(payload),
    actorName: payload.sender?.login || payload.pusher?.name,
    actorUrl: payload.sender?.html_url,
    commits,
    detailsUrl: payload.compare,
    projectName: payload.repository.full_name,
    projectUrl: payload.repository.html_url,
    refKind: payload.ref.startsWith("refs/tags/") ? "tag" : "branch",
    refName: refName(payload.ref),
    totalCommitCount: payload.size ?? commits.length,
  });
}

export function formatGitHubCommitSyncMessage(input: { repository: string; branch: string; commits: GitHubApiCommit[] }) {
  const repoUrl = `https://github.com/${input.repository}`;
  return formatGitPushChatMessage({
    commits: input.commits.map(githubApiPushCommit),
    detailsUrl: `${repoUrl}/commits/${encodeURIComponent(input.branch)}`,
    projectName: input.repository,
    projectUrl: repoUrl,
    refName: input.branch,
  });
}

export function formatGitHubIssuesMessage(input: { repository: string; issues: GitHubIssue[]; mode: "current" | "new" }) {
  const repoUrl = `https://github.com/${input.repository}`;
  const issueWord = input.issues.length === 1 ? "issue" : "issues";
  const summary =
    input.mode === "current"
      ? `Found ${input.issues.length} currently open ${issueWord}.`
      : `Detected ${input.issues.length} newly open or reopened ${issueWord}.`;
  const visibleIssues = input.issues.slice(0, 10);
  const hiddenIssueCount = Math.max(0, input.issues.length - visibleIssues.length);
  const issueLines = visibleIssues.map(issueLine);

  if (hiddenIssueCount > 0) {
    issueLines.push(`- ... ${hiddenIssueCount} more open ${issueWord}`);
  }

  return [`#### GitHub issues: [${input.repository}](${repoUrl})`, summary, issueLines.join("\n")].join("\n\n");
}

export function selectNewGitHubApiCommits(
  latestFirstCommits: readonly GitHubApiCommit[],
  lastSeenSha: string,
) {
  const lastSeenIndex = latestFirstCommits.findIndex((commit) => commit.sha === lastSeenSha);
  return lastSeenIndex >= 0
    ? latestFirstCommits.slice(0, lastSeenIndex)
    : latestFirstCommits.slice(0, 1);
}
