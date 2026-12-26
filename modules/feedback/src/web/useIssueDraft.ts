import { useEffect, useRef, useState } from "react";
import { replaceOrfAttachmentMarkdownTokens } from "@orf/rich-text/tokens";
import { getFeedbackAttachmentSettings } from "./api";
import { useFeedbackWebHost, type FeedbackCommentDraft } from "./runtime";

type PendingAttachment = { id: string; file: File; previewUrl: string };

/** A pending upload belongs to a draft. Only tokens still present in the editor are sent. */
export function useIssueDraft(initialBody: string) {
  const { commentDraft } = useFeedbackWebHost();
  const [draft, setDraft] = useState<FeedbackCommentDraft>(() => commentDraft.fromStoredBody(initialBody, new Map()));
  const pending = useRef(new Map<string, PendingAttachment>());
  const maxBytes = useRef<number | null>(null);
  const attachments = commentDraft.validPendingAttachmentIds(draft)
    .filter((id, index, ids) => ids.indexOf(id) === index)
    .flatMap((id) => pending.current.get(id) ?? []);

  function releaseFiles() {
    for (const file of pending.current.values()) URL.revokeObjectURL(file.previewUrl);
    pending.current.clear();
  }

  useEffect(() => {
    let active = true;
    void getFeedbackAttachmentSettings().then((settings) => {
      if (active) maxBytes.current = settings.attachmentMaxBytes;
    }).catch(() => {
      // The upload endpoint enforces the limit even if this optional early check is unavailable.
    });
    return () => {
      active = false;
      releaseFiles();
    };
  }, []);

  async function upload(file: File) {
    if (maxBytes.current !== null && attachments.reduce((sum, item) => sum + item.file.size, file.size) > maxBytes.current) {
      throw new Error("附件总大小超过系统限制，请减少附件后重试");
    }
    const id = `pending-${Date.now()}-${pending.current.size}`;
    const previewUrl = URL.createObjectURL(file);
    pending.current.set(id, { id, file, previewUrl });
    const name = file.name.replace(/[\[\]\r\n]/g, "_") || "附件";
    return { markdown: `![${name}](orf-pending-attachment:${id})`, previewUrl };
  }

  function reset(body = "") {
    releaseFiles();
    setDraft(commentDraft.fromStoredBody(body, new Map()));
  }

  function removeAttachment(id: string) {
    const body = replaceOrfAttachmentMarkdownTokens(commentDraft.serialize(draft), (ref, token) =>
      ref.kind === "pending" && ref.pendingAttachmentId === id ? "" : token);
    setDraft(commentDraft.fromStoredBody(body, new Map()));
  }

  return { draft, setDraft, body: commentDraft.serialize(draft), attachments, upload, removeAttachment, reset };
}
