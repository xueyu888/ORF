import type { GitLabApiUser } from "./api";

type ParsedGitLabIssueWebhook = {
  instanceKey: string;
  projectId: string;
  projectPath: string;
  projectUrl: string;
  gitlabIssueId: number;
  issueIid: number;
  title: string;
  /** False when webhook title is missing or blank whitespace (R23-P2-05). */
  titleProvided: boolean;
  description: string;
  /** False when webhook omitted `description` (distinct from explicit `""` or `null`, R23-P1-04). */
  descriptionProvided: boolean;
  state: "opened" | "closed";
  action: string;
  webUrl: string;
  labels: string[];
  updatedAt: string | null;
  closedAt: string | null;
  author: GitLabApiUser | null;
  authorKnown: boolean;
  actor: GitLabApiUser | null;
  assignees: GitLabApiUser[];
  /** False when webhook omitted assignee objects, had invalid entries, or contradicted `object_attributes.assignee_ids` (R23-P1-04). */
  assigneesProvided: boolean;
};

type ParsedGitLabNoteWebhook = {
  instanceKey: string;
  projectId: string;
  projectPath: string;
  projectUrl: string;
  issueIid: number;
  gitlabIssueId: number | null;
  noteId: number;
  body: string;
  author: GitLabApiUser | null;
  createdAt: string | null;
  updatedAt: string | null;
  action: string;
};

// R3-P1-05: anchor marker strictly to trailing end of note body so quoted/copied historical Markdown never hijacks a new note.
const ORF_NOTE_MARKER_PATTERN = /(?:^|\r?\n)<!--\s*orf-note:([A-Za-z0-9_-]{8,128})\s*-->[ \t\r\n]*$/i;
const ORF_NOTE_HEADER_PATTERN = /^\*\*[^*\n]+ · ORF\*\*\r?\n\r?\n/;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record).filter((item): item is Record<string, unknown> => Boolean(item)) : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

function rawString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function positiveInt(value: unknown): number | null {
  const num = typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : NaN;
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function normalizeEmail(value: unknown) {
  const email = text(value).toLowerCase();
  if (!email || email === "[redacted]" || !email.includes("@")) return "";
  return email;
}

function parseUser(value: unknown): GitLabApiUser | null {
  const item = record(value);
  if (!item) return null;
  const id = positiveInt(item.id);
  if (!id) return null;
  const username = text(item.username);
  const name = text(item.name) || username;
  return {
    id,
    username,
    name,
    email: normalizeEmail(item.email),
  };
}

export function gitLabWebhookHeader(headers: Record<string, string | string[] | number | undefined> | undefined, name: string) {
  if (!headers) return "";
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== lower) continue;
    if (Array.isArray(value)) return value[0]?.trim() ?? "";
    return text(value);
  }
  return "";
}

function safeDecodePath(pathname: string) {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

// R4-P0-01: NEVER fall back to ambiguous prefix matching when projectPath is missing!
// Require EITHER exact (projectUrl - projectPath === instanceKey) OR explicit matching full path on x-gitlab-instance.
export function verifyGitLabInstanceOrigin(
  headers: Record<string, string | string[] | number | undefined> | undefined,
  projectUrl: string,
  instanceKey: string,
  projectPath: string,
) {
  if (!instanceKey || !URL.canParse(instanceKey)) return false;
  const instanceUrl = new URL(instanceKey);
  const basePath = safeDecodePath(instanceUrl.pathname).replace(/\/+$/, "");

  const instanceHeader = gitLabWebhookHeader(headers, "x-gitlab-instance");
  if (instanceHeader) {
    if (!URL.canParse(instanceHeader)) return false;
    const headerUrl = new URL(instanceHeader);
    if (headerUrl.origin !== instanceUrl.origin) return false;
    const headerPath = safeDecodePath(headerUrl.pathname).replace(/\/+$/, "");
    if (headerPath && headerPath !== basePath) return false;
  }

  const cleanProjectPath = projectPath.trim().replace(/^\/+|\/+$/g, "");
  if (!cleanProjectPath || !projectUrl) {
    // Without both `path_with_namespace` and `project.web_url`, root (`https://host`) vs sub-path (`https://host/a`) cannot be distinguished unambiguously.
    return false;
  }

  if (!URL.canParse(projectUrl)) return false;
  const proj = new URL(projectUrl);
  if (proj.origin !== instanceUrl.origin) return false;
  const projPathname = safeDecodePath(proj.pathname).replace(/\/+$/, "");
  const suffix = `/${cleanProjectPath}`;
  if (!projPathname.toLowerCase().endsWith(suffix.toLowerCase())) {
    return false;
  }
  const derivedBasePath = projPathname.slice(0, projPathname.length - suffix.length).replace(/\/+$/, "");
  return derivedBasePath === basePath;
}

function safeGitLabUrl(candidate: string, instanceKey: string, projectPath: string, suffix: string) {
  if (candidate && URL.canParse(candidate) && URL.canParse(instanceKey)) {
    const parsed = new URL(candidate);
    const instanceUrl = new URL(instanceKey);
    const basePath = instanceUrl.pathname.replace(/\/+$/, "");
    const pathAllowed = !basePath || parsed.pathname === basePath || parsed.pathname.startsWith(`${basePath}/`);
    if (/^https?:$/.test(parsed.protocol) && parsed.origin === instanceUrl.origin && pathAllowed && !parsed.username && !parsed.password) {
      return parsed.href;
    }
  }
  const encodedPath = projectPath.split("/").filter(Boolean).map(encodeURIComponent).join("/");
  return `${instanceKey}/${encodedPath}/-/${suffix}`;
}

function validTimestamp(value: unknown): string | null {
  const str = text(value);
  return str && Number.isFinite(Date.parse(str)) ? str : null;
}

export function isPrivateGitLabWebhook(input: {
  headers?: Record<string, string | string[] | number | undefined>;
  payload: unknown;
}): boolean {
  const body = record(input.payload);
  const attrs = record(body?.object_attributes);
  return gitLabWebhookHeader(input.headers, "x-gitlab-event").toLowerCase().includes("confidential")
    || [body?.object_kind, body?.event_type].some((kind) => kind === "confidential_issue" || kind === "confidential_note")
    || attrs?.confidential === true
    || attrs?.internal === true
    || record(body?.issue)?.confidential === true;
}

export function parseGitLabIssueWebhook(
  input: { headers?: Record<string, string | string[] | number | undefined>; payload: unknown },
  instanceKey: string,
): ParsedGitLabIssueWebhook | null {
  const body = record(input.payload);
  if (!body) return null;
  const objectKind = text(body.object_kind);
  const eventType = text(body.event_type);
  if (isPrivateGitLabWebhook(input)) return null;
  const kind = objectKind || eventType;
  if (kind !== "issue") return null;

  const project = record(body.project);
  const attrs = record(body.object_attributes);
  if (!project || !attrs) return null;

  const projectId = text(project.id);
  const projectPath = text(project.path_with_namespace);
  const projectUrl = text(project.web_url) || text(project.homepage);
  if (!projectId || !verifyGitLabInstanceOrigin(input.headers, projectUrl, instanceKey, projectPath)) return null;

  const gitlabIssueId = positiveInt(attrs.id);
  const issueIid = positiveInt(attrs.iid);
  if (!gitlabIssueId || !issueIid) return null;

  const action = text(attrs.action);
  const rawState = text(attrs.state);
  const state: "opened" | "closed" | null = rawState === "opened" || rawState === "closed"
    ? rawState
    : action === "close" ? "closed"
    : action === "open" || action === "reopen" ? "opened"
    : null;
  if (!state) return null;

  const actor = parseUser(body.user);
  const authorId = positiveInt(attrs.author_id);
  // Only mark authorKnown=true when actor IS the author (never attribute editor's name as author: P2-02).
  const actorIsAuthor = Boolean(actor && (!authorId || actor.id === authorId));
  const author: GitLabApiUser | null = actorIsAuthor
    ? actor
    : authorId
      ? { id: authorId, username: "", name: "", email: "" }
      : null;

  const sameIdSet = (a: readonly number[], b: readonly number[]) => {
    const sa = new Set(a);
    const sb = new Set(b);
    if (sa.size !== sb.size) return false;
    for (const id of sa) {
      if (!sb.has(id)) return false;
    }
    return true;
  };

  // R23-P1-04 & R23-P2-05: preserve exact field presence so missing webhook fields NEVER silently clear
  // existing ORF description/assignees or mark a placeholder title as `synced`.
  const hasExplicitDescription =
    Object.prototype.hasOwnProperty.call(attrs, "description") &&
    (attrs.description === null || typeof attrs.description === "string");
  const normalizedTitle = rawString(attrs.title).trim();
  const titleProvided = normalizedTitle.length > 0;

  const hasAttrAssigneeIds = Array.isArray(attrs.assignee_ids);
  const parsedAttrAssigneeIds: number[] = [];
  let attrAssigneeIdsValid = true;
  if (hasAttrAssigneeIds) {
    for (const entry of attrs.assignee_ids as unknown[]) {
      const id = positiveInt(entry);
      if (!id) {
        attrAssigneeIdsValid = false;
        break;
      }
      parsedAttrAssigneeIds.push(id);
    }
  }
  const hasExplicitNullAssigneeId =
    Object.prototype.hasOwnProperty.call(attrs, "assignee_id") && attrs.assignee_id === null;

  let assignees: GitLabApiUser[] = [];
  let assigneesProvided = false;
  if (Array.isArray(body.assignees)) {
    const parsedAssignees = body.assignees.map(parseUser);
    const allValid = parsedAssignees.every((item): item is GitLabApiUser => Boolean(item));
    assignees = parsedAssignees.filter((item): item is GitLabApiUser => Boolean(item));
    assigneesProvided = allValid && (
      !hasAttrAssigneeIds ||
      (attrAssigneeIdsValid && sameIdSet(assignees.map((u) => u.id), parsedAttrAssigneeIds))
    );
  } else if (Object.prototype.hasOwnProperty.call(body, "assignee")) {
    if (body.assignee === null) {
      assignees = [];
      assigneesProvided = !hasAttrAssigneeIds || (attrAssigneeIdsValid && parsedAttrAssigneeIds.length === 0);
    } else {
      const single = parseUser(body.assignee);
      if (single) {
        assignees = [single];
        assigneesProvided = !hasAttrAssigneeIds || (attrAssigneeIdsValid && sameIdSet([single.id], parsedAttrAssigneeIds));
      } else {
        assignees = [];
        assigneesProvided = false;
      }
    }
  } else if (hasAttrAssigneeIds && attrAssigneeIdsValid && parsedAttrAssigneeIds.length === 0) {
    assignees = [];
    assigneesProvided = true;
  } else if (!hasAttrAssigneeIds && hasExplicitNullAssigneeId) {
    assignees = [];
    assigneesProvided = true;
  }

  const labels = records(body.labels)
    .map((item) => text(item.title))
    .filter(Boolean);

  return {
    instanceKey,
    projectId,
    projectPath,
    projectUrl,
    gitlabIssueId,
    issueIid,
    title: normalizedTitle,
    titleProvided,
    description: typeof attrs.description === "string" ? attrs.description : "",
    descriptionProvided: hasExplicitDescription,
    state,
    action,
    webUrl: safeGitLabUrl(text(attrs.url), instanceKey, projectPath, `issues/${issueIid}`),
    labels,
    updatedAt: validTimestamp(attrs.updated_at),
    closedAt: validTimestamp(attrs.closed_at),
    author,
    authorKnown: actorIsAuthor,
    actor,
    assignees,
    assigneesProvided,
  };
}

export function parseGitLabNoteWebhook(
  input: { headers?: Record<string, string | string[] | number | undefined>; payload: unknown },
  instanceKey: string,
): ParsedGitLabNoteWebhook | null {
  const body = record(input.payload);
  if (!body) return null;
  const objectKind = text(body.object_kind);
  const eventType = text(body.event_type);
  if (isPrivateGitLabWebhook(input)) return null;
  const kind = objectKind || eventType;
  if (kind !== "note") return null;

  const project = record(body.project);
  const attrs = record(body.object_attributes);
  const issue = record(body.issue);
  if (!project || !attrs || !issue) return null;
  if (text(attrs.noteable_type) !== "Issue") return null;
  if (attrs.system === true) return null;

  const projectId = text(project.id);
  const projectPath = text(project.path_with_namespace);
  const projectUrl = text(project.web_url) || text(project.homepage);
  if (!projectId || !verifyGitLabInstanceOrigin(input.headers, projectUrl, instanceKey, projectPath)) return null;

  const issueIid = positiveInt(issue.iid);
  const noteId = positiveInt(attrs.id);
  if (!issueIid || !noteId) return null;

  return {
    instanceKey,
    projectId,
    projectPath,
    projectUrl,
    issueIid,
    gitlabIssueId: positiveInt(issue.id),
    noteId,
    body: rawString(attrs.note ?? attrs.description),
    author: parseUser(body.user),
    createdAt: validTimestamp(attrs.created_at),
    updatedAt: validTimestamp(attrs.updated_at),
    action: text(attrs.action) || "create",
  };
}

export function sanitizeGitLabQuickActions(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  return lines.map((line) => {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen && trimmed.slice(marker.length).trim() === "") {
        inFence = false;
      }
      return line;
    }
    if (!inFence && /^\s*\/[a-z_]/i.test(line)) {
      return line.replace(/^(\s*)\//, "$1\\/");
    }
    return line;
  }).join("\n");
}

export function formatOutboundGitLabNoteBody(authorName: string, body: string, localNoteId: string): string {
  const safeAuthor = authorName.replace(/[*_\r\n]/g, "").trim() || "ORF 成员";
  const safeBody = sanitizeGitLabQuickActions(body.trim());
  return `**${safeAuthor} · ORF**\n\n${safeBody}\n\n<!-- orf-note:${localNoteId} -->`;
}

export function extractOrfNoteMarker(rawBody: string): string | null {
  const match = ORF_NOTE_MARKER_PATTERN.exec(rawBody);
  return match?.[1] ?? null;
}

export function stripOrfNoteEnvelope(rawBody: string): string {
  return rawBody
    .replace(ORF_NOTE_MARKER_PATTERN, "")
    .replace(ORF_NOTE_HEADER_PATTERN, "")
    .trim();
}
