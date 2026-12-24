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

export type {
  CommentTargetAccess,
  CommentTargetActor,
  CommentTargetCommitResult,
  CommentTargetInvalidationModel,
};

export type CommentTargetSnapshot = ProtocolCommentTargetSnapshot<CommentTargetType>;
export type CommentMessageCommittedEvent = ProtocolCommentMessageCommittedEvent<CommentTargetType>;
export type CommentTargetAdapter = ProtocolCommentTargetAdapter<CommentTargetType>;

const commentTargetAdapters = new Map<CommentTargetType, CommentTargetAdapter>();
const builtInCommentTargetTypes = new Set<CommentTargetType>(["objective", "result", "task", "subtask"]);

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

export function isCommentTargetType(value: unknown): value is CommentTargetType {
  return typeof value === "string" && (builtInCommentTargetTypes.has(value as CommentTargetType) || commentTargetAdapters.has(value as CommentTargetType));
}
