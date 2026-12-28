import { replaceOrfAttachmentMarkdownTokens } from "@orf/rich-text/tokens";
import type { FeedbackChatSourceRef, FeedbackItemKind, FeedbackPriority, FeedbackStage } from "../contracts";
import { apiJson, apiRequest, createFeedback, type CreateFeedbackInput } from "./api";

export type IssueComposerInput = {
  openTemplates?: boolean;
  itemKind?: FeedbackItemKind;
  parent?: { id: string; issueKey: string };
  projectId?: string | null;
  milestoneId?: string | null;
  stage?: FeedbackStage;
  priority?: FeedbackPriority | null;
  assigneeUserId?: string | null;
  chatMessageId?: string;
};

const composeEvent = "orf:compose-issue";

export function openIssueComposer(input: IssueComposerInput = {}) {
  window.dispatchEvent(new CustomEvent<IssueComposerInput>(composeEvent, { detail: input }));
}

export function onIssueComposerOpen(open: (input: IssueComposerInput) => void) {
  const listener = (event: Event) => open((event as CustomEvent<IssueComposerInput>).detail);
  window.addEventListener(composeEvent, listener);
  return () => window.removeEventListener(composeEvent, listener);
}

export type IssueChatDraft = {
  sourceRef: FeedbackChatSourceRef;
  source: { authorName: string; rootMessageId: string | null };
  draft: {
    description: string;
    attachments: { id: string; fileName: string; mimeType: string; fileSize: number }[];
  };
};

export async function getChatDraft(messageId: string, signal: AbortSignal) {
  const source = await apiJson<IssueChatDraft>(`/api/chat/messages/${encodeURIComponent(messageId)}/issue-draft`, { signal, cache: "no-store" });
  // Attachments require separate consent. Never carry chat-only attachment references into an issue.
  return { ...source, draft: { ...source.draft, description: replaceOrfAttachmentMarkdownTokens(source.draft.description, () => "").trim() } };
}

async function copyChatFiles(source: IssueChatDraft, signal: AbortSignal) {
  const attachments = [];
  for (const [index, attachment] of source.draft.attachments.entries()) {
    const response = await apiRequest(`/api/chat/attachments/${encodeURIComponent(attachment.id)}/content`, { signal, cache: "no-store" });
    const file = new File([await response.blob()], attachment.fileName, { type: attachment.mimeType });
    if (file.size !== attachment.fileSize) throw new Error(`无法完整读取「${attachment.fileName}」，请重试`);
    attachments.push({ id: `chat-${index}`, file });
  }
  return attachments;
}

type ChatCopyOptions = {
  source: IssueChatDraft;
  copyText: boolean;
  copyFiles: boolean;
  postBack: boolean;
};

type ComposedIssueInput = Omit<
  CreateFeedbackInput,
  "sourceRef" | "postBackToChannel" | "description" | "causeCategories"
> & {
  description?: string;
  causeCategories?: readonly string[];
};

export async function createComposedIssue(
  input: ComposedIssueInput,
  signal: AbortSignal,
  chat?: ChatCopyOptions,
) {
  const normalized: CreateFeedbackInput = {
    ...input,
    description: input.description ?? "",
    causeCategories: input.causeCategories ?? [],
    milestoneId: input.milestoneId === undefined ? undefined : input.milestoneId || null,
  };
  if (!chat) return createFeedback(normalized, signal);
  const { source, copyText, copyFiles, postBack } = chat;
  const files = copyFiles ? await copyChatFiles(source, signal) : [];
  const description = [normalized.description, copyText && source.draft.description].filter(Boolean).join("\n\n");
  return createFeedback({
    ...normalized,
    sourceRef: source.sourceRef,
    postBackToChannel: postBack,
    description: description || files.map(({ id }) => `![附件](orf-pending-attachment:${id})`).join("\n"),
    attachments: [...normalized.attachments ?? [], ...files],
  }, signal);
}
