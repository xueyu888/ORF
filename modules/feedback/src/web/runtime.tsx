import type { RichTextEditorProps } from "@orf/rich-text/editor";
import { createContext, useContext, type ComponentType, type ReactNode, type RefObject } from "react";
import type {
  FeedbackReferenceSummary,
  FeedbackWebAttachment,
  FeedbackWebProject,
  FeedbackWebUser,
} from "../contracts";

export type FeedbackImagePreview = {
  alt: string;
  copySourceUrl?: string;
  downloadFileName?: string;
  downloadUrl: string;
  label: string;
  mimeType?: string | null;
  src: string;
};

export type FeedbackWebSession = {
  canManageAllComments: boolean;
  currentUser: FeedbackWebUser | null;
  feedbackInvalidationKey: string;
  feedbackDetailChanges: readonly { id: string; targetId?: string }[];
  projects: readonly FeedbackWebProject[];
  projectsLoaded: boolean;
  notify: (message: string, action?: { label: string; run: () => void }) => void;
  addComment(input: {
    body: string;
    parentMessageId?: string;
    replyToAuthor?: string;
    replyToMessageId?: string;
    targetId: string;
    targetTitle: string;
    targetType: "feedback";
  }): Promise<boolean>;
  loadCommentMentionableUsers(input: { targetId: string; targetType: "feedback" }): Promise<FeedbackWebUser[]>;
  updateCommentMessage(threadId: string, messageId: string, body: string, expectedBody?: string): Promise<boolean>;
  uploadCommentAttachment(input: { file: File; targetId: string; targetType: "feedback" }): Promise<{
    attachment: FeedbackWebAttachment;
    markdown: string;
  } | null>;
};

type FeedbackOverlayProps = {
  children: ReactNode;
  open: boolean;
  onClose: () => void;
};

type FeedbackSelectProps<Value extends string> = {
  disabled?: boolean;
  onChange: (value: Value) => void;
  options: Array<{ value: Value; label: string }>;
  searchable?: boolean;
  value: Value;
};

export type FeedbackWebHost = {
  getFeedbackReferences(input?: {
    ids?: readonly string[];
    limit?: number;
    query?: string;
    signal?: AbortSignal;
  }): Promise<FeedbackReferenceSummary[]>;
  chatMessageTargetPath: (target: { channelId: string; messageId: string; threadRootMessageId?: string | null }) => string;
  components: {
    ProjectMark: ComponentType<{ id: string; size?: number }>;
    CommentBodyText: ComponentType<{
      attachments: FeedbackWebAttachment[];
      onToggleTaskItem?: (taskIndex: number) => void;
      body: string;
      mentionUsersById: ReadonlyMap<string, FeedbackWebUser>;
      onOpenImage: (preview: FeedbackImagePreview) => void;
    }>;
    RichTextEditor: ComponentType<RichTextEditorProps>;
    CommentEditor: ComponentType<{
      initialBody?: string;
      attachments?: readonly FeedbackWebAttachment[];
      mentionableUsers?: readonly FeedbackWebUser[];
      currentUserId: string;
      placeholder: string;
      submitLabel: string;
      onBodyChange?: (body: string) => void;
      onCancel?: () => void;
      onSubmit: (body: string, expectedBody: string) => Promise<boolean>;
      onSuccess?: () => void;
      onUploadAttachment: (file: File) => Promise<FeedbackWebAttachment | null>;
    }>;
    Dialog: ComponentType<FeedbackOverlayProps & {
      bodyClassName?: string;
      closeOnBackdropClick?: boolean;
      footer?: ReactNode;
      size: "lg";
      subtitle: string;
      title: string;
    }>;
    Popover: ComponentType<FeedbackOverlayProps & {
      align: "end" | "start";
      point?: { x: number; y: number };
      maxHeight?: number;
      anchorRef: RefObject<HTMLElement | null>;
      className: string;
      minWidth?: number;
      role: "menu";
    }>;
    SelectMenu: <Value extends string>(props: FeedbackSelectProps<Value> & { ariaLabel: string }) => ReactNode;
    Sheet: ComponentType<FeedbackOverlayProps & {
      ariaLabel: string;
      closeLabel: string;
      headerActions: ReactNode;
      initialFocus: "first" | "panel";
      side: "bottom";
      title: string;
    }>;
    ImagePreviewDialog: ComponentType<{
      navigation?: {
        canGoNext: boolean;
        canGoPrevious: boolean;
        counterLabel: string;
        onGoNext: () => void;
        onGoPrevious: () => void;
      };
      onClose: () => void;
      preview: FeedbackImagePreview;
    }>;
    RelatedResourcesPanel: ComponentType<{
      canEdit: boolean;
      contextId: string;
      contextType: "feedback";
      notify: (message: string) => void;
    }>;
    UserAvatar: ComponentType<{
      avatarUrl?: string | null;
      className?: string;
      frame?: boolean;
      name: string;
    }>;
  };
  useMembers(): readonly Pick<FeedbackWebUser, "id" | "name" | "avatarUrl">[];
  useSession(): FeedbackWebSession;
};

const FeedbackWebHostContext = createContext<FeedbackWebHost | null>(null);

export function FeedbackWebHostProvider({ children, host }: { children: ReactNode; host: FeedbackWebHost }) {
  return <FeedbackWebHostContext.Provider value={host}>{children}</FeedbackWebHostContext.Provider>;
}

export function useFeedbackWebHost() {
  const host = useContext(FeedbackWebHostContext);
  if (!host) {
    throw new Error("Feedback web host is not configured");
  }
  return host;
}
