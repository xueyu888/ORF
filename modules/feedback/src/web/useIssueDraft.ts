import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AttachmentResource, EditorAttachments, RichTextEditorActions, RichTextEditorProps } from "@orf/rich-text/editor";
import type { FeedbackWebAttachment, FeedbackWebUser } from "../contracts";
import { getFeedbackAttachmentSettings } from "./api";
import type { DescriptionFile } from "./model/descriptionDraft";
import type { IssueDocument } from "./model/issueDocument";

const noAttachments: FeedbackWebAttachment[] = [];

/** Keep files while undo is possible. Only identities in the current document go into a submission. */
export function useIssueDraft(
  initial: IssueDocument,
  users: readonly (Pick<FeedbackWebUser, "id" | "name" | "email"> & { status?: FeedbackWebUser["status"] })[],
  attached = noAttachments,
  restored: DescriptionFile[] = [],
) {
  const actionsRef = useRef<RichTextEditorActions>(null);
  const [snapshot, setSnapshot] = useState(initial);
  const [files, setFiles] = useState(() => new Map(restored.map(({ id, file }) => [id, file])));
  const previews = useRef(new Map<string, AttachmentResource>());
  const [local, setLocal] = useState(previews.current);
  const [maxBytes, setMaxBytes] = useState<number>();

  useEffect(() => {
    void getFeedbackAttachmentSettings().then(settings => setMaxBytes(settings.attachmentMaxBytes)).catch(() => {
      // The upload endpoint enforces the limit even if this optional early check is unavailable.
    });
  }, []);

  useLayoutEffect(() => () => {
    previews.current.forEach(resource => URL.revokeObjectURL(resource.url));
    previews.current.clear();
  }, []);

  useLayoutEffect(() => {
    const resources = previews.current;
    for (const [id, file] of files) {
      if (!resources.has(id)) resources.set(id, {
        fileName: file.name, mimeType: file.type, url: URL.createObjectURL(file),
      });
    }
    for (const [id, resource] of resources) {
      if (!files.has(id)) {
        URL.revokeObjectURL(resource.url);
        resources.delete(id);
      }
    }
    setLocal(new Map(resources));
  }, [files]);

  const attachments = useMemo<EditorAttachments>(() => {
    const resources = new Map(local);
    for (const { id, fileName, mimeType, contentUrl } of attached) {
      resources.set(id, { fileName, mimeType, url: contentUrl });
    }
    return {
      resources,
      async onUploadAttachment(file, clientId) {
        setFiles(current => new Map(current).set(clientId, file));
        return { kind: "pending" };
      },
    };
  }, [attached, local]);
  const mentions = useMemo(() => ({
    candidates: users.filter(user => !user.status || user.status === "active").map(({ id, name, email }) => ({ userId: id, name, email })),
    usersById: new Map(users.map(user => [user.id, user])),
  }), [users]);
  const pending = new Set<string>();
  snapshot.doc?.descendants(node => {
    if (node.attrs.kind === "pending") pending.add(node.attrs.id);
  });
  const active: DescriptionFile[] = [];
  const missing = new Set<string>();
  for (const id of pending) {
    const file = files.get(id);
    if (file) active.push({ id, file });
    else missing.add(id);
  }
  const fileError = missing.size ? `${missing.size} 个附件需要重新选择`
    : maxBytes !== undefined && active.reduce((sum, item) => sum + item.file.size, 0) > maxBytes
      ? "附件总大小超过系统限制，请减少附件后重试" : null;

  const onDocumentChange: RichTextEditorProps["onDocumentChange"] = (doc, body) => setSnapshot({ doc, body });
  function reset(next: IssueDocument) {
    setFiles(new Map());
    setSnapshot(next);
  }

  return {
    ...snapshot, actionsRef, attachments: active, missing, fileError, reset,
    props: { actionsRef, attachments, mentions, onDocumentChange },
  };
}
