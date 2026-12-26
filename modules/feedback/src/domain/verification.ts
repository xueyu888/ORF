import { isActiveFeedbackHuman, type FeedbackActorSnapshot, type FeedbackEntitySnapshot } from "../contracts";

type VerificationIssue = Pick<FeedbackEntitySnapshot, "teamId" | "stage" | "createdByUserId" | "assigneeUserId" | "verificationSubmittedBy">;

export function feedbackVerificationRole(issue: VerificationIssue, actor: FeedbackActorSnapshot) {
  if (issue.stage !== "pending_verification" || !isActiveFeedbackHuman(actor) ||
      actor.teamId !== issue.teamId || actor.id === issue.assigneeUserId || actor.id === issue.verificationSubmittedBy) return null;
  if (actor.id === issue.createdByUserId) return "reporter";
  return actor.role === "admin" ? "admin_takeover" : null;
}

// A takeover is possible with a reason, but only becomes an outstanding duty without an independent reporter.
export function feedbackVerificationRecipients(issue: VerificationIssue, members: readonly FeedbackActorSnapshot[]) {
  const admins: string[] = [];
  for (const member of members) {
    const role = feedbackVerificationRole(issue, member);
    if (role === "reporter") return [member.id];
    if (role === "admin_takeover") admins.push(member.id);
  }
  return admins;
}
