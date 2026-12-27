import { isActiveFeedbackHuman, type FeedbackActorSnapshot, type FeedbackEntitySnapshot } from "../contracts";

type VerificationIssue = Pick<FeedbackEntitySnapshot, "teamId" | "stage" | "createdByUserId" | "assigneeUserId" | "verificationSubmittedBy">;

export function feedbackVerificationRole(issue: VerificationIssue, actor: FeedbackActorSnapshot) {
  if (issue.stage !== "pending_verification" || !isActiveFeedbackHuman(actor) ||
      actor.teamId !== issue.teamId || actor.id === issue.assigneeUserId || actor.id === issue.verificationSubmittedBy) return null;
  if (actor.id === issue.createdByUserId) return "reporter";
  return actor.role === "admin" ? "admin_takeover" : null;
}

// Review routing affects notifications and personal queues only.
export function feedbackVerificationRecipients(issue: VerificationIssue, members: readonly FeedbackActorSnapshot[]) {
  const admins: string[] = [];
  for (const member of members) {
    const role = feedbackVerificationRole(issue, member);
    if (role === "reporter") return [member.id];
    if (role === "admin_takeover") admins.push(member.id);
  }
  return admins;
}
