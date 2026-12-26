import type {
  CommentMessageCommittedEvent as ProtocolCommentMessageCommittedEvent,
  CommentTargetAccess,
  CommentTargetActor,
  CommentTargetAdapter as ProtocolCommentTargetAdapter,
  CommentTargetCommitResult,
  CommentTargetInvalidationModel,
  CommentTargetSnapshot as ProtocolCommentTargetSnapshot,
} from "@orf/module-protocol";
import type { CommentTargetType } from "@orf/contracts/types/orf";
import type { OrfReadModelInvalidationTargetType } from "@orf/contracts/types/realtime";

export type {
  CommentTargetAccess,
  CommentTargetActor,
  CommentTargetCommitResult,
  CommentTargetInvalidationModel,
};

type ActiveCommentTargetType = Extract<CommentTargetType, OrfReadModelInvalidationTargetType>;

export type CommentTargetSnapshot = ProtocolCommentTargetSnapshot<ActiveCommentTargetType>;
export type CommentMessageCommittedEvent = ProtocolCommentMessageCommittedEvent<ActiveCommentTargetType>;
export type CommentTargetAdapter = ProtocolCommentTargetAdapter<ActiveCommentTargetType>;

const commentTargetAdapters = new Map<CommentTargetType, CommentTargetAdapter>();

export function registerCommentTargetAdapter(adapter: CommentTargetAdapter) {
  if (adapter.protocolVersion !== 1) {
    throw new Error(`Unsupported comment target adapter protocol for ${adapter.type}.`);
  }
  if (commentTargetAdapters.has(adapter.type)) {
    throw new Error(`Comment target adapter already registered for ${adapter.type}.`);
  }
  commentTargetAdapters.set(adapter.type, adapter);
}

export function getCommentTargetAdapter(type: CommentTargetType) {
  return commentTargetAdapters.get(type) ?? null;
}

export function isCommentTargetType(value: unknown): value is ActiveCommentTargetType {
  return typeof value === "string" && commentTargetAdapters.has(value as CommentTargetType);
}
