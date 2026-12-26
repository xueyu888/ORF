import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  OrfRichTextEditor,
  type OrfRichTextAttachmentInsert,
  type OrfRichTextAttachmentUploadResult,
  type OrfRichTextEditorProps,
  type OrfRichTextMentionInsert,
} from "./OrfRichTextEditor";
import {
  type OrfRichTextDraft,
  insertOrfRichTextDraftAttachment,
  insertOrfRichTextDraftMention,
  orfRichTextDraftAttachmentText,
  orfRichTextDraftMentionText,
  reconcileOrfRichTextDraftText,
} from "./orfRichTextDraft";
import type { OrfTextChange } from "./orfRichTextEditorModel";

type PassthroughEditorProps = Omit<
  OrfRichTextEditorProps,
  | "actionsRef"
  | "formatAttachmentText"
  | "formatMentionText"
  | "mentionPlainTextUserIds"
  | "referenceRanges"
  | "onAttachmentInsert"
  | "onChange"
  | "onMentionInsert"
  | "value"
>;

export type OrfRichTextDraftEditorProps = PassthroughEditorProps & {
  draft: OrfRichTextDraft;
  mentionPlainTextUserIds?: ReadonlySet<string>;
  onDraftChange: (draft: OrfRichTextDraft) => void;
};

export function OrfRichTextDraftEditor({
  draft,
  mentionPlainTextUserIds,
  onDraftChange,
  ...editorProps
}: OrfRichTextDraftEditorProps) {
  const draftRef = useRef(draft);
  const passThroughPlainTextMentions = useMemo(() => mentionPlainTextUserIds ?? new Set<string>(), [mentionPlainTextUserIds]);

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  const emitDraft = useCallback((nextDraft: OrfRichTextDraft) => {
    draftRef.current = nextDraft;
    onDraftChange(nextDraft);
  }, [onDraftChange]);

  const handleEditorTextChange = useCallback((nextText: string, changes: readonly OrfTextChange[]) => {
    emitDraft(reconcileOrfRichTextDraftText(draftRef.current, nextText, changes));
  }, [emitDraft]);

  const handleMentionInsert = useCallback((insert: OrfRichTextMentionInsert) => {
    if (passThroughPlainTextMentions.has(insert.user.id)) return;
    const mentionText = orfRichTextDraftMentionText({ label: insert.label });
    const nextDraft = insertOrfRichTextDraftMention(draftRef.current, {
      end: insert.range.from + mentionText.length,
      label: insert.label,
      start: insert.range.from,
      userId: insert.user.id,
    });
    emitDraft(nextDraft);
  }, [emitDraft, passThroughPlainTextMentions]);

  const handleAttachmentInsert = useCallback((insert: OrfRichTextAttachmentInsert) => {
    const nextDraft = insertOrfRichTextDraftAttachment(draftRef.current, {
      ...insert.reference,
      end: insert.range.to,
      start: insert.range.from,
    });
    emitDraft(nextDraft);
  }, [emitDraft]);

  return (
    <OrfRichTextEditor
      {...editorProps}
      formatAttachmentText={(reference) => orfRichTextDraftAttachmentText(reference)}
      formatMentionText={(_user, label) => orfRichTextDraftMentionText({ label })}
      mentionPlainTextUserIds={passThroughPlainTextMentions}
      onAttachmentInsert={handleAttachmentInsert}
      onChange={handleEditorTextChange}
      onMentionInsert={handleMentionInsert}
      referenceRanges={[...draft.mentions, ...draft.attachments]}
      value={draft.text}
    />
  );
}

export type { OrfRichTextAttachmentUploadResult };
