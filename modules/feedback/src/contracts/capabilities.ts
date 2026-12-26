import type { FeedbackTransitionType } from "./index";
export {
  isActiveFeedbackHuman as canCreateTeamFeedback,
  isActiveFeedbackHuman as canImportExportTeamFeedback,
} from "./membership";

export function feedbackTransitionAllowsReassignment(type: FeedbackTransitionType) {
  return type === "accept_triage" || type === "start" || type === "reopen";
}

export function isPersonalHandoff(adopted: boolean, creator: string, actor: string, assignee: string | null) {
  return !adopted && assignee !== null && (assignee !== creator || assignee !== actor);
}
