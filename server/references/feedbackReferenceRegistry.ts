import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { ReferenceProvider } from "@orf/module-protocol";
import type { IssueReferenceQueries } from "@orf/feedback-module/contracts";

export type FeedbackReferenceProviderDatabase = Pick<NodePgDatabase<any>, "select">;
export type FeedbackReferenceProvider = ReferenceProvider<FeedbackReferenceProviderDatabase> & IssueReferenceQueries;

let feedbackReferenceProvider: FeedbackReferenceProvider | null = null;

export function registerFeedbackReferenceProvider(provider: FeedbackReferenceProvider) {
  if (provider.protocolVersion !== 1) {
    throw new Error("Unsupported feedback reference provider protocol.");
  }
  if (feedbackReferenceProvider) {
    throw new Error("Feedback reference provider already registered.");
  }
  feedbackReferenceProvider = provider;
}

export function requireFeedbackReferenceProvider() {
  if (!feedbackReferenceProvider) {
    throw new Error("Feedback reference provider is not registered.");
  }
  return feedbackReferenceProvider;
}
