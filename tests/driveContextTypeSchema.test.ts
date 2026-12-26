import assert from "node:assert/strict";
import test from "node:test";
import { activeDriveContextTypes } from "@orf/contracts/types/orf";
import { validateDriveContextTypeEnum } from "../server/db/schemaGuard";
import {
  driveContextProviderTypes,
  registerDriveContextProvider,
  resolveDriveContextTitles,
} from "../server/drive/driveContextProviderRegistry";
import {
  beginDriveFolderCreation,
  driveFolderCreationCanSubmit,
  failDriveFolderCreation,
  finishDriveFolderCreation,
  prepareDriveFolderCreationSubmission,
  updateDriveFolderCreationName,
} from "../src/features/drive/driveFolderCreationSession";

test("only current drive contexts can be chosen for new links or searches", () => {
  assert.deepEqual(activeDriveContextTypes, ["project", "feedback", "workLog", "chatChannel", "chatMessage", "chatThread"]);
});

test("drive context type enum covers work resource link targets", () => {
  assert.deepEqual(validateDriveContextTypeEnum({
    labels: ["project", "objective", "result", "task", "feedback", "workLog", "chatChannel", "chatMessage", "chatThread"],
  }), []);
});

test("drive context type enum reports missing work resource link targets", () => {
  const errors = validateDriveContextTypeEnum({
    labels: ["project", "objective", "chatChannel"],
  });

  assert.match(errors.join("\n"), /result/);
  assert.match(errors.join("\n"), /task/);
  assert.match(errors.join("\n"), /feedback/);
  assert.match(errors.join("\n"), /workLog/);
  assert.match(errors.join("\n"), /chatMessage/);
  assert.match(errors.join("\n"), /chatThread/);
});

test("drive searches resolve only linked references, including feedback beyond the first page", async () => {
  const links = Array.from({ length: 152 }, (_, index) => ({ contextId: String(index), contextType: "feedback" as const }));
  registerDriveContextProvider({
    protocolVersion: 1,
    type: "feedback",
    async getReferences({ contextIds }) {
      return contextIds.slice(0, 100).map((id) => ({ id, title: `反馈 ${id}` }));
    },
    async searchReferences({ contextIds, limit, query, storageScopeId }) {
      assert.equal(storageScopeId, "team");
      assert.equal(query, "日志");
      return contextIds?.slice(0, limit).filter((id) => id === "151").map((id) => ({ id, title: "日志" })) ?? [];
    },
  });
  const mixed = [
    ...links,
    ...(["objective", "result", "task"] as const).map((contextType) => ({ contextId: "151", contextType })),
  ];
  assert.deepEqual(driveContextProviderTypes(), ["feedback"]);
  const titles = await resolveDriveContextTitles("team", mixed);
  assert.equal(titles.get("feedback")?.size, links.length);
  assert.equal(titles.get("feedback")?.get("151"), "反馈 151");
  const search = await resolveDriveContextTitles("team", mixed, driveContextProviderTypes(), "日志");
  assert.equal(search.get("feedback")?.get("151"), "日志");
  assert.deepEqual([...titles.keys()], ["feedback"]);
  assert.deepEqual([...search.keys()], ["feedback"]);
});

test("drive folder creation session keeps blank names editable until submit", () => {
  const editing = beginDriveFolderCreation();
  const blank = updateDriveFolderCreationName(editing, "");

  assert.deepEqual(blank, { name: "", status: "editing" });
  assert.equal(driveFolderCreationCanSubmit(blank), false);
  assert.equal(prepareDriveFolderCreationSubmission(blank), null);
  assert.deepEqual(finishDriveFolderCreation(), { status: "idle" });
});

test("drive folder creation session trims submitted name and restores failed submissions", () => {
  const editing = updateDriveFolderCreationName(beginDriveFolderCreation(), "  资料  ");
  const submission = prepareDriveFolderCreationSubmission(editing);

  assert.deepEqual(submission, {
    name: "资料",
    session: { name: "资料", status: "submitting" },
  });
  assert.deepEqual(failDriveFolderCreation(submission?.session ?? { status: "idle" }), { name: "资料", status: "editing" });
});
