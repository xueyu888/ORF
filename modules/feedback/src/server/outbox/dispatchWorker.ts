import { feedbackServerPollIntervalMs } from "../polling";
import type { FeedbackNotificationPort } from "./protocol";
import {
  FEEDBACK_NOTIFICATION_DRAIN_CAP,
  publishPendingFeedbackNotificationDispatches,
  registerFeedbackNotificationDispatchWakeHandler,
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
  let wakeAgain = false;
  let continuationTimer: ReturnType<typeof setTimeout> | null = null;
  const pollIntervalMs = feedbackServerPollIntervalMs({
    configuredPollIntervalMs: input.pollIntervalMs,
    defaultPollIntervalMs: 30_000,
  });

  const scheduleContinuation = () => {
    if (stopped || continuationTimer) return;
    continuationTimer = setTimeout(() => {
      continuationTimer = null;
      void sweep();
    }, 25);
    continuationTimer.unref?.();
  };

  const sweep = async () => {
    if (stopped) return;
    if (running) {
      wakeAgain = true;
      return;
    }
    running = true;
    let processed = 0;
    try {
      const result = await publishPendingFeedbackNotificationDispatches(input.database, input.publishNotification);
      processed = result.processed;
    } catch (error) {
      input.log?.warn({ error }, "ORF feedback notification dispatch worker failed");
    } finally {
      running = false;
      if (!stopped) {
        if (wakeAgain) {
          wakeAgain = false;
          void sweep();
        } else if (processed >= FEEDBACK_NOTIFICATION_DRAIN_CAP) {
          scheduleContinuation();
        }
      }
    }
  };

  const unregisterWake = registerFeedbackNotificationDispatchWakeHandler(() => {
    void sweep();
  });

  const timer = setInterval(() => {
    void sweep();
  }, pollIntervalMs);
  void sweep();

  return () => {
    stopped = true;
    unregisterWake();
    clearInterval(timer);
    if (continuationTimer) {
      clearTimeout(continuationTimer);
      continuationTimer = null;
    }
  };
}
