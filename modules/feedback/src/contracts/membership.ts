import type { FeedbackWebUser, FeedbackWebUserSummary } from "./readModel";

export function isActiveFeedbackHuman<T extends { readonly status: string; readonly authLinked?: boolean }>(
  user: T | null | undefined,
): user is T & { status: "active"; authLinked: true } {
  return user?.status === "active" && user.authLinked === true;
}

export function feedbackAssigneeOptionsFromUsers(users: readonly FeedbackWebUser[]): FeedbackWebUserSummary[] {
  return users.filter(isActiveFeedbackHuman).map(({ avatarUrl, id, name }) => ({
    avatarUrl: avatarUrl ?? null,
    id,
    name,
  }));
}
