import { createElement, useEffect, type ComponentType } from "react";
import type {
  OrfWebModuleCommandSearch,
  OrfWebModuleContribution,
} from "@orf/module-protocol";
import { isActiveFeedbackHuman } from "../contracts/membership";
import { matchPath, Navigate, useLocation, useNavigate, useSearchParams } from "react-router-dom";
import {
  feedbackCreateBasePath,
  feedbackDetailPathTemplate,
  feedbackLabelsPath,
  feedbackRootPath,
  issuesRootPath,
} from "../contracts/links";
import { FeedbackWebHostProvider, type FeedbackWebHost } from "../web/runtime";
import { IssueComposer } from "../web/IssueComposer";
import { IssueCommandResult, IssueStageGlyph } from "../web/IssueGlyphs";
import { IssueInbox } from "../web/IssueInbox";
import { personalViews, resolveIssueView, viewNames } from "../web/model/workbench";
import { IssueWorkbench } from "../web/IssueWorkbench";
import { openIssueComposer } from "../web/compose";
import { fieldShortcuts, issueShortcut } from "../web/shortcuts";
import { IssueDetailPanel } from "../web/IssueDetailPanel";
import { FeedbackLabelsPage } from "../web/pages/FeedbackLabelsPage";
import type { FeedbackWebUser } from "../contracts";

type FeedbackWebCommandUser = Pick<FeedbackWebUser, "role" | "status" | "authLinked">;

interface FeedbackWebContribution extends OrfWebModuleContribution<FeedbackWebCommandUser> {
  readonly id: "feedback";
  readonly personalViews: ReadonlyArray<{ key: string; label: string }>;
  readonly personalView: (search: URLSearchParams) => string;
  readonly IssueComposer: ComponentType;
  readonly IssueStageGlyph: typeof IssueStageGlyph;
  readonly ProjectIssues: ComponentType<{ projectId: string }>;
  readonly openIssueComposer: typeof openIssueComposer;
  readonly fieldShortcuts: typeof fieldShortcuts;
  readonly issueShortcut: typeof issueShortcut;
  readonly navigation: { readonly label: "问题"; readonly path: typeof feedbackRootPath };
  readonly commands: readonly OrfWebModuleCommandSearch<FeedbackWebCommandUser>[];
  readonly actions: { readonly createPath: typeof feedbackCreateBasePath };
}

function CreateFromLink() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  useEffect(() => {
    // Wait for the shell composer to subscribe, including on a direct page load.
    const frame = requestAnimationFrame(() => {
      const projectId = params.get("project") ?? undefined;
      openIssueComposer({ projectId });
      navigate(projectId ? `/issues?project=${encodeURIComponent(projectId)}` : "/issues", { replace: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [navigate, params]);
  return null;
}

function RedirectToIssues() {
  const { search, hash } = useLocation();
  return createElement(Navigate, { to: `${issuesRootPath}${search}${hash}`, replace: true });
}

const feedbackPages = [
  { id: "personal.inbox", path: "/inbox", title: "收件箱", Page: IssueInbox },
  { id: "issues.mine", path: "/my-issues", title: "我的工作", Page: IssueWorkbench },
  { id: "issues.triage", path: "/triage", title: "待分诊", Page: IssueWorkbench },
  { id: "issues.inbox", path: issuesRootPath, title: "全部问题", Page: IssueWorkbench },
  { id: "feedback.inbox", path: feedbackRootPath, title: "问题", Page: RedirectToIssues },
  ...[
    { id: "create", path: feedbackCreateBasePath, title: "新建问题", Page: CreateFromLink },
    { id: "labels", path: feedbackLabelsPath, title: "问题 / 标签", Page: FeedbackLabelsPage },
    { id: "detail", path: feedbackDetailPathTemplate, title: "问题 / 详情", Page: IssueDetailPanel },
  ].flatMap((page) => [
    { ...page, id: `feedback.${page.id}` },
    { ...page, id: `issues.${page.id}`, path: page.path.replace(feedbackRootPath, issuesRootPath).replace(":feedbackId", ":idOrKey") },
  ]),
];

const feedbackWebContribution: Omit<FeedbackWebContribution, "routes" | "IssueComposer" | "ProjectIssues" | "commands"> = {
  id: "feedback",
  openIssueComposer, issueShortcut, fieldShortcuts, IssueStageGlyph,
  personalViews: personalViews.map((key) => ({ key, label: viewNames[key] })),
  personalView: (search) => resolveIssueView(search, personalViews),
  navigation: {
    label: "问题",
    path: feedbackRootPath,
  },
  actions: {
    createPath: feedbackCreateBasePath,
  },
  breadcrumb(pathname: string) {
    const page = feedbackPages.find(({ path }) => matchPath(path, pathname));
    if (!page) return null;
    return page.title;
  },
};

let feedbackWebStyleLoaded = false;

function loadFeedbackWebStyle() {
  if (feedbackWebStyleLoaded || typeof document === "undefined") {
    return;
  }
  feedbackWebStyleLoaded = true;
  void import("../web/feedback.css");
  void import("../web/issueComposer.css");
  void import("../web/issueWorkbench.css");
  void import("../web/issueFilters.css");
  void import("../web/issueExternalLinks.css");
}

export function createFeedbackWebContribution(host: FeedbackWebHost): FeedbackWebContribution {
  loadFeedbackWebStyle();

  const withHost = (Page: ComponentType): ComponentType => function FeedbackHostedPage() {
    return createElement(FeedbackWebHostProvider, { host, children: createElement(Page) });
  };

  return {
    ...feedbackWebContribution,
    commands: [
      {
        minQueryLength: 2,
        canSearch({ currentUser }) {
          return isActiveFeedbackHuman(currentUser);
        },
        async search(query, options) {
          const feedback = await host.getFeedbackReferences({
            limit: options.limit,
            query,
            signal: options.signal,
          });
          return feedback.map((item) => ({
            label: `${item.issueKey}  ${item.title}`,
            path: `/issues/${item.issueKey}`,
            searchText: `${item.issueKey} ${item.id} ${item.title}`,
            type: "问题", serverMatch: true,
            content: createElement(IssueCommandResult, { item, host }),
          }));
        },
      },
    ],
    IssueComposer: withHost(IssueComposer),
    ProjectIssues: ({ projectId }) => createElement(FeedbackWebHostProvider, { host, children: createElement(IssueWorkbench, { projectId }) }),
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
export {
  useIssueCommandContext,
  type IssueCommandActionId,
  type IssueCommandContextValue,
} from "../web/model/issueCommandContext";
export type {
  FeedbackWebAttachment,
  FeedbackWebUser,
} from "../contracts";
