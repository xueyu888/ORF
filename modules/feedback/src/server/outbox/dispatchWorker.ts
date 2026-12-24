import { feedbackServerPollIntervalMs } from "../polling";
import type { FeedbackNotificationPort } from "./protocol";
import {
  publishPendingFeedbackNotificationDispatches,
  type FeedbackNotificationDispatchDatabase,
} from "./dispatchStore";

type FeedbackNotificationDispatchLog = {
  warn(input: unknown, message?: string): void;
};

export function startFeedbackNotificationDispatchWorker(input: {
  readonly database: FeedbackNotificationDispatchDatabase;
  readonly log?: FeedbackNotificationDispatchLog;
  readonly pollIntervalMs?: number;
  readonly publishNotification: FeedbackNotificationPort;
}) {
  let stopped = false;
  let running = false;
  const pollIntervalMs = feedbackServerPollIntervalMs({
    configuredPollIntervalMs: input.pollIntervalMs,
    defaultPollIntervalMs: 30_000,
  });

  const sweep = async () => {
    if (stopped || running) return;
    running = true;
    try {
      await publishPendingFeedbackNotificationDispatches(input.database, input.publishNotification);
    } catch (error) {
      input.log?.warn({ error }, "ORF feedback notification dispatch worker failed");
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => {
    void sweep();
  }, pollIntervalMs);
  void sweep();

  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
