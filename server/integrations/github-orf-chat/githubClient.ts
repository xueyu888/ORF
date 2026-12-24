import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { getWithTransientRetry } from "../../http/getWithTransientRetry";
import {
  githubApiBranchesSchema,
  githubApiCommitsSchema,
  githubApiIssuesSchema,
  type GitHubApiCommit,
  type GitHubOrfChatConfig,
  type GitRemoteHead,
} from "./config";

const execFileAsync = promisify(execFile);
const gitFieldSeparator = "\x1f";
const gitRecordSeparator = "\x1e";

export class GitHubApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(message);
    this.name = "GitHubApiError";
  }
}

function githubApiHeaders(config: GitHubOrfChatConfig) {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "ORF GitHub ORF chat Sync",
  };

  if (config.GITHUB_TOKEN) {
    headers.authorization = `Bearer ${config.GITHUB_TOKEN}`;
  }

  return headers;
}

async function getGitHubApiJson(config: GitHubOrfChatConfig, url: URL, message: string): Promise<unknown> {
  const response = await getWithTransientRetry(url, githubApiHeaders(config), 10_000);
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new GitHubApiError(`${message} with HTTP ${response.status}`, response.status, body);
  }
  return response.json();
}

export async function fetchGitHubBranches(config: GitHubOrfChatConfig) {
  const url = new URL(`${config.GITHUB_API_URL}/repos/${config.GITHUB_REPOSITORY_FULL_NAME}/branches`);
  url.searchParams.set("per_page", "100");

  const branches = await getGitHubApiJson(config, url, "GitHub branches fetch failed");
  return githubApiBranchesSchema.parse(branches).map((branch) => branch.name);
}

export async function fetchLatestGitHubCommits(config: GitHubOrfChatConfig, branch: string) {
  const url = new URL(`${config.GITHUB_API_URL}/repos/${config.GITHUB_REPOSITORY_FULL_NAME}/commits`);
  url.searchParams.set("sha", branch);
  url.searchParams.set("per_page", String(config.GITHUB_SYNC_LOOKBACK));

  const commits = await getGitHubApiJson(config, url, `GitHub commits fetch failed for ${branch}`);
  return githubApiCommitsSchema.parse(commits);
}

export async function fetchOpenGitHubIssues(config: GitHubOrfChatConfig) {
  const url = new URL(`${config.GITHUB_API_URL}/repos/${config.GITHUB_REPOSITORY_FULL_NAME}/issues`);
  url.searchParams.set("state", "open");
  url.searchParams.set("sort", "created");
  url.searchParams.set("direction", "desc");
  url.searchParams.set("per_page", String(Math.min(config.GITHUB_ISSUES_SYNC_LOOKBACK, 100)));

  const issues = await getGitHubApiJson(config, url, "GitHub issues fetch failed");
  return githubApiIssuesSchema.parse(issues).filter((issue) => !issue.pull_request);
}

export function shouldUseGitFallback(error: unknown): error is GitHubApiError {
  return error instanceof GitHubApiError && (error.status === 403 || error.status === 429);
}

function gitCommitUrl(repository: string, sha: string) {
  return `https://github.com/${repository}/commit/${sha}`;
}

async function runGit(config: GitHubOrfChatConfig, args: string[]) {
  const cwd = config.GITHUB_SYNC_GIT_CWD ?? process.cwd();
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });

  return stdout;
}

function parseGitRemoteHeads(stdout: string): GitRemoteHead[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .flatMap((line) => {
      const [sha, ref] = line.split(/\s+/, 2);
      if (!sha || !ref?.startsWith("refs/heads/")) {
        return [];
      }

      return [{ name: ref.slice("refs/heads/".length), sha }];
    });
}

function parseGitLog(stdout: string, repository: string): GitHubApiCommit[] {
  return stdout
    .split(gitRecordSeparator)
    .map((record) => record.trim())
    .filter(Boolean)
    .flatMap((record) => {
      const [sha, authorName = "unknown", subject = "No commit message"] = record.split(gitFieldSeparator);
      if (!sha) {
        return [];
      }

      return [
        {
          sha,
          html_url: gitCommitUrl(repository, sha),
          commit: {
            message: subject,
            author: {
              name: authorName,
            },
          },
          author: null,
        },
      ];
    });
}

export async function fetchGitRemoteHeads(config: GitHubOrfChatConfig) {
  const stdout = await runGit(config, ["ls-remote", "--heads", config.GITHUB_SYNC_GIT_REMOTE]);
  return parseGitRemoteHeads(stdout);
}

export async function fetchGitRemoteObjects(config: GitHubOrfChatConfig) {
  await runGit(config, ["fetch", "--quiet", "--prune", config.GITHUB_SYNC_GIT_REMOTE, "+refs/heads/*:refs/remotes/orf-github-sync/*"]);
}

export async function fetchGitCommit(config: GitHubOrfChatConfig, sha: string) {
  const stdout = await runGit(config, ["show", "-s", `--format=%H%x1f%an%x1f%s%x1e`, sha]);
  return parseGitLog(stdout, config.GITHUB_REPOSITORY_FULL_NAME)[0];
}

export async function fetchGitNewCommits(config: GitHubOrfChatConfig, lastSeenSha: string, latestSha: string) {
  try {
    const stdout = await runGit(config, [
      "log",
      `--max-count=${config.GITHUB_SYNC_LOOKBACK}`,
      "--topo-order",
      "--format=%H%x1f%an%x1f%s%x1e",
      `${lastSeenSha}..${latestSha}`,
    ]);
    return parseGitLog(stdout, config.GITHUB_REPOSITORY_FULL_NAME);
  } catch {
    const latestCommit = await fetchGitCommit(config, latestSha);
    return latestCommit ? [latestCommit] : [];
  }
}
