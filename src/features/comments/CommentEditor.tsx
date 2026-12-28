import { effectiveOrfAttachmentIds } from "@orf/rich-text";
import { decodeOrfMarkdownToDocument, isDocumentEmpty } from "@orf/rich-text/document";
import type { AttachmentResource, RichTextEditorActions } from "@orf/rich-text/editor";
import { Paperclip, Send, X } from "lucide-react";
import type { Node } from "prosemirror-model";
import { useEffect, useMemo, useRef, useState } from "react";
import { IconButton } from "../../components/ui";
import { readCommentAttachmentMetadata } from "../../state/api/commentApi";
import type { CommentAttachment } from "../../types/orf";
import { RichTextEditor } from "../rich-text/RichTextEditor";

function loadComment(body: string) {
  try {
    return decodeOrfMarkdownToDocument(body);
  } catch (error) {
    if (error instanceof RangeError) return error;
    throw error;
  }
}

function canSubmit(doc: Node) {
  if (isDocumentEmpty(doc)) return false;
  let pending = false;
  doc.descendants(node => {
    if (node.attrs.kind === "pending") pending = true;
    return !pending;
  });
  return !pending;
}

function attachmentResource(attachment: CommentAttachment): AttachmentResource {
  const { fileName, mimeType, contentUrl, width, height } = attachment;
  return { fileName, mimeType, url: contentUrl, width, height };
}

export default function CommentEditor({
  initialBody = "",
  attachments = [],
  mentionableUsers,
  currentUserId,
  placeholder,
  submitLabel,
  onBodyChange,
  onCancel,
  onSuccess,
  onSubmit,
  onUploadAttachment,
}: {
  initialBody?: string;
  attachments?: readonly CommentAttachment[];
  mentionableUsers?: readonly { id: string; name: string; email?: string | null }[];
  currentUserId: string;
  placeholder: string;
  submitLabel: string;
  onBodyChange?: (body: string) => void;
  onCancel?: () => void;
  onSuccess?: () => void;
  onSubmit: (body: string, expectedBody: string) => Promise<boolean>;
  onUploadAttachment: (file: File) => Promise<CommentAttachment | null>;
}) {
  const actions = useRef<RichTextEditorActions>(null);
  const [initialDocument, setInitialDocument] = useState(() => loadComment(initialBody));
  // Preserve the exact server text even when the codec normalizes its spelling.
  const expectedBody = useRef(initialBody);
  const draft = useRef({ body: initialBody });
  const [ready, setReady] = useState(() => !(initialDocument instanceof RangeError) && canSubmit(initialDocument));
  const [sending, setSending] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [resources, setResources] = useState(() => new Map(attachments.map(file => [file.id, attachmentResource(file)])));
  // Restored discussion drafts contain IDs, never stored download URLs.
  useEffect(() => {
    if (initialDocument instanceof RangeError) return;
    const controller = new AbortController();
    const seen = new Set(attachments.map(file => file.id));
    initialDocument.descendants(node => {
      if (node.attrs.kind !== "attached" || seen.has(node.attrs.id)) return;
      const { id, alt } = node.attrs;
      seen.add(id);
      void readCommentAttachmentMetadata(id, controller.signal).then(metadata => {
        if (!controller.signal.aborted) setResources(current => new Map(current).set(id, { fileName: alt, ...metadata }));
      }).catch(() => { /* The node displays 附件不可用 until it has a resource. */ });
    });
    return () => controller.abort();
  }, [initialDocument]);
  const mentions = useMemo(() => mentionableUsers && ({
    candidates: mentionableUsers.filter(user => user.id !== currentUserId)
      .map(({ id, name, email }) => ({ userId: id, name, email })),
    usersById: new Map(mentionableUsers.map(user => [user.id, user])),
  }), [currentUserId, mentionableUsers]);

  const disabled = !ready || sending;
  async function submit() {
    if (disabled) return;
    const submitted = draft.current;
    setSending(true);
    try {
      if (!await onSubmit(submitted.body, expectedBody.current) || !actions.current) return;
      expectedBody.current = submitted.body;
      if (submitted !== draft.current) {
        if (!onCancel) {
          const ids = effectiveOrfAttachmentIds(submitted.body);
          if (ids.size) actions.current.releaseAttachments(ids);
        }
        return;
      }
      if (!onCancel) {
        // Start a new document with its own undo history and upload identities.
        draft.current = { body: "" };
        setInitialDocument(decodeOrfMarkdownToDocument(""));
        setResources(new Map());
        setReady(false);
        setGeneration(value => value + 1);
      }
      onSuccess?.();
    } finally {
      setSending(false);
    }
  }

  const cancel = onCancel && <IconButton icon={X} label="取消编辑" size="sm" type="button" onClick={onCancel} />;
  if (initialDocument instanceof RangeError) return <div role="alert">无法编辑评论，{initialDocument.message}{cancel}</div>;

  return (
    <form
      className={onCancel ? "orf-comment-inline-editor" : "orf-comment-editor"}
      onSubmit={event => { event.preventDefault(); void submit(); }}
    >
      <RichTextEditor
        key={generation}
        actionsRef={actions}
        initialDocument={initialDocument}
        autoFocus={Boolean(onCancel)}
        autoGrow={false}
        placeholder={placeholder}
        mentions={mentions}
        attachments={{
          resources,
          async onUploadAttachment(file) {
            const uploaded = await onUploadAttachment(file);
            if (!uploaded) throw new Error("附件上传失败，请删除后重新上传");
            setResources(current => new Map(current).set(uploaded.id, attachmentResource(uploaded)));
            return { kind: "attached", id: uploaded.id };
          },
        }}
        onDocumentChange={(doc, body) => {
          draft.current = { body };
          setReady(canSubmit(doc));
          onBodyChange?.(body);
        }}
        onSubmitRequest={() => void submit()}
        onCancelRequest={onCancel}
        footer={
          <div className="orf-comment-editor-actions">
            <IconButton icon={Paperclip} label="添加附件" size="sm" type="button" onClick={() => actions.current?.pickFiles()} />
            {cancel}
            <IconButton
              className="orf-comment-send-button"
              type="submit"
              icon={Send}
              label={sending ? "发送中…" : submitLabel}
              size="sm"
              variant="primary"
              disabled={disabled}
            />
          </div>
        }
      />
    </form>
  );
}
