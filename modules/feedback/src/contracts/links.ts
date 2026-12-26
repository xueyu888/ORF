export const feedbackRootPath = "/feedback" as const;
export const issuesRootPath = "/issues" as const;
export const feedbackCreateBasePath = "/feedback/new" as const;
export const feedbackLabelsPath = "/feedback/labels" as const;
export const feedbackDetailPathTemplate = "/feedback/:feedbackId" as const;

export type FeedbackListHrefInput = {
  readonly assigneeUserId?: string | null;
  readonly label?: string | null;
  readonly sort?: string | null;
  readonly view?: string | null;
};

export function feedbackListPath(input?: FeedbackListHrefInput) {
  const query = new URLSearchParams();
  const view = input?.view?.trim();
  const assigneeUserId = input?.assigneeUserId?.trim();
  const sort = input?.sort?.trim();
  const label = input?.label?.trim();

  if (assigneeUserId) query.set("assignee", assigneeUserId);
  if (sort) query.set("sort", sort);
  if (view) query.set("view", view);
  if (label) query.set("label", label);

  const suffix = query.toString();
  return suffix ? `${feedbackRootPath}?${suffix}` : feedbackRootPath;
}

export function feedbackCreatePath(input?: { readonly projectId?: string | null }) {
  const projectId = input?.projectId?.trim();
  if (!projectId) {
    return feedbackCreateBasePath;
  }

  return `${feedbackCreateBasePath}?project=${encodeURIComponent(projectId)}`;
}

export function feedbackIssuePath(feedbackId: string) {
  return `${feedbackRootPath}/${encodeURIComponent(feedbackId)}`;
}

export function feedbackCommentPath(input: {
  readonly commentMessageId: string;
  readonly feedbackId: string;
}) {
  return `${feedbackIssuePath(input.feedbackId)}?comment=${encodeURIComponent(input.commentMessageId)}`;
}

export function isFeedbackPath(pathname: string) {
  return ["/inbox", "/my-issues", "/triage"].includes(pathname) || [feedbackRootPath, issuesRootPath].some((root) => pathname === root || pathname.startsWith(`${root}/`));
}

export type FeedbackIssueLinkTarget = {
  readonly id: string;
  readonly title: string;
};

export function feedbackIssueHref(feedbackId: string) {
  const number = feedbackNumberFromKey(feedbackId);
  if (number) return `${issuesRootPath}/${feedbackIssueKey(number)}`;
  return feedbackIssuePath(feedbackId);
}

function normalizeMarkdownLinkText(value: string) {
  return value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]");
}

export function feedbackIssueMarkdownLabel(feedback: FeedbackIssueLinkTarget) {
  const title = feedback.title.replace(/\s+/g, " ").trim() || "未命名反馈";
  return `反馈：${title}`;
}

function feedbackLinkMarkdown(href: string, feedback?: FeedbackIssueLinkTarget) {
  const label = feedback ? normalizeMarkdownLinkText(feedbackIssueMarkdownLabel(feedback)) : "反馈链接";
  return `[${label}](${href})`;
}

export function feedbackIssueMarkdownLink(feedback: FeedbackIssueLinkTarget) {
  return feedbackLinkMarkdown(feedbackIssueHref(feedback.id), feedback);
}

export function feedbackIssueFallbackMarkdownLink(feedbackId: string) {
  return feedbackLinkMarkdown(feedbackIssueHref(feedbackId));
}

function safeDecodeUriComponent(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseFeedbackIssueLink(value: string) {
  const trimmed = value.trim();
  if (!isFeedbackPath(trimmed) && !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const { pathname, search, hash } = new URL(trimmed, "https://orf.invalid");
    const match = pathname.match(/^\/(?:feedback|issues)\/([^/]+)\/?$/);
    if (!match) return null;
    const id = safeDecodeUriComponent(match[1]);
    if (/^(new|labels)$/i.test(id)) return null;
    return { id, href: `${pathname}${search}${hash}` };
  } catch {
    return null;
  }
}

export function feedbackIssueIdFromHref(value: string) {
  return parseFeedbackIssueLink(value)?.id ?? null;
}

const feedbackLinkPattern = /https?:\/\/[^\s<>()]+|\/(?:feedback|issues)\/[^\s<>()]+/g;
const trailingLinkPunctuationPattern = /[.,;:!?，。；：！？）\]\}]+$/;

function splitTrailingLinkPunctuation(value: string) {
  const trailingText = value.match(trailingLinkPunctuationPattern)?.[0] ?? "";
  return {
    trailingText,
    href: trailingText ? value.slice(0, -trailingText.length) : value,
  };
}

export function formatPastedFeedbackLinks(
  text: string,
  feedbackItems: readonly FeedbackIssueLinkTarget[],
) {
  const feedbackById = new Map(feedbackItems.map((feedback) => [feedback.id, feedback]));
  let changed = false;
  const nextText = text.replace(feedbackLinkPattern, (rawValue, offset: number) => {
    if (text.slice(Math.max(0, offset - 2), offset) === "](") return rawValue;

    const { href, trailingText } = splitTrailingLinkPunctuation(rawValue);
    const link = parseFeedbackIssueLink(href);
    if (!link) return rawValue;

    changed = true;
    return `${feedbackLinkMarkdown(link.href, feedbackById.get(link.id))}${trailingText}`;
  });

  return changed ? nextText : text;
}

export function feedbackIssueKey(issueNumber: number) {
  return `ORF-${issueNumber}`;
}

export function feedbackNumberFromKey(value: string): number | null {
  const digits = /^ORF-([1-9]\d*)$/i.exec(value.trim())?.[1];
  return digits && Number(digits) <= 2147483647 ? Number(digits) : null;
}

// Match links as a whole before looking for stand-alone keys in surrounding prose.
// Chinese text may be adjacent to the key. A bare #123 belongs to the external tracker.
const feedbackReferencePattern = new RegExp(
  feedbackLinkPattern.source + String.raw`|(?<![A-Za-z0-9_/-])ORF-[1-9]\d*(?![A-Za-z0-9_-]|\.\d)`,
  "gi",
);

export function* feedbackReferencesInText(text: string) {
  for (const { 0: value, index } of text.matchAll(feedbackReferencePattern)) {
    const number = feedbackNumberFromKey(value);
    if (number) {
      yield { index, value, id: feedbackIssueKey(number), kind: "key" as const };
      continue;
    }
    const { href } = splitTrailingLinkPunctuation(value);
    const id = feedbackIssueIdFromHref(href);
    if (id) yield { index, value, id, kind: "link" as const };
  }
}

export function feedbackIssueIdsFromText(text: string) {
  return [...new Set(Array.from(feedbackReferencesInText(text), (reference) => reference.id))];
}

export function feedbackIssueIdsFromBranch(branch: string) {
  return [...new Set(branch.split(/[/_.-]+(?=ORF-)|(?<=\d)[/_.-]+/i)
    .flatMap(part => {
      const number = feedbackNumberFromKey(part);
      return number ? [feedbackIssueKey(number)] : [];
    }))];
}
