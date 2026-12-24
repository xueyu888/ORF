import type {
  BountyHallData,
  CurrentUserAccessData,
  MyChallengesScope,
  ReportsPageData,
  TaskManagementData,
} from "../../domain/orfReadModel";
import type {
  CommentAttachmentUploadResult,
  CommentTargetType,
  OrfState,
} from "../../types/orf";
import { apiJson } from "./httpClient";

export type {
  BountyHallData,
  BountyHallItem,
  CurrentUserAccessData,
  MyChallengesScope,
  ReportsPageData,
  TaskManagementData,
} from "../../domain/orfReadModel";

export type CommentMentionableUsersResponse = Pick<OrfState, "users">;
export type CommentAttachmentUploadResponse = CommentAttachmentUploadResult & {
  ok: true;
};

export async function getBountyHallData() {
  return apiJson<BountyHallData>("/api/bounties");
}

export async function getMyChallengesData(scope: MyChallengesScope) {
  const query = new URLSearchParams({ scope });
  return apiJson<TaskManagementData>(`/api/my-challenges?${query.toString()}`);
}

export async function uploadCommentAttachment(input: { file: File; targetId: string; targetType: CommentTargetType }) {
  const formData = new FormData();
  formData.set("targetType", input.targetType);
  formData.set("targetId", input.targetId);
  formData.set("file", input.file);

  return apiJson<CommentAttachmentUploadResponse>("/api/comments/attachments", {
    method: "POST",
    body: formData,
  });
}

export async function getCommentMentionableUsers(input: { targetId: string; targetType: CommentTargetType }) {
  const query = new URLSearchParams({ targetId: input.targetId, targetType: input.targetType });
  return apiJson<CommentMentionableUsersResponse>(`/api/comments/mentionable-users?${query.toString()}`);
}
