import type {
  BountySource,
  ChallengeApplication,
  Objective,
  OrfState,
  OrfUser,
  PermissionRule,
  Result,
  Task,
} from "../../types/orf";
import type { PermissionKey } from "../../config/permissions";
export type { ReportsPageData } from "../reportsLeaderboard";
export { createDefaultOrfReadModelRules, defaultOrfReadModelRules } from "./orfStateDefaults";

export type LegacyCommandTargets = {
  objectives: Pick<Objective, "id" | "title" | "cycle" | "description" | "whyItMatters" | "boundary" | "successDefinition" |
    "status" | "flowStatus" | "challengers" | "assignedChallengers">[];
  results: Pick<Result, "id" | "objectiveId" | "title" | "detail" | "definer" | "unit" | "reviewCadence" | "status">[];
  tasks: (Pick<Task, "id" | "linkedObjectiveId" | "title" | "description" | "assignee" | "priority" | "status" | "tags"> & {
    checklist: Pick<Task["checklist"][number], "id" | "label">[];
  })[];
};

export type TaskManagementData = Pick<
  OrfState,
  | "objectives"
  | "results"
  | "tasks"
  | "evidence"
  | "comments"
  | "objectiveLoot"
  | "objectiveTrialReviews"
  | "objectiveAcceptanceReviews"
  | "objectiveAlignmentRequests"
  | "objectiveSettlementEvents"
  | "pointLedger"
  | "projects"
  | "userProfiles"
> & {
  pendingChallengeApplications: PendingChallengeApplication[];
};

export type PendingChallengeApplication = {
  application: ChallengeApplication;
  objective: Objective;
  results: Result[];
};

export type CurrentUserAccessData = {
  user: OrfUser;
  permissionRules: PermissionRule[];
  permissions: PermissionKey[];
  capabilities: Record<PermissionKey, boolean>;
};

export type BountyHallItem = {
  applications: ChallengeApplication[];
  approvedApplicants: string[];
  assignedChallengers: string[];
  challengers: string[];
  objectiveBasePoints: number;
  deadline: string;
  definer: string;
  hasCurrentApplication: boolean;
  isCurrentChallenger: boolean;
  isRecruitment: boolean;
  objective: Objective;
  pendingApplications: ChallengeApplication[];
  result: Result | null;
  results: Result[];
  source: BountySource;
};

export type BountyHallData = {
  publicItems: BountyHallItem[];
  recruitmentItems: BountyHallItem[];
  availableItems: BountyHallItem[];
  objectiveOptions: Objective[];
  contribution: { points: number };
};

export type MyChallengesScope = "mine" | "all";
