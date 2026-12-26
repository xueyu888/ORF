import type { PointRecordInput, PointsReportData } from "@orf/contracts/domain/pointsLeaderboard";
import type { FeedbackIssueReadModelData } from "@orf/feedback-module/contracts";
import { apiJson } from "./httpClient";

const path = "/api/reports/points";

export function getPointsReport() {
  return apiJson<PointsReportData>(path, { cache: "no-store" });
}

export function savePointRecord(input: PointRecordInput, id?: string) {
  return apiJson<{ id: string }>(id ? path + "/" + encodeURIComponent(id) : path, {
    method: id ? "PATCH" : "POST", body: JSON.stringify(input),
  });
}

export function deletePointRecord(id: string) {
  return apiJson<{ id: string }>(path + "/" + encodeURIComponent(id), { method: "DELETE" });
}

export async function getPointsIssues(resolved: boolean, cursor: string | null, signal: AbortSignal) {
  const params = new URLSearchParams({ sort: "updated-desc", limit: "100" });
  if (resolved) {
    params.set("stage", "closed");
    params.set("resolution", "resolved");
  }
  if (cursor) params.set("cursor", cursor);
  const data = await apiJson<FeedbackIssueReadModelData>("/api/issues?" + params, { signal });
  if (!data.list) throw new Error("未取得问题列表");
  return data.list;
}
