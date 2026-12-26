import type { FeedbackTransitionType } from "./index";
export {
  isActiveFeedbackHuman as canCreateTeamFeedback,
  isActiveFeedbackHuman as canImportExportTeamFeedback,
} from "./membership";

export function feedbackTransitionAllowsReassignment(type: FeedbackTransitionType) {
  return type === "start" || type === "reopen";
}
