import type {
  CommentTargetType,
  NotificationKind,
  NotificationStream,
  NotificationTargetType,
} from "@orf/contracts/types/orf";
import type {
  NotificationAction,
  NotificationPolicyDescriptor as ProtocolNotificationPolicyDescriptor,
  NotificationPresentation as ProtocolNotificationPresentation,
  NotificationPresentationActionInput as ProtocolNotificationPresentationActionInput,
  NotificationPresentationProvider as ProtocolNotificationPresentationProvider,
  NotificationPresentationRecipient,
  NotificationReplyTarget as ProtocolNotificationReplyTarget,
  NotificationTarget as ProtocolNotificationTarget,
} from "@orf/module-protocol";

export type {
  NotificationAction,
  NotificationPresentationRecipient,
};

export type NotificationReplyTarget = ProtocolNotificationReplyTarget<CommentTargetType>;
export type NotificationTarget = ProtocolNotificationTarget<NotificationTargetType>;
export type NotificationPolicyDescriptor = ProtocolNotificationPolicyDescriptor<NotificationKind, NotificationStream>;
export type NotificationPresentationActionInput = ProtocolNotificationPresentationActionInput<NotificationKind, NotificationTargetType>;
export type NotificationPresentation = ProtocolNotificationPresentation<
  NotificationKind,
  NotificationTargetType,
  CommentTargetType,
  NotificationStream
>;
export type NotificationPresentationProvider<TPayload = unknown> = ProtocolNotificationPresentationProvider<
  TPayload,
  NotificationKind,
  NotificationTargetType,
  CommentTargetType,
  NotificationStream
>;
