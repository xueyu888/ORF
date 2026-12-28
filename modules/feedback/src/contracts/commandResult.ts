import type { FeedbackStage } from "./index";
import type { SubIssueStats } from "./readModel";

export type FeedbackEditReceipt = {
  changed: boolean;
  version: number;
  stage: FeedbackStage;
  startDate: string | null;
  closedAt: string | null;
  movedToTriage?: true;
  subIssueStats?: SubIssueStats;
};

type FeedbackCommandFailure =
  | { status: "notFound" }
  | { status: "invalid"; code?: "MILESTONE_CLEAR_CONFIRMATION_REQUIRED"; message?: string }
  | { status: "invalidAssignee" }
  | { status: "invalidProject" }
  | { status: "conflict" }
  | { status: "forbidden"; invalidState?: string };

export type FeedbackEditResult = ({ status: "ok" } & FeedbackEditReceipt) | FeedbackCommandFailure;
export type FeedbackCommandResult =
  | ({ status: "ok"; changed: boolean } & Partial<FeedbackEditReceipt>)
  | FeedbackCommandFailure;

export type FeedbackBulkSuccess = { id: string; ok: true } & FeedbackEditReceipt;
export type FeedbackBulkFailure = {
  id: string;
  ok: false;
  code: FeedbackCommandFailure["status"] | "invalidState" | "internalError";
  message: string;
};
export type FeedbackBulkResult = {
  results: (FeedbackBulkSuccess | FeedbackBulkFailure)[];
  succeeded: FeedbackBulkSuccess[];
  failed: FeedbackBulkFailure[];
};
