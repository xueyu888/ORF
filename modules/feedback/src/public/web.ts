import { createElement, type ComponentType } from "react";
import type {
  OrfWebModuleCommandSearch,
  OrfWebModuleContribution,
} from "@orf/module-protocol";
import { isActiveFeedbackHuman } from "../contracts/membership";
import { matchPath } from "react-router-dom";
import {
  feedbackCreateBasePath,
  feedbackDetailPathTemplate,
  feedbackIssuePath,
  feedbackLabelsPath,
  feedbackRootPath,
  issuesRootPath,
} from "../contracts/links";
import { FeedbackWebHostProvider, type FeedbackWebHost } from "../web/runtime";
import { getFeedbackReferences } from "../web/api";
import { FeedbackCreatePage } from "../web/pages/FeedbackCreatePage";
import { FeedbackInboxPage } from "../web/pages/FeedbackInboxPage";
import { FeedbackIssuePage } from "../web/pages/FeedbackIssuePage";
import { FeedbackLabelsPage } from "../web/pages/FeedbackLabelsPage";
import type { FeedbackWebUser } from "../web/types";

type FeedbackWebCommandUser = Pick<FeedbackWebUser, "role" | "status" | "authLinked">;

interface FeedbackWebContribution extends OrfWebModuleContribution<FeedbackWebCommandUser> {
  readonly id: "feedback";
  readonly navigation: { readonly label: "反馈"; readonly path: typeof feedbackRootPath };
  readonly commands: readonly OrfWebModuleCommandSearch<FeedbackWebCommandUser>[];
  readonly actions: { readonly createPath: typeof feedbackCreateBasePath };
}

const feedbackPages = [
  { id: "inbox", path: feedbackRootPath, title: "反馈", Page: FeedbackInboxPage },
  { id: "create", path: feedbackCreateBasePath, title: "新建反馈", Page: FeedbackCreatePage },
  { id: "labels", path: feedbackLabelsPath, title: "标签", Page: FeedbackLabelsPage },
  { id: "detail", path: feedbackDetailPathTemplate, title: "详情", Page: FeedbackIssuePage },
].flatMap((page) => [
  { ...page, id: `feedback.${page.id}` },
  {
    ...page,
    id: `issues.${page.id}`,
    path: page.path.replace(feedbackRootPath, issuesRootPath).replace(":feedbackId", ":idOrKey"),
  },
]);

const feedbackWebContribution: Omit<FeedbackWebContribution, "routes"> = {
  id: "feedback",
  navigation: {
    label: "反馈",
    path: feedbackRootPath,
  },
  commands: [
    {
      minQueryLength: 2,
      canSearch({ currentUser }) {
        return isActiveFeedbackHuman(currentUser);
      },
      async search(query, options) {
        const feedback = await getFeedbackReferences({
          limit: options.limit,
          query,
          signal: options.signal,
        });
        return feedback.map((item) => ({
          label: item.title,
          path: feedbackIssuePath(item.id),
          searchText: `${item.id} ${item.title}`,
          type: "Feedback",
        }));
      },
    },
  ],
  actions: {
    createPath: feedbackCreateBasePath,
  },
  breadcrumb(pathname: string) {
    const page = feedbackPages.find(({ path }) => matchPath(path, pathname));
    if (!page) return null;
    return page.title === "反馈" ? page.title : `反馈 / ${page.title}`;
  },
  async preload() {
    return undefined;
  },
};

let feedbackWebStyleLoaded = false;

function loadFeedbackWebStyle() {
  if (feedbackWebStyleLoaded || typeof document === "undefined") {
    return;
  }
  feedbackWebStyleLoaded = true;
  void import("../web/feedback.css");
}

export function createFeedbackWebContribution(host: FeedbackWebHost): FeedbackWebContribution {
  loadFeedbackWebStyle();

  const withHost = (Page: ComponentType): ComponentType => function FeedbackHostedPage() {
    return createElement(FeedbackWebHostProvider, { host, children: createElement(Page) });
  };

  return {
    ...feedbackWebContribution,
    routes: feedbackPages.map((page) => ({
      ...page,
      routePath: page.path.slice(1),
      Page: withHost(page.Page),
    })),
  };
}
export type {
  FeedbackCommentDraft,
  FeedbackCommentDraftMode,
  FeedbackCommentMentionUser,
  FeedbackImagePreview,
  FeedbackWebHost,
} from "../web/runtime";
export type {
  FeedbackWebAttachment,
  FeedbackWebUser,
} from "../web/types";
