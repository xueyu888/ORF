import { pgEnum } from "drizzle-orm/pg-core";

export const workStatusEnum = pgEnum("work_status", ["On Track", "At Risk", "Blocked", "Draft"]);
export const taskStatusEnum = pgEnum("task_status", ["Backlog", "Todo", "In Progress", "In Review", "Done"]);
export const priorityEnum = pgEnum("priority", ["Low", "Medium", "High", "Critical"]);
export const metricDirectionEnum = pgEnum("metric_direction", ["increase", "decrease"]);
export const uncertaintyLevelEnum = pgEnum("uncertainty_level", ["简易", "入门", "进阶", "破局", "渡劫", "飞升"]);
export const evidenceTypeEnum = pgEnum("evidence_type", ["Eval run", "Log sample", "User report", "Dashboard snapshot", "Incident report"]);
export const teamRoleEnum = pgEnum("team_role", ["admin", "member", "readonly", "supervisor"]);
export const commentTargetTypeEnum = pgEnum("comment_target_type", ["objective", "result", "task", "subtask", "feedback", "workLog"]);
export const commentStatusEnum = pgEnum("comment_status", ["open", "resolved"]);
export const chatChannelTypeEnum = pgEnum("chat_channel_type", ["public", "private", "direct"]);
export const chatMemberRoleEnum = pgEnum("chat_member_role", ["owner", "admin", "member"]);
export const driveNodeTypeEnum = pgEnum("drive_node_type", ["folder", "file"]);
export const drivePreviewKindEnum = pgEnum("drive_file_preview_kind", ["download", "docx", "image", "markdown", "pdf", "text"]);
export const driveNodeEventActionEnum = pgEnum("drive_node_event_action", [
  "folder_created",
  "file_uploaded",
  "file_version_uploaded",
  "file_version_restored",
  "node_deleted",
  "node_restored",
  "context_linked",
  "context_unlinked",
  "chat_linked",
  "chat_unlinked",
]);
export const driveContextTypeEnum = pgEnum("drive_context_type", [
  "project",
  "objective",
  "result",
  "task",
  "feedback",
  "workLog",
  "chatChannel",
  "chatMessage",
  "chatThread",
]);
export const notificationStreamEnum = pgEnum("notification_stream", ["personalNotification", "teamAnnouncement"]);
