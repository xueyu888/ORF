import assert from "node:assert/strict";
import test from "node:test";
import { isReportsReadModelPath, taskManagementPathForRole } from "../src/state/orfDataLoading";

test("reports page uses the public reports read model independently from role task models", () => {
  assert.equal(isReportsReadModelPath("/reports"), true);
  assert.equal(isReportsReadModelPath("/reports/member"), true);
});

test("legacy objective routes select a role-scoped task management read model", () => {
  assert.equal(isReportsReadModelPath("/tasks"), false);
  assert.equal(taskManagementPathForRole("admin"), "/api/tasks-page");
  assert.equal(taskManagementPathForRole("member"), "/api/my-challenges?scope=mine");
});

test("task management read model selection no longer depends on navigation path", () => {
  assert.equal(isReportsReadModelPath("/resources"), false);
  assert.equal(isReportsReadModelPath("/chat"), false);
  assert.equal(taskManagementPathForRole("admin"), "/api/tasks-page");
});
