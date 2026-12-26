import type {
  BountyHallData,
  CurrentUserAccessData,
  MyChallengesScope,
  ReportsPageData,
  TaskManagementData,
} from "../../domain/orfReadModel";
import { apiJson } from "./httpClient";

export type {
  BountyHallData,
  BountyHallItem,
  CurrentUserAccessData,
  MyChallengesScope,
  ReportsPageData,
  TaskManagementData,
} from "../../domain/orfReadModel";

export async function getBountyHallData() {
  return apiJson<BountyHallData>("/api/bounties");
}

export async function getMyChallengesData(scope: MyChallengesScope) {
  const query = new URLSearchParams({ scope });
  return apiJson<TaskManagementData>(`/api/my-challenges?${query.toString()}`);
}
