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
  type FeedbackWebHost,
} from "@orf/feedback-module/web";
import type { AnyChatReferenceCardRegistration } from "../features/chat/chatReferenceCardProvider";
import { lazy, useMemo } from "react";
import { ImagePreviewDialog } from "../components/ImagePreviewDialog";
import { Dialog } from "../components/primitives/Dialog";
import { Popover } from "../components/primitives/Popover";
import { Sheet } from "../components/primitives/Sheet";
import { SelectMenu } from "../components/SelectMenu";
import { ProjectMark } from "../features/projects/ProjectGlyphs";
import { UserAvatar } from "../components/UserAvatar";
import { hasPermission } from "../config/permissions";
import { CommentBodyText } from "../features/comments/CommentPanel";
import { RelatedResourcesPanel } from "../features/drive/RelatedResourcesPanel";
import { readModelInvalidationKey } from "../features/realtime/readModelInvalidations";
import { useCommentActions } from "../features/comments/useCommentActions";
import { useAuthSession, useDirectory, useRealtimeInvalidations, useUiFeedbackActions } from "../state/OrfProvider";
import { feedbackChatReferenceCardRegistration } from "./feedbackChatReferenceCardProvider";
import { getFeedbackReferences } from "./feedbackWebClient";

const feedbackWebHost: FeedbackWebHost = {
  getFeedbackReferences,
  chatMessageTargetPath,
  components: {
    CommentBodyText,
    CommentEditor: lazy(() => import("../features/comments/CommentEditor")),
    RichTextEditor: lazy(async () => ({ default: (await import("../features/rich-text/RichTextEditor")).RichTextEditor })),
    Dialog,
    ImagePreviewDialog,
    Popover,
    ProjectMark,
    RelatedResourcesPanel,
    SelectMenu,
    Sheet,
    UserAvatar,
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
      currentUser,
      projects,
      projectsLoaded,
      ...feedbackChanges,
      loadCommentMentionableUsers,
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
