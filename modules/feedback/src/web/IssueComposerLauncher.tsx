import { lazy, Suspense, useEffect, useLayoutEffect, useState } from "react";
import { useLocation, useMatch } from "react-router-dom";
import { canCreateTeamFeedback, feedbackIssueListStateForQueryValue, parseFeedbackIssueListQuery, resolveIssueTerms } from "../contracts";
import { onIssueComposerOpen, type IssueComposerInput } from "./compose";
import { composerFields, feedbackCreateDraftStorageKey } from "./model/createDraftStorage";
import { feedbackIssueListUrlStateFromSearchParams } from "./model/issueListViewState";
import { useFeedbackWebHost, type FeedbackWebSession } from "./runtime";

const ComposerForm = lazy(() => import("./IssueComposer"));
const myIssuesPersonalViews = new Set(["assigned", "verification", "my_created", "my_subscribed"]);

function isAssignedMyIssuesView(pathname: string, search: string) {
  if (pathname !== "/my-issues") return false;
  const params = new URLSearchParams(search);
  const requested = feedbackIssueListStateForQueryValue(params.get("view") ?? params.get("state") ?? "");
  return !requested || requested === "assigned" || !myIssuesPersonalViews.has(requested);
}

function projectMilestone(search: string, project: FeedbackWebSession["projects"][number]) {
  const filters = feedbackIssueListUrlStateFromSearchParams(new URLSearchParams(search));
  const { terms } = resolveIssueTerms(filters, parseFeedbackIssueListQuery(filters.query), { projects: [project], users: [] });
  const milestones = terms.filter(term => term.field === "milestoneId");
  const included = milestones.filter(term => !term.negated);
  if (included.length !== 1 || included[0].matches.length !== 1) return;
  const [id] = included[0].matches;
  if (id && !milestones.some(term => term.negated && term.matches.includes(id))
    && project.milestones?.some(item => item.id === id && !item.archivedAt)) return id;
}

export type ComposerContext = {
  input: IssueComposerInput;
  defaults: IssueComposerInput;
};

function resolveComposerInput(
  input: IssueComposerInput,
  { pathname, search }: Pick<Location, "pathname" | "search">,
  routeProjectId: string | undefined,
  projects: FeedbackWebSession["projects"],
  userId: string,
): ComposerContext {
  const defaults: IssueComposerInput = { stage: pathname === "/triage" ? "triage" : "open" };
  if (input.parent) {
    const { projectId, priority, assigneeUserId, ...explicit } = input;
    if (projectId !== undefined) defaults.projectId = projectId;
    if (priority !== undefined) defaults.priority = priority;
    if (assigneeUserId !== undefined) defaults.assigneeUserId = assigneeUserId;
    return { input: explicit, defaults };
  }
  if (!input.chatMessageId) {
    defaults.projectId = routeProjectId;
    if (isAssignedMyIssuesView(pathname, search)) defaults.assigneeUserId = userId;
    const project = routeProjectId && projects.find(item => item.id === routeProjectId);
    if (project && (input.projectId === undefined || input.projectId === project.id)) {
      defaults.milestoneId = projectMilestone(search, project);
    }
  }
  return { input, defaults };
}

export function IssueComposer() {
  const session = useFeedbackWebHost().useSession();
  const { currentUser, notify, projects } = session;
  const { pathname, search } = useLocation();
  const projectId = useMatch("/projects/:projectId")?.params.projectId;
  const [active, setActive] = useState<ComposerContext & { userId: string; open: boolean } | null>(null);

  useLayoutEffect(() => onIssueComposerOpen((rawInput) => {
    if (!canCreateTeamFeedback(currentUser)) {
      notify("需要启用中的团队成员身份才能新建问题");
      return;
    }
    const context = resolveComposerInput(rawInput, { pathname, search }, projectId, projects, currentUser.id);
    setActive({ ...context, userId: currentUser.id, open: true });
  }), [currentUser, notify, pathname, projectId, projects, search]);
  useEffect(() => { setActive((old) => old?.userId === currentUser?.id ? old : null); }, [currentUser?.id]);

  if (!active || !currentUser || currentUser.id !== active.userId) return null;
  const storageKey = feedbackCreateDraftStorageKey(currentUser.id, composerFields(active.input, active.defaults));
  return <Suspense fallback={null}><ComposerForm key={storageKey} session={session} input={active.input} defaults={active.defaults} storageKey={storageKey} open={active.open}
    onClose={(preserve) => setActive(preserve ? { ...active, open: false } : null)}
    onContinue={(input) => setActive({ ...active, input })} /></Suspense>;
}
