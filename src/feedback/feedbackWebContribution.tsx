import { chatMessageTargetPath } from "@orf/contracts/domain/chatNavigation";
import {
  canCreateTeamFeedback,
  isFeedbackPath,
} from "@orf/feedback-module/contracts";
export {
  useIssueCommandContext,
  type IssueCommandActionId,
  type IssueCommandContextValue,
} from "@orf/feedback-module/web";
import {
  createFeedbackWebContribution,
  type FeedbackCommentDraft,
  type FeedbackCommentDraftMode,
  type FeedbackCommentMentionUser,
  type FeedbackImagePreview,
  type FeedbackWebAttachment,
  type FeedbackWebHost,
  type FeedbackWebUser,
} from "@orf/feedback-module/web";
import type { AnyChatReferenceCardRegistration } from "../features/chat/chatReferenceCardProvider";
import { useMemo, type FormEvent, type ReactNode } from "react";
import { ImagePreviewDialog, type ImagePreview } from "../components/ImagePreviewDialog";
import { Dialog } from "../components/primitives/Dialog";
import { Popover } from "../components/primitives/Popover";
import { Sheet } from "../components/primitives/Sheet";
import { SelectMenu } from "../components/SelectMenu";
import { ProjectMark } from "../features/projects/ProjectGlyphs";
import { UserAvatar } from "../components/UserAvatar";
import { hasPermission } from "../config/permissions";
import {
  CommentBodyText,
  CommentComposer,
  CommentDraftFields,
  CommentInlineEditor,
  commentDraftFromStoredBody,
  emptyCommentDraft,
  serializeCommentDraft,
  type CommentMentionUser,
} from "../features/comments/CommentPanel";
import { RelatedResourcesPanel } from "../features/drive/RelatedResourcesPanel";
import { validOrfRichTextDraftAttachments, type OrfRichTextDraft } from "../features/rich-text/orfRichTextDraft";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";
import { useCommentActions } from "../features/comments/useCommentActions";
import { useAuthSession, useDirectory, useRealtimeInvalidations, useUiFeedbackActions } from "../state/OrfProvider";
import type { CommentAttachment } from "../types/orf";
import { feedbackChatReferenceCardRegistration } from "./feedbackChatReferenceCardProvider";
import { getFeedbackReferences } from "./feedbackWebClient";

const feedbackWebHost: FeedbackWebHost = {
  getFeedbackReferences,
  chatMessageTargetPath,
  components: {
    CommentBodyText: FeedbackCommentBodyText,
    CommentComposer: FeedbackCommentComposer,
    CommentDraftFields: FeedbackCommentDraftFields,
    CommentInlineEditor: FeedbackCommentInlineEditor,
    Dialog,
    ImagePreviewDialog,
    Popover,
    ProjectMark,
    RelatedResourcesPanel,
    SelectMenu,
    Sheet,
    UserAvatar,
  },
  commentDraft: {
    empty: emptyCommentDraft,
    fromStoredBody: commentDraftFromStoredBody,
    serialize: serializeCommentDraft,
    validPendingAttachmentIds(draft: FeedbackCommentDraft) {
      return validOrfRichTextDraftAttachments(draft as OrfRichTextDraft)
        .flatMap((attachment) => attachment.kind === "pending" ? [attachment.pendingAttachmentId] : []);
    },
  },
  useMembers: () => useDirectory().members,
  useSession() {
    const { currentUser, permissionRules } = useAuthSession();
    const { notify } = useUiFeedbackActions();
    const { projects, projectsLoaded } = useDirectory();
    const { readModelInvalidations } = useRealtimeInvalidations();
    const feedbackChanges = useMemo(() => {
      const events = readModelInvalidations.filter(event => event.models.includes("feedback"));
      return {
        feedbackInvalidationKey: readModelInvalidationKey(events, "feedback"),
        feedbackDetailChanges: events.map(({ id, target }) => ({
          id, targetId: target?.type === "feedback" ? target.id : undefined,
        })),
      };
    }, [readModelInvalidations]);
    const { addComment, loadCommentMentionableUsers, updateCommentMessage, uploadCommentAttachment } = useCommentActions({ notify });

    return {
      addComment,
      canManageAllComments: hasPermission(currentUser, permissionRules, "comment.manage"),
      currentUser: currentUser as FeedbackWebUser | null,
      projects,
      projectsLoaded,
      ...feedbackChanges,
      loadCommentMentionableUsers: async (input) => loadCommentMentionableUsers(input) as Promise<FeedbackWebUser[]>,
      notify,
      updateCommentMessage,
      uploadCommentAttachment,
    };
  },
};

let feedbackHostCssPromise: Promise<unknown> | null = null;

function loadFeedbackHostCss() {
  feedbackHostCssPromise ??= import("../styles/pages/feedback.css");
  return feedbackHostCssPromise;
}

const baseFeedbackWebContribution = createFeedbackWebContribution(feedbackWebHost);

export const feedbackWebContribution = {
  ...baseFeedbackWebContribution,
  canCreate: canCreateTeamFeedback,
  matchesPath: isFeedbackPath,
  pageBackgroundScene: "page_feedback_background" as const,
  preload: loadFeedbackHostCss,
  routes: baseFeedbackWebContribution.routes.map((route) => {
    const InnerPage = route.Page;
    function FeedbackStyledRoute() {
      void loadFeedbackHostCss();
      return <InnerPage />;
    }
    return {
      ...route,
      Page: FeedbackStyledRoute,
    };
  }),
  chatReferenceCards: [feedbackChatReferenceCardRegistration],
} satisfies ReturnType<typeof createFeedbackWebContribution> & {
  readonly canCreate: typeof canCreateTeamFeedback;
  readonly chatReferenceCards: readonly AnyChatReferenceCardRegistration[];
  readonly matchesPath: (pathname: string) => boolean;
  readonly pageBackgroundScene: "page_feedback_background";
};

function FeedbackCommentBodyText({
  attachments,
  body,
  mentionUsersById,
  onOpenImage,
}: {
  attachments?: FeedbackWebAttachment[];
  body: string;
  mentionUsersById: Map<string, FeedbackCommentMentionUser>;
  onOpenImage: (preview: FeedbackImagePreview) => void;
}) {
  return (
    <CommentBodyText
      attachments={feedbackAttachmentsForHost(attachments ?? [])}
      body={body}
      mentionUsersById={feedbackMentionUsersByIdForHost(mentionUsersById)}
      onOpenImage={(preview) => onOpenImage(feedbackImagePreviewForModule(preview))}
    />
  );
}

function FeedbackCommentComposer({
  allowEmptySubmit,
  currentMember,
  currentUserAvatarUrl,
  currentUserId,
  draft,
  footerActions,
  mentionableUsers,
  mode,
  onCancelMode,
  onDraftChange,
  onSubmit,
  onUploadAttachment,
  submitLabel,
}: {
  allowEmptySubmit?: boolean;
  currentMember: string;
  currentUserAvatarUrl?: string | null;
  currentUserId: string;
  draft: FeedbackCommentDraft;
  footerActions?: ReactNode;
  mentionableUsers: FeedbackCommentMentionUser[];
  mode: FeedbackCommentDraftMode;
  onCancelMode: () => void;
  onDraftChange: (draft: FeedbackCommentDraft) => void;
  onSubmit: (event: FormEvent) => void;
  onUploadAttachment: (file: File) => Promise<{ markdown: string; previewUrl?: string | null } | null>;
  submitLabel?: string;
}) {
  return (
    <CommentComposer
      allowEmptySubmit={allowEmptySubmit}
      currentMember={currentMember}
      currentUserAvatarUrl={currentUserAvatarUrl}
      currentUserId={currentUserId}
      draft={draft as OrfRichTextDraft}
      footerActions={footerActions}
      mentionableUsers={feedbackMentionUsersForHost(mentionableUsers)}
      mode={mode}
      onCancelMode={onCancelMode}
      onDraftChange={(nextDraft) => onDraftChange(nextDraft)}
      onSubmit={onSubmit}
      onUploadAttachment={onUploadAttachment}
      submitLabel={submitLabel}
    />
  );
}

function FeedbackCommentDraftFields({
  autoGrow,
  currentUserId,
  draft,
  idleHint,
  mentionableUsers,
  onDraftChange,
  onUploadAttachment,
  placeholder = "添加评论...",
  showSubmitButton,
  submitLabel = "发送评论",
  submitOnEnter,
}: {
  autoGrow?: boolean;
  currentUserId: string;
  draft: FeedbackCommentDraft;
  idleHint?: string;
  mentionableUsers: FeedbackCommentMentionUser[];
  onDraftChange: (draft: FeedbackCommentDraft) => void;
  onUploadAttachment: (file: File) => Promise<{ markdown: string; previewUrl?: string | null } | null>;
  placeholder?: string;
  showSubmitButton?: boolean;
  submitLabel?: string;
  submitOnEnter?: boolean;
}) {
  return (
    <CommentDraftFields
      autoGrow={autoGrow}
      currentUserId={currentUserId}
      draft={draft as OrfRichTextDraft}
      idleHint={idleHint}
      mentionableUsers={feedbackMentionUsersForHost(mentionableUsers)}
      onDraftChange={(nextDraft) => onDraftChange(nextDraft)}
      onUploadAttachment={onUploadAttachment}
      placeholder={placeholder}
      showSubmitButton={showSubmitButton}
      submitLabel={submitLabel}
      submitOnEnter={submitOnEnter}
    />
  );
}

function FeedbackCommentInlineEditor({
  currentUserId,
  draft,
  mentionableUsers,
  onCancel,
  onDraftChange,
  onSubmit,
  onUploadAttachment,
}: {
  currentUserId: string;
  draft: FeedbackCommentDraft;
  mentionableUsers: FeedbackCommentMentionUser[];
  onCancel: () => void;
  onDraftChange: (draft: FeedbackCommentDraft) => void;
  onSubmit: (event: FormEvent) => void;
  onUploadAttachment: (file: File) => Promise<{ markdown: string; previewUrl?: string | null } | null>;
}) {
  return (
    <CommentInlineEditor
      currentUserId={currentUserId}
      draft={draft as OrfRichTextDraft}
      mentionableUsers={feedbackMentionUsersForHost(mentionableUsers)}
      onCancel={onCancel}
      onDraftChange={(nextDraft) => onDraftChange(nextDraft)}
      onSubmit={onSubmit}
      onUploadAttachment={onUploadAttachment}
    />
  );
}

function feedbackAttachmentsForHost(attachments: readonly FeedbackWebAttachment[]): CommentAttachment[] {
  return attachments.map((attachment) => ({
    contentUrl: attachment.contentUrl,
    downloadUrl: attachment.downloadUrl,
    fileName: attachment.fileName,
    fileSize: attachment.fileSize,
    id: attachment.id,
    mimeType: attachment.mimeType,
    previewKind: attachment.previewKind,
    previewUrl: attachment.previewUrl,
  }));
}

function feedbackMentionUsersForHost(users: readonly FeedbackCommentMentionUser[]): CommentMentionUser[] {
  return users.map((user) => ({
    avatarUrl: user.avatarUrl ?? null,
    email: user.email ?? "",
    id: user.id,
    name: user.name,
    role: user.role,
    status: user.status,
  }));
}

function feedbackMentionUsersByIdForHost(usersById: ReadonlyMap<string, FeedbackCommentMentionUser>) {
  return new Map(feedbackMentionUsersForHost([...usersById.values()]).map((user) => [user.id, user]));
}

function feedbackImagePreviewForModule(preview: ImagePreview): FeedbackImagePreview {
  return {
    alt: preview.alt,
    copySourceUrl: preview.copySourceUrl ?? undefined,
    downloadFileName: preview.downloadFileName ?? undefined,
    downloadUrl: preview.downloadUrl ?? preview.src,
    label: preview.label,
    mimeType: preview.mimeType ?? undefined,
    src: preview.src,
  };
}
