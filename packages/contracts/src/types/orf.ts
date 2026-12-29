import type { PermissionKey } from "../config/permissions";
import type { AttachmentPreviewKind } from "../domain/attachmentPreviewKind";
import type { ChatIntegrationProvider } from "../domain/chatIntegrationProvider";

export type CoreNotificationKind =
  | "registration.requested"
  | "comment.reply.created"
  | "comment.thread.status.changed"
  | "comment.mention.created"
  | "chat.reaction.created"
  | "data.sync.conflict"
  | "worklog.submitted"
  | "worklog.reminder"
  | "testd.mr.gate-result";
export type NotificationKind = string;
export type NotificationTargetType = "objective" | "objectiveLoot" | "comment" | "feedback" | "workLog" | "dataSync" | "chatMessage" | "testdResult" | "user";
export type NotificationStream = "personalNotification" | "teamAnnouncement";
export type NotificationDeliveryClass = "direct" | "mandatory" | "ordinary";
export type NotificationReceiptAttentionLevel = "action_required" | "normal";
export type ChatSystemKind = NotificationStream;
export type ChatMessageSource = "user" | "system";
export type WorkLogReminderStatus = "active" | "resolved";
export type UserRole = "admin" | "member";
export type UserStatus = "pending" | "active" | "rejected" | "disabled";
export type ChatChannelType = "public" | "private" | "direct";
export type ChatMemberRole = "owner" | "admin" | "member";
export type ChatPresenceState = "active" | "idle" | "recent" | "offline";
export type ClientPresenceSource = "android" | "browser" | "desktop" | "unknown";
export type ClientSystemIdleState = "active" | "idle" | "locked" | "unknown";
export type DriveNodeType = "folder" | "file";
export type DrivePreviewKind = "download" | "docx" | "image" | "markdown" | "pdf" | "text";
export type DrivePreviewStatus = "failed" | "ready" | "unavailable";
export type DriveNodeEventAction =
  | "folder_created"
  | "file_uploaded"
  | "file_version_uploaded"
  | "file_version_restored"
  | "node_deleted"
  | "node_restored"
  | "context_linked"
  | "context_unlinked"
  | "chat_linked"
  | "chat_unlinked";
export const activeDriveContextTypes = ["project", "feedback", "workLog", "chatChannel", "chatMessage", "chatThread"] as const;
export type DriveContextType = typeof activeDriveContextTypes[number];

export function driveContextTypeLabel(type: DriveContextType) {
  if (type === "project") return "项目";
  if (type === "feedback") return "反馈";
  if (type === "workLog") return "工作日志";
  if (type === "chatMessage") return "聊天消息";
  if (type === "chatThread") return "聊天话题";
  return "群聊";
}

export type DriveSearchScope = "active" | "trash";
export type DriveSearchContextFilter = "all" | DriveContextType;
export type DriveSearchSource = "all" | "manual" | "chat" | "project" | "feedback" | "workLog";
export type DriveSearchStatus = "active" | "all" | "trash";
export type DriveSearchUpdatedRange = "all" | "7d" | "30d";
export type DriveSearchType = "all" | "file" | "folder";

export interface OrfUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  authLinked?: boolean;
  lastOnlineAt?: string | null;
  avatarUrl?: string | null;
}

export interface OrfUserDisplayProfile {
  id: string;
  name: string;
  avatarUrl?: string | null;
}

export interface DirectoryMember extends OrfUserDisplayProfile {
  authLinked: boolean;
}

export interface PermissionRule {
  role: UserRole;
  permissions: PermissionKey[];
}

export interface CurrentUserAccessData {
  user: OrfUser;
  permissionRules: PermissionRule[];
  permissions: PermissionKey[];
  capabilities: Record<PermissionKey, boolean>;
}

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  recipientUserId: string;
  attentionLevel: NotificationReceiptAttentionLevel;
  actorUserId?: string | null;
  actorName: string;
  actorAvatarUrl?: string | null;
  title: string;
  body: string;
  deliveryClass: NotificationDeliveryClass;
  stream: NotificationStream;
  targetType: NotificationTargetType;
  targetId: string;
  targetHref: string;
  recipientReasons: string[];
  replyTargetType?: CommentTargetType | null;
  replyTargetId?: string | null;
  readAt?: string | null;
  createdAt: string;
  metadata: Record<string, string>;
}

export interface WorkLogReminderState {
  id: string;
  status: WorkLogReminderStatus;
  windowStartDate: string;
  windowEndDate: string;
  requiredDates: string[];
  missingDates: string[];
  lastRemindedAt?: string | null;
  nextRemindAt?: string | null;
  snoozeCount: number;
  resolvedAt?: string | null;
  updatedAt: string;
  shouldRemindNow: boolean;
}

export interface ChatMessageSystemMetadata {
  actorName?: string;
  actorUserId?: string | null;
  kind?: NotificationKind;
  metadata?: Record<string, string>;
  notificationAttentionLevel?: NotificationReceiptAttentionLevel;
  notificationDeliveryClass?: NotificationDeliveryClass;
  notificationEventId?: string;
  notificationRecipientReasons?: string[];
  reference?: Record<string, unknown> | null;
  referenceNamespace?: string | null;
  recipientUserId?: string | null;
  replyTargetId?: string | null;
  replyTargetType?: CommentTargetType | null;
  stream?: NotificationStream;
  targetHref?: string;
  targetId?: string;
  targetTitle?: string;
  targetType?: NotificationTargetType;
  title?: string;
}

export const SYSTEM_CONVERSATION_IDS = ["teamAnnouncements", "personalNotifications"] as const;
export type SystemConversationId = (typeof SYSTEM_CONVERSATION_IDS)[number];

export type SystemConversationDefinition = {
  description: string;
  id: SystemConversationId;
  stream: NotificationStream;
  title: string;
};

export const SYSTEM_CONVERSATION_DEFINITIONS: Record<SystemConversationId, SystemConversationDefinition> = {
  teamAnnouncements: {
    description: "全体可见的系统公告和公共事件",
    id: "teamAnnouncements",
    stream: "teamAnnouncement",
    title: "系统公告",
  },
  personalNotifications: {
    description: "只投递给你的系统通知和业务提醒",
    id: "personalNotifications",
    stream: "personalNotification",
    title: "我的系统通知",
  },
};

export function isSystemConversationId(value: string | undefined): value is SystemConversationId {
  return typeof value === "string" && (SYSTEM_CONVERSATION_IDS as readonly string[]).includes(value);
}

export interface OrfProject {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export const projectStatusValues = ["planned", "active", "paused", "completed", "canceled"] as const;
export const projectUpdateHealthValues = ["on_track", "at_risk", "off_track"] as const;

export interface ProjectMilestone {
  id: string;
  projectId: string;
  name: string;
  description: string;
  targetDate: string | null;
  sortOrder: number;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectGitLabRepositorySummary {
  instanceKey: string;
  gitlabProjectId: string;
  gitlabProjectPath: string;
  gitlabProjectUrl: string;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
  syncedCount?: number;
  pendingCount?: number;
  failedCount?: number;
  conflictCount?: number;
  failedNoteCount?: number;
}

export interface ProjectDetails extends OrfProject {
  summary: string;
  status: typeof projectStatusValues[number];
  leadUserId: string | null;
  targetDate: string | null;
  archivedAt: string | null;
  gitlabRepositories?: ProjectGitLabRepositorySummary[];
}

export type ProjectPatch = Partial<Pick<ProjectDetails, "name" | "summary" | "status" | "leadUserId" | "targetDate">> & {
  archived?: boolean;
};

export interface ProjectUpdate {
  id: string;
  projectId: string;
  authorUserId: string | null;
  health: typeof projectUpdateHealthValues[number];
  bodyMarkdown: string;
  createdAt: string;
  updatedAt: string;
}

export interface Drive {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  contentUrl: string;
  downloadUrl: string;
  previewKind: DrivePreviewKind;
  previewStatus?: DrivePreviewStatus;
  previewError?: string | null;
  previewUrl?: string;
  previewGeneratedAt?: string | null;
  width?: number | null;
  height?: number | null;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: string;
  latestVersionNumber?: number;
  versionCount?: number;
}

export interface DriveNode {
  id: string;
  parentId?: string | null;
  type: DriveNodeType;
  name: string;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: string;
  deletedAt?: string | null;
  updatedAt: string;
  file?: Drive;
  searchMeta?: DriveSearchMeta;
}

export interface DriveSearchContextSummary {
  contextId: string;
  contextTitle: string;
  contextType: DriveContextType;
  label?: string | null;
}

export interface DriveSearchMeta {
  contexts: DriveSearchContextSummary[];
  snippet?: string | null;
  sourceLabels: string[];
  status: "active" | "trash";
  uploadedById?: string | null;
  uploadedByName?: string | null;
  updatedAt: string;
}

export interface DriveFileVersion {
  id: string;
  fileId: string;
  versionNumber: number;
  fileName: string;
  mimeType: string;
  fileSize: number;
  previewKind: DrivePreviewKind;
  previewStatus?: DrivePreviewStatus;
  previewError?: string | null;
  previewGeneratedAt?: string | null;
  width?: number | null;
  height?: number | null;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: string;
}

export interface DriveNodeEvent {
  id: string;
  nodeId: string;
  actorUserId?: string | null;
  actorName?: string | null;
  action: DriveNodeEventAction;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface DriveContextLink {
  id: string;
  nodeId: string;
  contextType: DriveContextType;
  contextId: string;
  contextTitle: string;
  label?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: string;
}

export interface DriveNodeDetails {
  activity: DriveNodeEvent[];
  contextLinks: DriveContextLink[];
  node: DriveNode;
  path: DriveNode[];
  versions: DriveFileVersion[];
}

export interface ChatDriveLink {
  id: string;
  channelId: string;
  node: DriveNode;
  label?: string | null;
  isDefaultUploadTarget: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DriveBootstrap {
  children: DriveNode[];
  recentNodes?: DriveNode[];
  root: DriveNode;
  trashCount?: number;
  uploadMaxBytes: number;
}

export interface LegacyLedgerEntry {
  id: string;
  memberName: string;
  points: number;
  createdAt: string;
}

export type LegacyLedger = {
  entries: LegacyLedgerEntry[];
  totalPoints: number;
} & (
  | { scope: "self"; settlement?: never }
  | { scope: "team"; settlement: { count: number; totalPoints: number; correctionCount: number } }
);

export interface WorkLogEntry {
  id: string;
  authorUserId: string;
  authorNameSnapshot: string;
  workDate: string;
  issueId?: string | null;
  issueKeySnapshot?: string | null;
  issueTitleSnapshot?: string | null;
  objectiveId?: string | null;
  objectiveIdSnapshot?: string | null;
  objectiveTitleSnapshot?: string | null;
  categoryId?: string | null;
  categoryIdSnapshot?: string | null;
  categoryNameSnapshot?: string | null;
  bodyMarkdown: string;
  remainingEstimatePercent?: number | null;
  durationMinutes?: number | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkLogActivityItem extends WorkLogEntry {
  authorAvatarUrl?: string | null;
  authorCurrentName?: string | null;
}

export type IssueWorkLogSummary = Pick<WorkLogEntry,
  "id" | "authorUserId" | "authorNameSnapshot" | "workDate" | "durationMinutes" | "createdAt" | "updatedAt"
> & { bodyPreview: string };

export interface WorkLogCategoryOption {
  id: string;
  name: string;
  createdAt?: string;
  source: "builtIn" | "managed";
  updatedAt?: string;
}

export type WorkLogClassificationKind = "category" | "objective" | "uncategorized";
export type WorkLogClassificationSuggestionKind = Exclude<WorkLogClassificationKind, "objective"> | "newCategory";
export type WorkLogClassificationDecisionOperation = "create" | "update";

export interface WorkLogClassificationSuggestion {
  kind: WorkLogClassificationSuggestionKind;
  categoryId?: string | null;
  categoryName?: string | null;
  confidence: number;
  reason?: string | null;
}

export type WorkLogReportScope = "mine" | "team";

export interface WorkLogReportClassificationSummary {
  kind: WorkLogClassificationKind;
  objectiveId?: string | null;
  categoryId?: string | null;
  title: string;
  entryCount: number;
  latestRemainingEstimatePercent?: number | null;
  totalDurationMinutes?: number;
}

export interface WorkLogReportEntrySummary {
  id: string;
  classificationKind: WorkLogClassificationKind;
  objectiveId?: string | null;
  categoryId?: string | null;
  classificationTitle: string;
  bodyMarkdown: string;
  remainingEstimatePercent?: number | null;
  durationMinutes?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkLogReportDayCell {
  userId: string;
  date: string;
  entryCount: number;
  classificationCount: number;
  latestEntryAt?: string | null;
  latestRemainingEstimatePercent?: number | null;
  totalDurationMinutes: number;
  entries: WorkLogReportEntrySummary[];
  classifications: WorkLogReportClassificationSummary[];
}

export interface WorkLogReportUserRow {
  id: string;
  name: string;
  role: UserRole;
  avatarUrl?: string | null;
  totalEntries: number;
  activeDays: number;
  coveredClassificationCount: number;
  averageRemainingEstimatePercent?: number | null;
  totalDurationMinutes: number;
}

export interface WorkLogReportTotals {
  totalEntries: number;
  activeDays: number;
  usersWithEntries: number;
  coveredClassificationCount: number;
  averageRemainingEstimatePercent?: number | null;
  totalDurationMinutes: number;
}

export interface WorkLogReport {
  scope: WorkLogReportScope;
  from: string;
  to: string;
  users: WorkLogReportUserRow[];
  cells: WorkLogReportDayCell[];
  totals: WorkLogReportTotals;
}

export type CommentTargetType = "objective" | "result" | "task" | "subtask" | "feedback" | "workLog";
export type CommentStatus = "open" | "resolved";
export type CommentAttachmentPreviewKind = AttachmentPreviewKind;

export interface CommentAttachment {
  contentUrl: string;
  downloadUrl: string;
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  previewKind: CommentAttachmentPreviewKind;
  previewUrl?: string;
  width?: number;
  height?: number;
}

export interface CommentAttachmentUploadResult {
  attachment: CommentAttachment;
  markdown: string;
}

export interface CommentMessage {
  id: string;
  author: string;
  authorUserId?: string | null;
  authorAvatarUrl?: string | null;
  body: string;
  attachments: CommentAttachment[];
  createdAt: string;
  parentMessageId?: string;
  replyToMessageId?: string;
  replyToAuthor?: string;
}

export interface CommentThread {
  id: string;
  targetType: CommentTargetType;
  targetId: string;
  targetTitle: string;
  status: CommentStatus;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  messages: CommentMessage[];
}

export interface ChatUser {
  id: string;
  name: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  avatarUrl?: string | null;
  lastOnlineAt?: string | null;
  presence: {
    active: boolean;
    connected: boolean;
    lastActiveAt?: string | null;
    online: boolean;
    source?: ClientPresenceSource;
    state: ChatPresenceState;
  };
}

export interface UserPresenceActivityInput {
  clientId?: string;
  documentFocused?: boolean;
  documentVisible?: boolean;
  lastInteractionAt?: string | null;
  occurredAt?: string;
  source?: ClientPresenceSource;
  systemIdleSeconds?: number | null;
  systemIdleState?: ClientSystemIdleState;
  windowFocused?: boolean;
  windowMinimized?: boolean;
  windowVisible?: boolean;
}

export interface ChatChannelMember {
  userId: string;
  role: ChatMemberRole;
  favorite: boolean;
  muted: boolean;
  manuallyUnread: boolean;
  joinedAt: string;
  lastViewedAt?: string | null;
  lastReadAt?: string | null;
  lastReadOrderKey?: string | null;
  lastReadMessageId?: string | null;
}

export interface ChatUnreadAnchor {
  lastReadAt?: string | null;
  lastReadOrderKey?: string | null;
  lastReadMessageId?: string | null;
  manuallyUnread: boolean;
}

export interface ChatChannel {
  id: string;
  type: ChatChannelType;
  name?: string | null;
  integrationProvider?: ChatIntegrationProvider | null;
  systemKind?: ChatSystemKind | null;
  systemRecipientUserId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  displayName: string;
  purpose: string;
  header: string;
  createdBy?: string | null;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string | null;
  memberCount: number;
  members: ChatChannelMember[];
  unreadCount: number;
  mainMentionCount: number;
  mentionCount: number;
  threadMentionCount: number;
  threadReadAt?: string | null;
  threadUnreadCount: number;
  lastMessageAt?: string | null;
  lastMessagePreview?: string | null;
}

export type ProjectChatChannel = Pick<
  ChatChannel,
  "displayName" | "id" | "memberCount" | "projectId" | "projectName" | "type" | "updatedAt"
>;

export interface ChatReaction {
  emojiName: string;
  count: number;
  reactedByCurrentUser: boolean;
  userIds: string[];
}

export interface ChatMessageAcknowledgement {
  acknowledgedUserIds: string[];
  currentUserAcknowledged: boolean;
  currentUserPending: boolean;
  pendingUserIds: string[];
  recipientUserIds: string[];
  requestedAt: string;
  requestedByUserId: string;
}

export type ChatPollSelectionMode = "single" | "multiple";
export type ChatPollVisibility = "named" | "anonymous";

export interface ChatPollOption {
  id: string;
  label: string;
  position: number;
  voteCount: number;
}

export interface ChatPollParticipant {
  avatarUrl?: string | null;
  name: string;
  optionIds: string[];
  userId: string;
}

export interface ChatPoll {
  canClose: boolean;
  closedAt?: string | null;
  closedByUserId?: string | null;
  currentUserOptionIds: string[];
  options: ChatPollOption[];
  participantCount: number | null;
  participants: ChatPollParticipant[] | null;
  resultsVisible: boolean;
  selectionMode: ChatPollSelectionMode;
  visibility: ChatPollVisibility;
}

export interface ChatAttachment {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  contentUrl: string;
  previewKind: AttachmentPreviewKind;
  width?: number | null;
  height?: number | null;
  createdAt: string;
}

export interface ChatMessage {
  id: string;
  channelId: string;
  authorUserId: string;
  authorName: string;
  authorAvatarUrl?: string | null;
  source: ChatMessageSource;
  system?: ChatMessageSystemMetadata | null;
  body: string;
  rootMessageId?: string | null;
  parentMessageId?: string | null;
  createdAt: string;
  orderKey?: string;
  updatedAt: string;
  editedAt?: string | null;
  deletedAt?: string | null;
  deletedBy?: string | null;
  pinnedAt?: string | null;
  pinnedBy?: string | null;
  replyCount: number;
  lastReplyAt?: string | null;
  savedByCurrentUser: boolean;
  attachments: ChatAttachment[];
  reactions: ChatReaction[];
  acknowledgement?: ChatMessageAcknowledgement | null;
  poll?: ChatPoll | null;
}

export interface ChatThread {
  rootMessage: ChatMessage;
  replies: ChatMessage[];
  following: boolean;
}

export interface ChatThreadSummary {
  channel: ChatChannel;
  following: boolean;
  lastViewedAt?: string | null;
  rootMessage: ChatMessage;
  unreadCount: number;
}

export interface ChatSearchResult {
  channel: ChatChannel;
  message: ChatMessage;
}

export interface ChatMessagePageCursor {
  createdAt: string;
  messageId: string;
}

export interface ChatMessageContext {
  hasNewerMessages: boolean;
  hasOlderMessages: boolean;
  messages: ChatMessage[];
  nextBefore?: ChatMessagePageCursor | null;
  targetMessageId: string;
}

export type ChatUnreadTarget =
  | {
      kind: "main";
      context: ChatMessageContext;
    }
  | {
      kind: "threadMention";
      rootMessageId: string;
      targetMessageId: string;
    };

export interface ChatBootstrap {
  teamId: string;
  channels: ChatChannel[];
  settings: {
    attachmentMaxBytes: number;
    infrastructureMaxBytes: number;
  };
  users: ChatUser[];
  permissions: {
    canCreatePrivateChannel: boolean;
    canCreatePublicChannel: boolean;
    canManageAnyChannel: boolean;
    canManageAnyMembers: boolean;
    canRead: boolean;
    canWrite: boolean;
  };
}

export interface ChatUnreadSummary {
  actionableMessageUnreadCount: number;
  ackRequiredCount: number;
  directMessageUnreadCount: number;
  mainMentionCount: number;
  mentionCount: number;
  messageUnreadCount: number;
  nextTarget: ChatUnreadSummaryNextTarget | null;
  threadMentionCount: number;
  threadUnreadCount: number;
  totalUnreadCount: number;
  unreadChannelCount: number;
}

export type ChatUnreadTargetReason = "ack_required" | "direct" | "mention_me" | "mention_all" | "system" | "normal";

export interface ChatUnreadSummaryNextTarget {
  channelId: string;
  messageId: string;
  reason: ChatUnreadTargetReason;
  surface: "main" | "threadMention";
  targetPath: string;
  threadRootMessageId?: string | null;
}

export const legacyArchivePath = "/archive/legacy";

// Shared with PostgreSQL projections. A bare list remains a landing page.
export const legacyArchiveLinkPattern = /^\/(?:(?:reports|archive\/legacy|objectives|settlements?)(?:[/?#]|$)|(?:tasks|bounties)(?:\/?[?#].+|\/objectives\/))/u;
export const legacyNotificationKindPattern = /^(?:objective|challenge|settlement)\./u;
export const archivedTargets: ReadonlySet<string> = new Set(["objective", "objectiveLoot", "result", "task", "subtask"]);

export function isLegacyArchiveLink(href: string) {
  return legacyArchiveLinkPattern.test(href);
}

export type NotificationOrigin = {
  kind?: string;
  targetType?: string;
  targetHref?: string;
  replyTargetType?: string | null;
  metadata?: Record<string, string> | null;
};

export function isLegacyNotification(input: NotificationOrigin) {
  return legacyNotificationKindPattern.test(input.kind ?? "")
    || archivedTargets.has(input.targetType ?? "")
    || archivedTargets.has(input.replyTargetType ?? "")
    || archivedTargets.has(input.metadata?.targetType ?? "")
    || isLegacyArchiveLink(input.targetHref ?? "");
}
