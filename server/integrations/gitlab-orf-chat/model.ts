import type { FeedbackExternalLinkCommands } from "../../feedback/feedbackHostPorts";
import { gitLabWebhookHeader, isPrivateGitLabWebhook } from "../gitlab/webhookEvents";
import { createHash } from "node:crypto";
import {
  closingFeedbackIssueIdsFromText,
  closingGitLabNativeIidsFromText,
  feedbackIssueIdsFromBranch,
  feedbackIssueIdsFromText,
  gitLabNativeIidFromBranch,
  gitLabNativeIidsFromText,
  type FeedbackExternalPipelineStatus,
} from "@orf/feedback-module/contracts";
import {
  formatGitPushChatMessage,
  newestFirstPushCommits,
  type GitPushCommit,
} from "../git-push-chat-message";

type HeaderValue = string | string[] | number | undefined;
type HeaderMap = Record<string, HeaderValue>;
type JsonRecord = Record<string, unknown>;

export type GitLabOrfChatProject = {
  id: string;
  path: string;
  url: string;
};

export const gitLabOrfChatEventTypes = ["push", "tag_push", "merge_request", "issue", "pipeline"] as const;
export type GitLabOrfChatEventType = typeof gitLabOrfChatEventTypes[number];
type GitLabWebhookEventType = GitLabOrfChatEventType | "generic";

export type GitLabWebhookEvent = {
  actorName: string;
  actorUrl?: string;
  eventKey: string;
  eventType: GitLabWebhookEventType;
  objectKind: string;
  payload: JsonRecord;
  project: GitLabOrfChatProject;
};

const zeroShaPattern = /^0+$/;
const gitLabOrfChatEventTypeSet = new Set<string>(gitLabOrfChatEventTypes);

export function parseGitLabWebhookEvent(input: { headers?: HeaderMap; payload: unknown }): GitLabWebhookEvent | null {
  const payload = record(input.payload);
  if (!payload || isPrivateGitLabWebhook(input)) return null;
  const project = gitLabProject(payload);
  if (!project) return null;

  const headerEvent = gitLabWebhookHeader(input.headers, "x-gitlab-event") || undefined;
  const objectKind = text(payload.object_kind) ?? headerEvent ?? "GitLab Hook";
  const eventType = gitLabWebhookEventType(objectKind, headerEvent);
  const eventKey = gitLabWebhookEventKey({
    eventType,
    eventUuid: gitLabWebhookHeader(input.headers, "x-gitlab-event-uuid"),
    objectKind,
    payload,
    projectId: project.id,
  });

  return {
    actorName: gitLabActorName(payload),
    actorUrl: gitLabActorUrl(payload, project),
    eventKey,
    eventType,
    objectKind,
    payload,
    project,
  };
}

export function normalizeGitLabOrfChatEventTypes(values: readonly string[] | null | undefined): GitLabOrfChatEventType[] {
  const normalized: GitLabOrfChatEventType[] = [];
  for (const value of values ?? gitLabOrfChatEventTypes) {
    if (gitLabOrfChatEventTypeSet.has(value) && !normalized.includes(value as GitLabOrfChatEventType)) {
      normalized.push(value as GitLabOrfChatEventType);
    }
  }
  return normalized.length > 0 ? normalized : [...gitLabOrfChatEventTypes];
}

export function gitLabProjectPathMatchesGroup(projectPath: string, groupPath: string) {
  const project = normalizeGitLabPath(projectPath);
  const group = normalizeGitLabPath(groupPath);
  return Boolean(group && (project === group || project.startsWith(`${group}/`)));
}

export function normalizeGitLabPath(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/+/g, "/");
}

export function formatGitLabWebhookChatMessage(event: GitLabWebhookEvent) {
  switch (event.eventType) {
    case "push":
      return formatPushEvent(event);
    case "tag_push":
      return formatPushEvent(event);
    case "merge_request":
      return formatMergeRequestEvent(event);
    case "issue":
      return formatIssueEvent(event);
    case "pipeline":
      return formatPipelineEvent(event);
    case "generic":
      return formatGenericEvent(event);
  }
}

function formatPushEvent(event: GitLabWebhookEvent) {
  const payload = event.payload;
  const ref = refName(text(payload.ref) ?? "");
  const before = text(payload.before);
  const after = text(payload.after);
  const commits = records(payload.commits);
  const totalCommits = numberValue(payload.total_commits_count) ?? commits.length;
  const compare = text(payload.compare);
  const isTag = event.eventType === "tag_push";
  const action = after && zeroShaPattern.test(after)
    ? "deleted"
    : before && zeroShaPattern.test(before)
      ? "created"
      : "pushed";
  const normalizedCommits = newestFirstPushCommits(commits.map((commit): GitPushCommit => {
    const author = record(commit.author);
    const authorUsername = text(author?.username);
    return {
      authorName: text(author?.name) ?? authorUsername,
      authorUrl: gitLabProfileUrl(event.project, authorUsername),
      message: text(commit.message) ?? "",
      sha: text(commit.id) ?? text(commit.sha) ?? "",
      timestamp: text(commit.timestamp),
      url: text(commit.url),
    };
  }), after);

  return formatGitPushChatMessage({
    action,
    actorName: event.actorName,
    actorUrl: event.actorUrl,
    commits: normalizedCommits,
    detailsUrl: compare,
    projectName: event.project.path,
    projectUrl: event.project.url,
    refKind: isTag ? "tag" : "branch",
    refName: ref || "unknown",
    totalCommitCount: totalCommits,
  });
}

function formatMergeRequestEvent(event: GitLabWebhookEvent) {
  const attributes = record(event.payload.object_attributes) ?? {};
  const iid = text(attributes.iid) ?? text(attributes.id) ?? "";
  const title = text(attributes.title) ?? "Untitled merge request";
  const url = text(attributes.url);
  const action = text(attributes.action) ?? text(attributes.state) ?? "updated";
  const state = text(attributes.state);
  const sourceBranch = text(attributes.source_branch);
  const targetBranch = text(attributes.target_branch);
  return [
    `**GitLab merge request** - ${projectLink(event.project)}`,
    `${plain(event.actorName)} ${plain(action)} ${url ? `[!${plain(iid)} ${plain(title)}](${url})` : `!${plain(iid)} ${plain(title)}`}.`,
    [sourceBranch ? code(sourceBranch) : "", targetBranch ? code(targetBranch) : ""].filter(Boolean).join(" -> ") +
      (state ? ` - ${plain(state)}` : ""),
  ].filter(Boolean).join("\n");
}

function formatIssueEvent(event: GitLabWebhookEvent) {
  const attributes = record(event.payload.object_attributes) ?? {};
  const iid = text(attributes.iid) ?? text(attributes.id) ?? "";
  const title = text(attributes.title) ?? "Untitled issue";
  const url = text(attributes.url);
  const action = text(attributes.action) ?? text(attributes.state) ?? "updated";
  return [
    `**GitLab issue** - ${projectLink(event.project)}`,
    `${plain(event.actorName)} ${plain(action)} ${url ? `[#${plain(iid)} ${plain(title)}](${url})` : `#${plain(iid)} ${plain(title)}`}.`,
  ].join("\n");
}

function formatPipelineEvent(event: GitLabWebhookEvent) {
  const attributes = record(event.payload.object_attributes) ?? {};
  const pipelineId = text(attributes.id) ?? "";
  const status = text(attributes.status) ?? "updated";
  const ref = text(attributes.ref) ?? refName(text(event.payload.ref) ?? "");
  const sha = shortSha(text(attributes.sha) ?? "");
  const url = text(attributes.url);
  return [
    `**GitLab pipeline** - ${projectLink(event.project)}`,
    `${plain(event.actorName)} pipeline ${url ? `[${plain(pipelineId || status)}](${url})` : plain(pipelineId || status)} is ${plain(status)}${ref ? ` on ${code(ref)}` : ""}${sha ? ` at ${code(sha)}` : ""}.`,
  ].join("\n");
}

function formatGenericEvent(event: GitLabWebhookEvent) {
  return [
    `**GitLab event** - ${projectLink(event.project)}`,
    `${plain(event.actorName)} triggered ${plain(event.objectKind)}.`,
  ].join("\n");
}

function gitLabProject(payload: JsonRecord): GitLabOrfChatProject | null {
  const project = record(payload.project) ?? record(payload.repository);
  const projectId = text(project?.id) ?? text(payload.project_id);
  const path = text(project?.path_with_namespace) ?? text(project?.full_path) ?? text(payload.project_path) ?? text(project?.path) ?? text(project?.name);
  if (!projectId || !path) return null;
  return {
    id: projectId,
    path,
    url: text(project?.web_url) ?? text(project?.homepage) ?? text(project?.url) ?? "",
  };
}

function gitLabActorName(payload: JsonRecord) {
  const user = record(payload.user);
  return text(payload.user_username) ?? text(payload.user_name) ?? text(user?.username) ?? text(user?.name) ?? "GitLab";
}

function gitLabActorUrl(payload: JsonRecord, project: GitLabOrfChatProject) {
  const user = record(payload.user);
  const explicitUrl = text(payload.user_url) ?? text(user?.web_url) ?? text(user?.url);
  if (explicitUrl) return explicitUrl;

  const username = text(payload.user_username) ?? text(user?.username);
  return gitLabProfileUrl(project, username);
}

function gitLabProfileUrl(project: GitLabOrfChatProject, username: string | undefined) {
  if (!username || !project.url) return undefined;
  try {
    return new URL(`/${encodeURIComponent(username)}`, project.url).toString();
  } catch {
    return undefined;
  }
}

function gitLabWebhookEventType(objectKind: string, headerEvent: string | undefined): GitLabWebhookEventType {
  const key = `${objectKind} ${headerEvent ?? ""}`.toLowerCase();
  if (key.includes("tag_push") || key.includes("tag push")) return "tag_push";
  if (key.includes("merge_request") || key.includes("merge request")) return "merge_request";
  if (key.includes("issue")) return "issue";
  if (key.includes("pipeline")) return "pipeline";
  if (key.includes("push")) return "push";
  return "generic";
}

function gitLabWebhookEventKey(input: {
  eventType: GitLabWebhookEventType;
  eventUuid?: string;
  objectKind: string;
  payload: JsonRecord;
  projectId: string;
}) {
  if (input.eventUuid) {
    return `gitlab:${input.projectId}:uuid:${input.eventUuid}`;
  }

  const attributes = record(input.payload.object_attributes) ?? {};
  const lastCommit = record(attributes.last_commit);
  const stableParts = [
    input.projectId,
    input.eventType,
    input.objectKind,
    text(input.payload.ref),
    text(input.payload.before),
    text(input.payload.after),
    text(input.payload.checkout_sha),
    text(attributes.id),
    text(attributes.iid),
    text(attributes.action),
    text(attributes.state),
    text(attributes.status),
    text(attributes.updated_at),
    text(lastCommit?.id),
  ].filter(Boolean);
  return `gitlab:${input.projectId}:${input.eventType}:${digest(stableParts.join("|") || JSON.stringify(input.payload)).slice(0, 32)}`;
}

function record(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function records(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return [];
  const result: JsonRecord[] = [];
  for (const item of value) {
    const itemRecord = record(item);
    if (itemRecord) {
      result.push(itemRecord);
    }
  }
  return result;
}

function text(value: unknown): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function numberValue(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function digest(value: string) {
  return createHash("sha1").update(value).digest("hex");
}

function refName(ref: string) {
  return ref.replace(/^refs\/heads\//, "").replace(/^refs\/tags\//, "");
}

function shortSha(sha: string) {
  return sha ? sha.slice(0, 8) : "";
}

function projectLink(project: GitLabOrfChatProject) {
  return project.url ? `[${plain(project.path)}](${project.url})` : plain(project.path);
}

function code(value: string) {
  return `\`${value.replace(/`/g, "")}\``;
}

function plain(value: string) {
  return value.replace(/\\/g, "\\\\").replace(/([\[\]])/g, "\\$1");
}

function issueKeys(branch: string, ...fields: string[]) {
  return [...new Set([...fields.flatMap(feedbackIssueIdsFromText), ...feedbackIssueIdsFromBranch(branch)])];
}

function eventTime(value: unknown) {
  const time = text(value);
  return time && Number.isFinite(Date.parse(time)) ? time : null;
}

function nonNegativeInt(value: unknown): number | null {
  const num = numberValue(value);
  return num !== undefined && Number.isInteger(num) && num >= 0 ? num : null;
}

function normalizeGitLabPipelineStatus(value: unknown): FeedbackExternalPipelineStatus | null {
  const status = text(value)?.toLowerCase();
  if (!status) return null;
  if (status === "created" || status === "waiting_for_resource" || status === "preparing" || status === "pending") {
    return "pending";
  }
  if (status === "running") return "running";
  if (status === "success") return "success";
  if (status === "failed") return "failed";
  if (status === "canceled" || status === "cancelled" || status === "skipped") return "canceled";
  return null;
}

function pipelineTime(pipeline: JsonRecord) {
  return eventTime(pipeline.finished_at) ?? eventTime(pipeline.updated_at) ?? eventTime(pipeline.created_at);
}

type GitLabPipelineIssueEvent = {
  readonly instanceKey: string;
  readonly repoExternalId: string;
  readonly branchName: string;
  readonly pipelineStatus: FeedbackExternalPipelineStatus;
  readonly updatedAt: string;
};

export function gitLabPipelineIssueEvent(
  eventName: string,
  payload: unknown,
  instanceKey: string,
): GitLabPipelineIssueEvent | null {
  const normalizedInstanceKey = instanceKey.trim().replace(/\/+$/, "");
  if (!normalizedInstanceKey) return null;
  const body = record(payload);
  if (!body) return null;

  const objectKind = text(body.object_kind)?.toLowerCase() ?? "";
  const normalizedEventName = eventName.trim().toLowerCase();
  if (objectKind) {
    if (objectKind !== "pipeline") return null;
  } else if (!normalizedEventName.includes("pipeline")) {
    return null;
  }

  const attrs = record(body.object_attributes);
  if (!attrs || attrs.tag === true) return null;

  const pipelineStatus = normalizeGitLabPipelineStatus(attrs.status);
  if (!pipelineStatus) return null;

  const projectRecord = record(body.project) ?? record(body.repository);
  const repoExternalId = text(projectRecord?.id) ?? text(body.project_id);
  if (!repoExternalId) return null;

  const mrRecord = record(body.merge_request);
  const branchName =
    text(mrRecord?.source_branch) ??
    refName(text(attrs.ref) ?? text(body.ref) ?? "");
  if (!branchName) return null;

  const updatedAt = pipelineTime(attrs);
  if (!updatedAt) return null;

  return {
    instanceKey: normalizedInstanceKey,
    repoExternalId,
    branchName,
    pipelineStatus,
    updatedAt,
  };
}

type FeedbackExternalEvent = Parameters<FeedbackExternalLinkCommands["syncExternalLinks"]>[1]["events"][number];

export function gitLabIssueEvents(event: GitLabWebhookEvent, instanceKey: string): FeedbackExternalEvent[] {
  const { project, payload, eventType } = event;
  const normalizedInstanceKey = instanceKey.trim().replace(/\/+$/, "");
  const path = project.path.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  function link(value: unknown, suffix: string) {
    const candidate = text(value);
    if (candidate && URL.canParse(candidate) && URL.canParse(normalizedInstanceKey)) {
      const url = new URL(candidate);
      const instanceUrl = new URL(normalizedInstanceKey);
      const basePath = instanceUrl.pathname.replace(/\/+$/, "");
      const pathAllowed = !basePath || url.pathname === basePath || url.pathname.startsWith(`${basePath}/`);
      if (/^https?:$/.test(url.protocol) && url.origin === instanceUrl.origin && pathAllowed && !url.username && !url.password) {
        return url.href;
      }
    }
    return `${normalizedInstanceKey}/${path}/-/${suffix}`;
  }
  if (eventType === "merge_request") {
    const mr = record(payload.object_attributes);
    const iid = text(mr?.iid);
    if (!mr || !iid || !/^[1-9]\d*$/.test(iid)) return [];
    const action = text(mr.action);
    const state = text(mr.state) ?? (action === "merge" ? "merged" : action === "close" ? "closed"
      : action === "open" || action === "reopen" || action === "approved" || action === "unapproved" ? "opened" : undefined);
    if (state !== "opened" && state !== "closed" && state !== "merged") return [];
    const title = text(mr.title) ?? "";
    const description = text(mr.description) ?? "";
    const branchName = text(mr.source_branch) ?? "";
    const targetBranch = text(mr.target_branch) ?? "";
    const projectRecord = record(payload.project);
    const defaultBranch = text(projectRecord?.default_branch) ?? "";
    const targetsDefaultBranch = Boolean(targetBranch && defaultBranch && targetBranch === defaultBranch);
    const mergeStatus = text(mr.detailed_merge_status) ?? text(mr.merge_status) ?? null;
    const head = record(mr.head_pipeline);
    const pipelineStatus = normalizeGitLabPipelineStatus(head?.status ?? record(mr.last_commit)?.status ?? mr.pipeline_status);
    const headUpdatedAt = head?.status != null ? pipelineTime(head) : null;
    const externalUpdatedAt = eventTime(mr.updated_at);
    const approvalsRequired =
      nonNegativeInt(mr.approvals_before_merge) ?? nonNegativeInt(mr.approvals_required);
    const explicitApprovalCount =
      nonNegativeInt(mr.approval_count) ??
      nonNegativeInt(mr.approvals_count) ??
      (Array.isArray(mr.approved_by)
        ? mr.approved_by.length
        : Array.isArray(payload.approved_by)
          ? payload.approved_by.length
          : null);
    const approvalCount =
      explicitApprovalCount ??
      (action === "approved" ? 1 : action === "unapproved" ? 0 : null);

    const combinedText = `${title}\n${description}`;
    const keys = issueKeys(branchName, title, description);
    const closingIssueKeys = closingFeedbackIssueIdsFromText(combinedText);
    const branchNativeIid = gitLabNativeIidFromBranch(branchName);
    const gitlabIssueIids = [
      ...new Set([
        ...gitLabNativeIidsFromText(combinedText),
        ...(branchNativeIid ? [branchNativeIid] : []),
      ]),
    ];
    const closingGitlabIssueIids = closingGitLabNativeIidsFromText(combinedText);
    const hasClosingKeyword = closingIssueKeys.length > 0 || closingGitlabIssueIids.length > 0;

    const author = record(mr.author) ?? record(payload.author);
    const actor = record(payload.user);
    const authorName = text(author?.name) ?? text(author?.username) ??
      (text(mr.author_id) && text(mr.author_id) !== text(actor?.id) ? "" : text(actor?.name) ?? event.actorName);
    return [{
      linkKind: "merge_request",
      externalKey: iid,
      displayRef: "!" + iid,
      state,
      isDraft: mr.draft === true || mr.work_in_progress === true ||
        (mr.draft == null && mr.work_in_progress == null && /^(?:draft:|wip:|\[draft\])/i.test(title)),
      title,
      branchName,
      targetBranch,
      targetsDefaultBranch,
      pipelineStatus,
      pipelineUpdatedAt: pipelineStatus ? headUpdatedAt ?? externalUpdatedAt : null,
      approvalCount,
      approvalsRequired,
      mergeStatus,
      hasClosingKeyword,
      authorName,
      url: link(mr.url, "merge_requests/" + iid),
      externalUpdatedAt,
      issueKeys: keys,
      closingIssueKeys,
      gitlabIssueIids,
      closingGitlabIssueIids,
    }];
  }
  if (eventType !== "push" && eventType !== "tag_push") return [];
  const rawRef = text(payload.ref) ?? "";
  const branchName = eventType === "push" ? refName(rawRef) : "";
  const branchNativeIid = eventType === "push" ? gitLabNativeIidFromBranch(branchName) : null;
  const commitRecords = records(payload.commits);

  if (eventType === "push" && commitRecords.length === 0 && rawRef.startsWith("refs/heads/")) {
    const afterSha = text(payload.after)?.toLowerCase();
    if (!afterSha || !/^[0-9a-f]{7,64}$/.test(afterSha) || zeroShaPattern.test(afterSha)) return [];
    const branchKeys = feedbackIssueIdsFromBranch(branchName);
    if (!branchKeys.length && branchNativeIid === null) return [];
    return [{
      linkKind: "commit",
      externalKey: afterSha,
      displayRef: shortSha(afterSha),
      state: "committed",
      isDraft: false,
      title: `推送分支 ${branchName}`,
      branchName,
      authorName: event.actorName,
      url: link(undefined, "commit/" + afterSha),
      externalUpdatedAt: null,
      issueKeys: branchKeys,
      gitlabIssueIids: branchNativeIid ? [branchNativeIid] : [],
    }];
  }

  return commitRecords.flatMap((commit): FeedbackExternalEvent[] => {
    const sha = text(commit.id)?.toLowerCase();
    if (!sha || !/^[0-9a-f]{7,64}$/.test(sha) || zeroShaPattern.test(sha)) return [];
    const message = text(commit.message) ?? "";
    const title = text(commit.title) ?? message.split(/\r?\n/)[0];
    const keys = issueKeys(branchName, title, message);
    const nativeIids = [
      ...new Set([
        ...gitLabNativeIidsFromText(`${title}\n${message}`),
        ...(branchNativeIid ? [branchNativeIid] : []),
      ]),
    ];
    if (!keys.length && !nativeIids.length) return [];
    return [{
      linkKind: "commit",
      externalKey: sha,
      displayRef: shortSha(sha),
      state: "committed",
      isDraft: false,
      title,
      branchName,
      authorName: text(record(commit.author)?.name) ?? "",
      url: link(commit.url, "commit/" + sha),
      externalUpdatedAt: eventTime(commit.timestamp),
      issueKeys: keys,
      gitlabIssueIids: nativeIids,
    }];
  });
}
