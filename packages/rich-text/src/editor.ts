import type { Node } from "prosemirror-model";
import type { ReactNode, Ref } from "react";

export type EditorImagePreview = {
  alt: string;
  label: string;
  src: string;
  downloadUrl: string;
  mimeType: string;
  width?: number | null;
  height?: number | null;
};

export type MentionMember = { userId: string; name: string; email?: string | null };
export type EditorMentions = {
  candidates: readonly MentionMember[];
  usersById: ReadonlyMap<string, Pick<MentionMember, "name" | "email">>;
};
export type AttachmentResource = {
  fileName: string;
  mimeType: string;
  url: string;
  width?: number | null;
  height?: number | null;
};
export type EditorAttachments = {
  resources: ReadonlyMap<string, AttachmentResource>;
  // A local-file owner may keep the pending identity until form submission.
  onUploadAttachment?: (file: File, clientId: string, progress: (fraction: number) => void) =>
    Promise<{ kind: "attached"; id: string } | { kind: "pending" }>;
  // Resolve when the custom preview closes.
  onPreviewImage?: (image: EditorImagePreview) => Promise<void>;
};

export type RichTextEditorActions = {
  focus(): void;
  clear(): void;
  insertMarkdown(markdown: string): void;
  replaceDocument(doc: Node): void;
  pickFiles(): void;
  releaseAttachments(ids: ReadonlySet<string>): void;
};

export type RichTextEditorProps = {
  /** Read once per session. Key the editor by the document being edited. */
  initialDocument: Node;
  initialClickCoords?: { clientX: number; clientY: number };
  editable?: boolean;
  placeholder?: string;
  autoGrow?: boolean;
  autoFocus?: boolean;
  mentions?: EditorMentions;
  attachments?: EditorAttachments;
  onDocumentChange: (doc: Node, markdown: string) => void;
  onLeave?: () => void;
  onSubmitRequest?: () => void;
  onCancelRequest?: () => void;
  actionsRef?: Ref<RichTextEditorActions>;
  footer?: ReactNode;
};
