import { z } from "zod";
import { feedbackVersionSchema } from "../../contracts";
import type { FeedbackWebHost } from "../runtime";

const descriptionDraft = z.object({
  initial: z.string(),
  version: feedbackVersionSchema,
  body: z.string(),
});

export type DescriptionDraft = z.infer<typeof descriptionDraft>;
export type DescriptionFile = { id: string; file: File };

export function createDescriptionDraft(
  codec: Pick<FeedbackWebHost["commentDraft"], "fromStoredBody" | "serialize">,
  description: string,
  version: number,
  body?: string,
): DescriptionDraft {
  const initial = codec.serialize(codec.fromStoredBody(description, new Map()));
  return { initial, version, body: body ?? initial };
}

// File handles can survive in-app navigation, but never go to localStorage.
const files = new Map<string, DescriptionFile[]>();

export function descriptionDraftKey(teamId: string, userId: string, issueId: string) {
  return `orf:issue-desc-draft:${teamId}:${userId}:${issueId}`;
}

export function readDescriptionDraft(key: string) {
  try {
    const draft = descriptionDraft.parse(JSON.parse(localStorage.getItem(key) ?? "null"));
    return { draft, attachments: files.get(key) ?? [] };
  } catch {
    return null;
  }
}

export function writeDescriptionDraft(key: string, draft: DescriptionDraft, attachments: DescriptionFile[]) {
  try {
    localStorage.setItem(key, JSON.stringify(draft));
    if (attachments.length) files.set(key, attachments.map(({ id, file }) => ({ id, file })));
    else files.delete(key);
    return true;
  } catch {
    return false;
  }
}

export function clearDescriptionDraft(key: string, draft: DescriptionDraft) {
  try {
    // A late receipt must not discard newer work in a second tab or a reopened issue.
    if (localStorage.getItem(key) === JSON.stringify(draft)) {
      localStorage.removeItem(key);
      files.delete(key);
    }
    return true;
  } catch {
    return false;
  }
}
