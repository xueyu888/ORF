import { z } from "zod";
import type { GitLabOrfChatConfig } from "../gitlab-orf-chat/config";

type Fetch = typeof fetch;

const gitLabProjectSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().min(1)]).transform(String),
  name: z.string().optional().default(""),
  path_with_namespace: z.string().min(1),
  web_url: z.string().optional().default(""),
});
const gitLabProjectsSchema = z.array(gitLabProjectSchema);

const gitLabUserSchema = z.object({
  id: z.number().int().positive(),
  username: z.string().optional().default(""),
  name: z.string().optional().default(""),
  email: z.string().nullable().optional(),
  public_email: z.string().nullable().optional(),
  state: z.string().optional(),
});
const gitLabUsersSchema = z.array(gitLabUserSchema);

// R21-P1-05 & R22-P1-05: Layer 1 minimal commit evidence schema requires ONLY the fields
// actually used to verify target identity (`project_id` + `iid`) and commit timestamp (`updated_at`).
// Global `id` remains required on Layer 2 (`gitLabIssueSchema`) for complete business snapshots.
const gitLabIssueCommitEvidenceSchema = z.object({
  iid: z.number().int().positive(),
  project_id: z.union([z.number().int().positive(), z.string().min(1)]).transform(String),
  updated_at: z.string().nullable().optional(),
});

// R21-P1-04 & R22-P2-02: Layer 2 complete business snapshot schema — explicitly distinguishes missing fields
// from explicit empty values (`description: null | ""` and `assignees: []` are valid empty values;
// omitted fields or blank whitespace-only titles fail validation instead of coercing or substituting local values!).
const gitLabIssueSchema = z.object({
  id: z.number().int().positive(),
  iid: z.number().int().positive(),
  project_id: z.union([z.number().int().positive(), z.string().min(1)]).transform(String),
  title: z.string().refine((value) => value.trim().length > 0, {
    message: "Issue title must contain non-whitespace characters",
  }),
  description: z.string().nullable(),
  state: z.enum(["opened", "closed"]),
  web_url: z.string().optional().default(""),
  labels: z.array(z.string()).optional().default([]),
  confidential: z.boolean().optional().default(false),
  updated_at: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  closed_at: z.string().nullable().optional(),
  author: gitLabUserSchema.nullable().optional(),
  assignees: z.array(gitLabUserSchema),
  assignee: gitLabUserSchema.nullable().optional(),
  closed_by: gitLabUserSchema.nullable().optional(),
  milestone: z.object({ title: z.string().optional().default("") }).nullable().optional(),
});
const gitLabIssuesSchema = z.array(gitLabIssueSchema);

const gitLabNoteSchema = z.object({
  id: z.number().int().positive(),
  body: z.string().default(""),
  system: z.boolean().optional().default(false),
  internal: z.boolean().optional().default(false),
  confidential: z.boolean().optional().default(false),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
  author: gitLabUserSchema.nullable().optional(),
});
const gitLabNotesSchema = z.array(gitLabNoteSchema);

const gitLabHookSchema = z.object({
  id: z.number().int().positive(),
  url: z.string().url(),
  push_events: z.boolean().optional(),
  tag_push_events: z.boolean().optional(),
  merge_requests_events: z.boolean().optional(),
  issues_events: z.boolean().optional(),
  note_events: z.boolean().optional(),
  pipeline_events: z.boolean().optional(),
  enable_ssl_verification: z.boolean().optional(),
  branch_filter_strategy: z.string().nullable().optional(),
  push_events_branch_filter: z.string().nullable().optional(),
});
const gitLabHooksSchema = z.array(gitLabHookSchema);

const gitLabUploadSchema = z.object({
  alt: z.string().optional().default(""),
  url: z.string().min(1),
  full_path: z.string().optional().default(""),
  markdown: z.string().min(1),
});

type GitLabApiUpload = {
  alt: string;
  url: string;
  fullPath: string;
  markdown: string;
};

export type GitLabApiProject = {
  id: string;
  name: string;
  path: string;
  url: string;
};

export type GitLabApiUser = {
  id: number;
  username: string;
  name: string;
  email: string;
};

export type GitLabApiIssue = {
  id: number;
  iid: number;
  projectId: string;
  title: string;
  description: string;
  state: "opened" | "closed";
  webUrl: string;
  labels: string[];
  confidential: boolean;
  updatedAt: string | null;
  createdAt: string | null;
  closedAt: string | null;
  author: GitLabApiUser | null;
  assignees: GitLabApiUser[];
  closedBy: GitLabApiUser | null;
  milestoneTitle: string;
};

type GitLabApiNote = {
  id: number;
  body: string;
  system: boolean;
  internal: boolean;
  createdAt: string | null;
  updatedAt: string | null;
  author: GitLabApiUser | null;
};

type PaginatedGitLabResult<T> = {
  items: T[];
  truncated: boolean;
};

type GitLabProject = z.infer<typeof gitLabProjectSchema>;
type GitLabHook = z.infer<typeof gitLabHookSchema>;

type GitLabOrfChatHookReconcileAction = "created" | "updated" | "unchanged";

export type GitLabOrfChatHookReconcileResult = {
  created: string[];
  duplicates: string[];
  failed: string[];
  group: null | {
    action: GitLabOrfChatHookReconcileAction;
    duplicateCount: number;
    target: string;
  };
  mode: GitLabOrfChatConfig["GITLAB_ORF_CHAT_HOOK_MODE"];
  projects: number;
  unchanged: string[];
  updated: string[];
};

export class GitLabApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "GitLabApiError";
  }
}

// R2-P0-01: include normalized base path (without trailing slash) so same-origin sub-path instances
// (e.g. https://host/a vs https://host/b) are strictly distinct while root-path URLs stay identical.
export function gitLabInstanceKey(config: Pick<GitLabOrfChatConfig, "GITLAB_URL">) {
  if (!config.GITLAB_URL) return "";
  try {
    const url = new URL(config.GITLAB_URL);
    if (!/^https?:$/.test(url.protocol)) return "";
    const normalizedPath = url.pathname.replace(/\/+$/, "");
    return normalizedPath ? `${url.origin}${normalizedPath}` : url.origin;
  } catch {
    return "";
  }
}

function normalizeEmail(value: string | null | undefined) {
  const trimmed = (value ?? "").trim().toLowerCase();
  if (!trimmed || trimmed === "[redacted]" || !trimmed.includes("@")) return "";
  return trimmed;
}

function toApiUser(raw: z.infer<typeof gitLabUserSchema> | null | undefined): GitLabApiUser | null {
  if (!raw) return null;
  return {
    id: raw.id,
    username: raw.username.trim(),
    name: raw.name.trim() || raw.username.trim(),
    email: normalizeEmail(raw.email) || normalizeEmail(raw.public_email),
  };
}

function toApiIssue(raw: z.infer<typeof gitLabIssueSchema>): GitLabApiIssue {
  // R22-P2-02: `raw.assignees` is explicitly required and authoritative; never repopulate an explicit `[]` from legacy `raw.assignee`.
  const assignees = raw.assignees.map((item) => toApiUser(item)).filter((item): item is GitLabApiUser => Boolean(item));
  return {
    id: raw.id,
    iid: raw.iid,
    projectId: raw.project_id,
    // R23-P2-04: normalize leading/trailing whitespace once at the API boundary so all layers compare identical titles.
    title: raw.title.trim(),
    description: raw.description ?? "",
    state: raw.state,
    webUrl: raw.web_url,
    labels: raw.labels.map((label) => label.trim()).filter(Boolean),
    confidential: raw.confidential,
    updatedAt: raw.updated_at ?? null,
    createdAt: raw.created_at ?? null,
    closedAt: raw.closed_at ?? null,
    author: toApiUser(raw.author),
    assignees,
    closedBy: toApiUser(raw.closed_by),
    milestoneTitle: raw.milestone?.title?.trim() ?? "",
  };
}

function toApiNote(raw: z.infer<typeof gitLabNoteSchema>): GitLabApiNote {
  return {
    id: raw.id,
    body: raw.body,
    system: raw.system,
    internal: raw.internal || raw.confidential,
    createdAt: raw.created_at ?? null,
    updatedAt: raw.updated_at ?? null,
    author: toApiUser(raw.author),
  };
}

export async function listGitLabGroupProjects(config: GitLabOrfChatConfig, options: { fetchImpl?: Fetch } = {}) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const projects: GitLabProject[] = [];
  const encodedGroupPath = encodeURIComponent(config.GITLAB_ORF_CHAT_GROUP);

  for (let page = 1; ; page += 1) {
    const { data: pageProjects, nextPage } = await gitLabRequestWithHeaders(
      config,
      fetchImpl,
      `/groups/${encodedGroupPath}/projects?include_subgroups=true&simple=true&per_page=100&page=${page}`,
      {},
      gitLabProjectsSchema,
    );
    projects.push(...pageProjects);
    if (!nextPage && pageProjects.length < 100) {
      return projects.map((project): GitLabApiProject => ({
        id: project.id,
        name: project.name || project.path_with_namespace.split("/").pop() || project.path_with_namespace,
        path: project.path_with_namespace,
        url: project.web_url,
      }));
    }
    if (nextPage === null && page >= 100) break;
  }
  return projects.map((project): GitLabApiProject => ({
    id: project.id,
    name: project.name || project.path_with_namespace.split("/").pop() || project.path_with_namespace,
    path: project.path_with_namespace,
    url: project.web_url,
  }));
}

export async function listGitLabGroupMembers(
  config: GitLabOrfChatConfig,
  options: { fetchImpl?: Fetch; maxPages?: number } = {},
): Promise<GitLabApiUser[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const encodedGroupPath = encodeURIComponent(config.GITLAB_ORF_CHAT_GROUP);
  const maxPages = options.maxPages ?? Number.POSITIVE_INFINITY;
  const byId = new Map<number, GitLabApiUser>();

  for (let page = 1; page <= maxPages; page += 1) {
    const { data: pageUsers, nextPage } = await gitLabRequestWithHeaders(
      config,
      fetchImpl,
      `/groups/${encodedGroupPath}/members/all?per_page=100&page=${page}`,
      {},
      gitLabUsersSchema,
    );
    for (const raw of pageUsers) {
      const user = toApiUser(raw);
      if (user) byId.set(user.id, user);
    }
    const hasMore = nextPage !== null ? Boolean(nextPage) : pageUsers.length === 100;
    if (!hasMore) break;
  }
  return Array.from(byId.values());
}

export async function listGitLabProjectIssues(
  config: GitLabOrfChatConfig,
  input: {
    projectId: string;
    state?: "opened" | "closed" | "all";
    confidential?: boolean;
    updatedAfter?: string | null;
    orderBy?: "created_at" | "updated_at";
    sort?: "asc" | "desc";
    maxPages?: number;
  },
  options: { fetchImpl?: Fetch } = {},
): Promise<PaginatedGitLabResult<GitLabApiIssue>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const encodedProjectId = encodeURIComponent(input.projectId);
  const maxPages = input.maxPages ?? Number.POSITIVE_INFINITY;
  // R3-P1-07: default to append-only `created_at ASC` so mid-scan edits/closes never shift offset pages.
  const orderBy = input.orderBy ?? "created_at";
  const sort = input.sort ?? "asc";
  const items: GitLabApiIssue[] = [];
  let truncated = false;

  for (let page = 1; page <= maxPages; page += 1) {
    const query = new URLSearchParams({
      scope: "all",
      issue_type: "issue",
      per_page: "100",
      page: String(page),
      order_by: orderBy,
      sort,
    });
    if (input.state && input.state !== "all") {
      query.set("state", input.state);
    }
    if (input.confidential !== undefined) {
      query.set("confidential", String(input.confidential));
    }
    if (input.updatedAfter) {
      query.set("updated_after", input.updatedAfter);
    }
    const { data: pageIssues, nextPage } = await gitLabRequestWithHeaders(
      config,
      fetchImpl,
      `/projects/${encodedProjectId}/issues?${query.toString()}`,
      {},
      gitLabIssuesSchema,
    );
    items.push(...pageIssues.map(toApiIssue));
    const hasMore = nextPage !== null ? Boolean(nextPage) : pageIssues.length === 100;
    if (!hasMore) break;
    if (page === maxPages) {
      truncated = true;
    }
  }
  return { items, truncated };
}

export async function getGitLabIssue(
  config: GitLabOrfChatConfig,
  input: { projectId: string; issueIid: number },
  options: { fetchImpl?: Fetch } = {},
): Promise<GitLabApiIssue> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const raw = await gitLabRequest(
    config,
    fetchImpl,
    `/projects/${encodeURIComponent(input.projectId)}/issues/${input.issueIid}`,
    {},
    gitLabIssueSchema,
  );
  if (raw.project_id !== String(input.projectId) || raw.iid !== input.issueIid) {
    throw new Error(
      `GitLab issue identity mismatch on GET (expected ${input.projectId}#${input.issueIid}, got ${raw.project_id}#${raw.iid})`,
    );
  }
  return toApiIssue(raw);
}

const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(1_000, Math.round(seconds * 1000)));
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const delta = targetMs - Date.now();
    if (delta > 0) return Math.min(MAX_RETRY_AFTER_MS, Math.max(1_000, delta));
  }
  return undefined;
}

type GitLabIssueWriteResult =
  | {
      readonly kind: "committed_snapshot";
      readonly issue: GitLabApiIssue;
    }
  | {
      readonly kind: "committed_unverified";
      readonly status: number;
      /** Validated GitLab `updated_at` extracted from identity-verified JSON even when full snapshot validation failed (R21-P1-05). */
      readonly committedAt: string | null;
      readonly error: string;
    }
  | {
      readonly kind: "rejected";
      readonly status: number;
      readonly retryable: boolean;
      readonly rateLimited?: boolean;
      readonly retryAfterMs?: number;
      readonly error: string;
    }
  | {
      readonly kind: "uncertain";
      readonly status?: number;
      readonly error: string;
    };

export async function updateGitLabIssue(
  config: GitLabOrfChatConfig,
  input: {
    projectId: string;
    issueIid: number;
    title?: string;
    description?: string;
    assigneeIds?: number[];
    stateEvent?: "close" | "reopen";
  },
  options: { fetchImpl?: Fetch } = {},
): Promise<GitLabIssueWriteResult> {
  if (!config.GITLAB_URL || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
    return {
      kind: "rejected",
      status: 0,
      retryable: true,
      error: "GitLab URL and access token are required",
    };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const payload: Record<string, unknown> = {};
  if (input.title !== undefined) payload.title = input.title;
  if (input.description !== undefined) payload.description = input.description;
  if (input.assigneeIds !== undefined) payload.assignee_ids = input.assigneeIds;
  if (input.stateEvent !== undefined) payload.state_event = input.stateEvent;

  let response: Response;
  try {
    response = await fetchImpl(
      `${baseUrl(config.GITLAB_URL)}/api/v4/projects/${encodeURIComponent(input.projectId)}/issues/${input.issueIid}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "PRIVATE-TOKEN": config.GITLAB_ORF_CHAT_ACCESS_TOKEN,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15_000),
      },
    );
  } catch (error) {
    return {
      kind: "uncertain",
      error: error instanceof Error ? error.message : String(error),
    };
  }

  if (!response.ok) {
    const apiErr = await gitLabApiError(response, "GitLab API request failed");
    const message = apiErr.status === 404
      ? "GitLab 远端问题不存在或无访问权限（HTTP 404）"
      : apiErr.message;
    // R20-P1-03 & R21-P2-01: separate execution certainty from retry/rate-limit policy.
    // - HTTP 408 / 5xx: remote execution outcome is unknown -> `uncertain`.
    // - HTTP 429: explicitly rejected (NOT applied on remote), rate-limited backoff -> `rejected (retryable: true, rateLimited: true)`.
    // - All other 4xx (400, 401, 403, 404, 422, etc.): explicitly rejected -> `rejected (retryable: false)`.
    if (apiErr.status === 408 || apiErr.status >= 500) {
      return { kind: "uncertain", status: apiErr.status, error: message };
    }
    const isRateLimited = apiErr.status === 429;
    return {
      kind: "rejected",
      status: apiErr.status,
      retryable: isRateLimited,
      ...(isRateLimited
        ? { rateLimited: true, retryAfterMs: parseRetryAfterMs(response.headers.get("retry-after")) }
        : {}),
      error: message,
    };
  }

  // R20-P1-02, R21-P1-04 & R21-P1-05: 3-layer HTTP 2xx validation:
  // 1) HTTP 2xx already proves GitLab accepted the write (never downgrade to real-timeout `uncertain`).
  // 2) Verify minimal commit evidence (target project_id + iid + valid updated_at) independently of full schema.
  // 3) Require complete business snapshot (explicit title, description, state, assignees) for `committed_snapshot`.
  let rawJson: unknown;
  try {
    rawJson = await response.json();
  } catch (error) {
    return {
      kind: "committed_unverified",
      status: response.status,
      committedAt: null,
      error: `GitLab 已接受写回（HTTP ${response.status}），但返回快照解析失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const evidenceParsed = gitLabIssueCommitEvidenceSchema.safeParse(rawJson);
  const identityMatches = Boolean(
    evidenceParsed.success &&
    evidenceParsed.data.project_id === String(input.projectId) &&
    evidenceParsed.data.iid === input.issueIid,
  );
  if (!identityMatches) {
    return {
      kind: "committed_unverified",
      status: response.status,
      committedAt: null,
      error: `GitLab 已接受写回（HTTP ${response.status}），但返回快照的问题身份与目标不匹配`,
    };
  }

  const validatedCommittedAt =
    evidenceParsed.success &&
    typeof evidenceParsed.data.updated_at === "string" &&
    Number.isFinite(Date.parse(evidenceParsed.data.updated_at))
      ? evidenceParsed.data.updated_at
      : null;

  const snapshotParsed = gitLabIssueSchema.safeParse(rawJson);
  if (!snapshotParsed.success) {
    return {
      kind: "committed_unverified",
      status: response.status,
      committedAt: validatedCommittedAt,
      error: `GitLab 已接受写回（HTTP ${response.status}），但返回快照不完整或格式异常：${snapshotParsed.error.issues[0]?.message ?? "schema mismatch"}`,
    };
  }

  return { kind: "committed_snapshot", issue: toApiIssue(snapshotParsed.data) };
}

export async function listGitLabIssueNotes(
  config: GitLabOrfChatConfig,
  input: {
    projectId: string;
    issueIid: number;
    sort?: "asc" | "desc";
    perPage?: number;
    maxPages?: number;
    stopBeforeCreatedAtMs?: number;
  },
  options: { fetchImpl?: Fetch } = {},
): Promise<PaginatedGitLabResult<GitLabApiNote>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const perPage = input.perPage ?? 100;
  const maxPages = input.maxPages ?? Number.POSITIVE_INFINITY;
  const sort = input.sort ?? "asc";
  const items: GitLabApiNote[] = [];
  let truncated = false;

  for (let page = 1; page <= maxPages; page += 1) {
    const query = new URLSearchParams({
      sort,
      order_by: "created_at",
      per_page: String(perPage),
      page: String(page),
    });
    const { data: pageNotes, nextPage } = await gitLabRequestWithHeaders(
      config,
      fetchImpl,
      `/projects/${encodeURIComponent(input.projectId)}/issues/${input.issueIid}/notes?${query.toString()}`,
      {},
      gitLabNotesSchema,
    );
    const mapped = pageNotes.map(toApiNote);
    items.push(...mapped);

    if (sort === "desc" && input.stopBeforeCreatedAtMs !== undefined && mapped.length > 0) {
      const oldest = mapped[mapped.length - 1];
      const oldestMs = oldest?.createdAt ? Date.parse(oldest.createdAt) : NaN;
      if (Number.isFinite(oldestMs) && oldestMs < input.stopBeforeCreatedAtMs) {
        break;
      }
    }

    const hasMore = nextPage !== null ? Boolean(nextPage) : pageNotes.length === perPage;
    if (!hasMore) break;
    if (page === maxPages) {
      truncated = true;
    }
  }
  return { items, truncated };
}

// R2-P1-08: point lookup to confirm a candidate note truly returned 404 before reconciling deletion.
export async function getGitLabIssueNote(
  config: GitLabOrfChatConfig,
  input: { projectId: string; issueIid: number; noteId: number },
  options: { fetchImpl?: Fetch } = {},
): Promise<GitLabApiNote | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const raw = await gitLabRequest(
      config,
      fetchImpl,
      `/projects/${encodeURIComponent(input.projectId)}/issues/${input.issueIid}/notes/${input.noteId}`,
      {},
      gitLabNoteSchema,
    );
    return toApiNote(raw);
  } catch (error) {
    if (error instanceof GitLabApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

export async function createGitLabIssueNote(
  config: GitLabOrfChatConfig,
  input: { projectId: string; issueIid: number; body: string },
  options: { fetchImpl?: Fetch } = {},
): Promise<GitLabApiNote> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const raw = await gitLabRequest(
    config,
    fetchImpl,
    `/projects/${encodeURIComponent(input.projectId)}/issues/${input.issueIid}/notes`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ body: input.body }),
    },
    gitLabNoteSchema,
  );
  return toApiNote(raw);
}

export async function uploadGitLabProjectFile(
  config: GitLabOrfChatConfig,
  input: {
    projectId: string;
    fileName: string;
    mimeType: string;
    body: Buffer;
  },
  options: { fetchImpl?: Fetch } = {},
): Promise<GitLabApiUpload> {
  if (!config.GITLAB_URL || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
    throw new Error("GitLab URL and access token are required");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const form = new FormData();
  const blob = new Blob([new Uint8Array(input.body)], { type: input.mimeType || "application/octet-stream" });
  form.set("file", blob, input.fileName || "attachment");

  const response = await fetchImpl(
    `${baseUrl(config.GITLAB_URL)}/api/v4/projects/${encodeURIComponent(input.projectId)}/uploads`,
    {
      method: "POST",
      headers: {
        "PRIVATE-TOKEN": config.GITLAB_ORF_CHAT_ACCESS_TOKEN,
      },
      body: form,
      signal: AbortSignal.timeout(30_000),
    },
  );
  if (!response.ok) {
    throw await gitLabApiError(response, "GitLab file upload failed");
  }
  const parsed = gitLabUploadSchema.parse(await response.json());
  return {
    alt: parsed.alt,
    url: parsed.url,
    fullPath: parsed.full_path,
    markdown: parsed.markdown,
  };
}

export async function reconcileGitLabOrfGroupHook(input: {
  config: GitLabOrfChatConfig;
  fetchImpl?: Fetch;
}) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const groupPath = encodeURIComponent(input.config.GITLAB_ORF_CHAT_GROUP);
  const hooks = await gitLabRequest(input.config, fetchImpl, `/groups/${groupPath}/hooks`, {}, gitLabHooksSchema);
  const matchingHooks = hooks.filter((hook) => hook.url === input.config.GITLAB_ORF_CHAT_WEBHOOK_URL);
  const duplicateCount = Math.max(0, matchingHooks.length - 1);

  if (matchingHooks.length === 0) {
    await gitLabRequest(input.config, fetchImpl, `/groups/${groupPath}/hooks`, hookRequest(input.config, "POST"), z.unknown());
    return { action: "created" as const, duplicateCount };
  }

  const hook = matchingHooks[0]!;
  if (hookMatchesTarget(hook)) {
    return { action: "unchanged" as const, duplicateCount };
  }

  await gitLabRequest(input.config, fetchImpl, `/groups/${groupPath}/hooks/${hook.id}`, hookRequest(input.config, "PUT"), z.unknown());
  return { action: "updated" as const, duplicateCount };
}

export async function reconcileGitLabOrfProjectHook(input: {
  config: GitLabOrfChatConfig;
  fetchImpl?: Fetch;
  project: Pick<GitLabApiProject, "id">;
}) {
  const fetchImpl = input.fetchImpl ?? fetch;
  const projectId = encodeURIComponent(input.project.id);
  const hooks = await gitLabRequest(input.config, fetchImpl, `/projects/${projectId}/hooks`, {}, gitLabHooksSchema);
  const matchingHooks = hooks.filter((hook) => hook.url === input.config.GITLAB_ORF_CHAT_WEBHOOK_URL);
  const duplicateCount = Math.max(0, matchingHooks.length - 1);

  if (matchingHooks.length === 0) {
    await gitLabRequest(input.config, fetchImpl, `/projects/${projectId}/hooks`, hookRequest(input.config, "POST"), z.unknown());
    return { action: "created" as const, duplicateCount };
  }

  const hook = matchingHooks[0]!;
  if (hookMatchesTarget(hook)) {
    return { action: "unchanged" as const, duplicateCount };
  }

  await gitLabRequest(input.config, fetchImpl, `/projects/${projectId}/hooks/${hook.id}`, hookRequest(input.config, "PUT"), z.unknown());
  return { action: "updated" as const, duplicateCount };
}

export function hookMatchesTarget(hook: GitLabHook) {
  return (
    hook.push_events === true &&
    hook.tag_push_events === true &&
    hook.merge_requests_events === true &&
    hook.issues_events === true &&
    hook.note_events === true &&
    hook.pipeline_events === true &&
    hook.enable_ssl_verification === true &&
    hook.branch_filter_strategy === "all_branches" &&
    (hook.push_events_branch_filter === null || hook.push_events_branch_filter === "")
  );
}

function hookRequest(config: GitLabOrfChatConfig, method: "POST" | "PUT"): RequestInit {
  const body = new URLSearchParams({
    url: config.GITLAB_ORF_CHAT_WEBHOOK_URL ?? "",
    push_events: "true",
    tag_push_events: "true",
    merge_requests_events: "true",
    issues_events: "true",
    note_events: "true",
    pipeline_events: "true",
    enable_ssl_verification: "true",
    branch_filter_strategy: "all_branches",
    push_events_branch_filter: "",
  });

  if (config.GITLAB_ORF_CHAT_WEBHOOK_SECRET) {
    body.set("token", config.GITLAB_ORF_CHAT_WEBHOOK_SECRET);
  }
  if (config.GITLAB_ORF_CHAT_SIGNING_TOKEN) {
    body.set("signing_token", config.GITLAB_ORF_CHAT_SIGNING_TOKEN);
  }

  return {
    method,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  };
}

async function gitLabRequest<T>(
  config: GitLabOrfChatConfig,
  fetchImpl: Fetch,
  path: string,
  init: RequestInit,
  schema: z.ZodType<T>,
): Promise<T> {
  const { data } = await gitLabRequestWithHeaders(config, fetchImpl, path, init, schema);
  return data;
}

async function gitLabRequestWithHeaders<T>(
  config: GitLabOrfChatConfig,
  fetchImpl: Fetch,
  path: string,
  init: RequestInit,
  schema: z.ZodType<T>,
): Promise<{ data: T; nextPage: string | null }> {
  if (!config.GITLAB_URL || !config.GITLAB_ORF_CHAT_ACCESS_TOKEN) {
    throw new Error("GitLab URL and access token are required");
  }

  const headers = new Headers(init.headers);
  headers.set("PRIVATE-TOKEN", config.GITLAB_ORF_CHAT_ACCESS_TOKEN);
  const response = await fetchImpl(`${baseUrl(config.GITLAB_URL)}/api/v4${path}`, {
    ...init,
    headers,
    signal: init.signal ?? AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw await gitLabApiError(response, "GitLab API request failed");
  }

  const nextPage = response.headers.get("x-next-page");
  const data = schema.parse(await response.json());
  return { data, nextPage };
}

async function gitLabApiError(response: Response, message: string) {
  const body = await response.text().catch(() => "");
  const retryAfterMs = response.status === 429 ? parseRetryAfterMs(response.headers.get("retry-after")) : undefined;
  return new GitLabApiError(`${message} with HTTP ${response.status}`, response.status, body.slice(0, 500), retryAfterMs);
}

function baseUrl(url: string) {
  return gitLabInstanceKey({ GITLAB_URL: url }) || url.replace(/\/+$/, "");
}
