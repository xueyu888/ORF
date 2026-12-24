import { z } from "zod";

const optionalNonEmptyString = z
  .string()
  .optional()
  .transform((value) => {
    const trimmed = value?.trim();
    return trimmed || undefined;
  })
  .pipe(z.string().min(1).optional());

const booleanEnvSchema = z.enum(["true", "false"]).default("false").transform((value) => value === "true");

export const configSchema = z.object({
  GITHUB_ORF_CHAT_ENABLED: booleanEnvSchema,
  GITHUB_ORF_CHAT_CHANNEL_ID: optionalNonEmptyString,
  GITHUB_ORF_CHAT_CHANNEL_NAME: optionalNonEmptyString.default("github"),
  GITHUB_ORF_CHAT_CHANNEL_DISPLAY_NAME: optionalNonEmptyString.default("GitHub"),
  GITHUB_ORF_CHAT_CHANNEL_TYPE: z.enum(["public", "private"]).default("public"),
  GITHUB_ORF_CHAT_CHANNEL_PURPOSE: optionalNonEmptyString.default("GitHub repository activity"),
  GITHUB_ORF_CHAT_CHANNEL_HEADER: optionalNonEmptyString.default("GitHub repository activity"),
  GITHUB_ORF_CHAT_BOT_NAME: optionalNonEmptyString.default("GitHub"),
  GITHUB_ORF_CHAT_BOT_EMAIL: optionalNonEmptyString.default("github@orf.local"),
  GITHUB_ORF_CHAT_WEBHOOK_MAX_BODY_BYTES: z.coerce.number().int().positive().default(1024 * 1024),
  GITHUB_REPOSITORY_FULL_NAME: z.string().default("xueyu888/ORF"),
  GITHUB_WEBHOOK_SECRET: z.string().min(16).optional(),
  GITHUB_SYNC_ENABLED: booleanEnvSchema,
  GITHUB_SYNC_BRANCH: z.string().default("*"),
  GITHUB_SYNC_INTERVAL_SECONDS: z.coerce.number().int().positive().default(60),
  GITHUB_SYNC_LOOKBACK: z.coerce.number().int().positive().default(20),
  GITHUB_SYNC_STATE_FILE: z.string().default(".orf/integrations/github-sync-state.json"),
  GITHUB_SYNC_GIT_REMOTE: z.string().trim().min(1).default("origin"),
  GITHUB_SYNC_GIT_CWD: z.string().trim().min(1).optional(),
  GITHUB_ISSUES_SYNC_ENABLED: booleanEnvSchema,
  GITHUB_ISSUES_SYNC_INTERVAL_SECONDS: z.coerce.number().int().positive().default(300),
  GITHUB_ISSUES_SYNC_LOOKBACK: z.coerce.number().int().positive().default(50),
  GITHUB_API_URL: z.string().url().default("https://api.github.com"),
  GITHUB_TOKEN: z.string().optional(),
});

export const githubCommitSchema = z.object({
  id: z.string().min(1),
  message: z.string().default(""),
  url: z.string().url().optional(),
  timestamp: z.string().optional(),
  author: z
    .object({
      name: z.string().optional(),
      username: z.string().optional(),
      email: z.string().optional(),
    })
    .optional(),
});

export const githubPushPayloadSchema = z.object({
  ref: z.string().min(1),
  before: z.string().optional(),
  after: z.string().optional(),
  compare: z.string().url().optional(),
  pusher: z
    .object({
      name: z.string().optional(),
      email: z.string().optional(),
    })
    .optional(),
  repository: z.object({
    full_name: z.string().min(1),
    html_url: z.string().url().optional(),
  }),
  sender: z
    .object({
      login: z.string().optional(),
      html_url: z.string().url().optional(),
    })
    .optional(),
  size: z.number().int().nonnegative().optional(),
  commits: z.array(githubCommitSchema).default([]),
  head_commit: githubCommitSchema.nullable().optional(),
});

export const githubApiCommitSchema = z.object({
  sha: z.string().min(1),
  html_url: z.string().url().optional(),
  commit: z.object({
    message: z.string().default(""),
    author: z
      .object({
        name: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
  author: z
    .object({
      login: z.string().optional(),
      html_url: z.string().url().optional(),
    })
    .nullable()
    .optional(),
});

export const githubApiCommitsSchema = z.array(githubApiCommitSchema);

export const githubApiIssueSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().min(1),
  html_url: z.string().url(),
  state: z.string().default("open"),
  created_at: z.string().optional(),
  updated_at: z.string().optional(),
  user: z
    .object({
      login: z.string().optional(),
    })
    .nullable()
    .optional(),
  pull_request: z.unknown().optional(),
});

export const githubApiIssuesSchema = z.array(githubApiIssueSchema);

export const githubIssuesWebhookPayloadSchema = z.object({
  action: z.string().min(1),
  repository: z.object({
    full_name: z.string().min(1),
    html_url: z.string().url().optional(),
  }),
  issue: githubApiIssueSchema,
});

export const githubApiBranchSchema = z.object({
  name: z.string().min(1),
  commit: z.object({
    sha: z.string().min(1),
  }),
});

export const githubApiBranchesSchema = z.array(githubApiBranchSchema);

export const syncStateEntrySchema = z.object({
  lastSeenSha: z.string().min(1).optional(),
  openIssueNumbers: z.array(z.number().int().positive()).optional(),
  issueInitialized: z.boolean().optional(),
});

export const syncStateSchema = z.record(z.string(), syncStateEntrySchema);

export type GitHubOrfChatConfig = z.infer<typeof configSchema>;
export type GitHubPushPayload = z.infer<typeof githubPushPayloadSchema>;
export type GitHubIssue = z.infer<typeof githubApiIssueSchema>;
export type GitHubApiCommit = z.infer<typeof githubApiCommitSchema>;
export type GitHubIssuesWebhookPayload = z.infer<typeof githubIssuesWebhookPayloadSchema>;
export type GitRemoteHead = { name: string; sha: string };
export type SyncState = z.infer<typeof syncStateSchema>;
export type GitHubDeliverySource = "webhook" | "api-poll" | "git-poll";
export type GitHubDeliveryEventType = "push" | "issue" | "issues-snapshot";
export type GitHubDeliveryContext = {
  deliveryKey: string;
  eventType: GitHubDeliveryEventType;
  externalId: string;
  repository: string;
  source: GitHubDeliverySource;
  subject: string;
};
export type OrfChatPostResult = {
  posted: boolean;
  duplicate: boolean;
  channelId: string;
};

export function readGitHubOrfChatConfig(env: NodeJS.ProcessEnv = process.env) {
  return configSchema.parse(env);
}

export function gitHubOrfChatIntegrationEnabled(config: GitHubOrfChatConfig) {
  return Boolean(
    config.GITHUB_ORF_CHAT_ENABLED
    || config.GITHUB_SYNC_ENABLED
    || config.GITHUB_ISSUES_SYNC_ENABLED
    || config.GITHUB_WEBHOOK_SECRET,
  );
}

export function webhookConfigured(config: GitHubOrfChatConfig) {
  return Boolean(gitHubOrfChatIntegrationEnabled(config) && config.GITHUB_WEBHOOK_SECRET);
}

export function pollingConfigured(config: GitHubOrfChatConfig) {
  return config.GITHUB_SYNC_ENABLED;
}

export function issuePollingConfigured(config: GitHubOrfChatConfig) {
  return config.GITHUB_ISSUES_SYNC_ENABLED;
}
