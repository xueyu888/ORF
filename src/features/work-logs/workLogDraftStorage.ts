import {
  isClientStorageAvailable,
  readStorage,
  removeStorage,
  resolveClientStorageKey,
  writeStorage,
} from "../../utils/clientStorage";
import {
  blankWorkLogEditorDraft,
  workLogEditorDraftHasContent,
  type WorkLogEditorDraft,
} from "./workLogEditorModel";

export type StoredWorkLogEditorDraft = {
  draft: WorkLogEditorDraft;
  savedAt: string;
};

const workLogEditorDraftStorageVersion = 1;

export type WorkLogEditorDraftMoveResult = "moved" | "targetOccupied" | "unavailable";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown, maxLength: number) {
  return typeof value === "string" ? value.slice(0, maxLength) : "";
}

function cleanNullableString(value: unknown, maxLength: number) {
  const cleaned = cleanString(value, maxLength).trim();
  return cleaned || null;
}

function cleanNullableInteger(value: unknown, min: number, max: number) {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Math.max(min, Math.min(max, Math.round(parsed)));
}

function cleanClassificationKind(value: unknown): WorkLogEditorDraft["classificationKind"] {
  if (value === "category" || value === "objective" || value === "uncategorized") {
    return value;
  }
  return "uncategorized";
}

function parseStoredDraft(value: unknown): WorkLogEditorDraft {
  const fallback = blankWorkLogEditorDraft();
  if (!isRecord(value)) return fallback;

  const draft: WorkLogEditorDraft = {
    bodyMarkdown: cleanString(value.bodyMarkdown, 12000),
    categoryId: cleanString(value.categoryId, 200).trim(),
    categoryName: cleanString(value.categoryName, 48),
    categoryNameSnapshot: cleanNullableString(value.categoryNameSnapshot, 120),
    classificationKind: cleanClassificationKind(value.classificationKind),
    editingEntryId: cleanNullableString(value.editingEntryId, 200),
    editingEntryWorkDateSnapshot: cleanNullableString(value.editingEntryWorkDateSnapshot, 32),
    issueId: value.issueId === undefined ? undefined : cleanNullableString(value.issueId, 200),
    objectiveTitleSnapshot: cleanNullableString(value.objectiveTitleSnapshot, 200) ?? cleanNullableString(value.objectiveId, 200),
    preserveExistingClassification: value.preserveExistingClassification === true,
    remainingEstimatePercentSnapshot: cleanNullableInteger(value.remainingEstimatePercentSnapshot, 0, 100),
  };
  if (draft.classificationKind === "category") return draft;
  if (draft.classificationKind === "objective" && draft.editingEntryId) {
    return { ...draft, categoryId: "", categoryName: "", preserveExistingClassification: true };
  }
  // Keep unsent text from pre-retirement drafts, but never restore an unpublished goal binding.
  return {
    ...draft,
    categoryId: "",
    categoryName: "",
    classificationKind: "uncategorized",
    preserveExistingClassification: false,
    ...(!draft.editingEntryId && { objectiveTitleSnapshot: null, remainingEstimatePercentSnapshot: null }),
  };
}

function workLogEditorDraftStorageSuffix(input: { userId: string; workDate: string }) {
  return `${input.userId}.${input.workDate}`;
}

export function workLogEditorDraftStorageKey(input: { userId: string; workDate: string }) {
  return resolveClientStorageKey("workLogEditorDraft", workLogEditorDraftStorageSuffix(input));
}

export function workLogEditorDraftHasAutosaveContent(draft: WorkLogEditorDraft) {
  return workLogEditorDraftHasContent(draft);
}

export function parseStoredWorkLogEditorDraft(raw: string | null): StoredWorkLogEditorDraft | null {
  if (!raw) return null;
  try {
    const payload = JSON.parse(raw) as unknown;
    if (!isRecord(payload) || payload.version !== workLogEditorDraftStorageVersion) {
      return null;
    }
    const draft = parseStoredDraft(payload.draft);
    if (!workLogEditorDraftHasAutosaveContent(draft)) return null;
    return {
      draft,
      savedAt: cleanString(payload.savedAt, 64),
    };
  } catch {
    return null;
  }
}

export function readStoredWorkLogEditorDraft(input: { userId: string; workDate: string }) {
  return parseStoredWorkLogEditorDraft(
    readStorage("workLogEditorDraft", { suffix: workLogEditorDraftStorageSuffix(input) }),
  );
}

export function writeStoredWorkLogEditorDraft(input: {
  draft: WorkLogEditorDraft;
  userId: string;
  workDate: string;
}) {
  const suffix = workLogEditorDraftStorageSuffix(input);
  if (!workLogEditorDraftHasAutosaveContent(input.draft)) {
    removeStorage("workLogEditorDraft", { suffix });
    return;
  }
  writeStorage(
    "workLogEditorDraft",
    serializeStoredWorkLogEditorDraft(input.draft),
    { suffix },
  );
}

function serializeStoredWorkLogEditorDraft(draft: WorkLogEditorDraft) {
  return JSON.stringify({
    version: workLogEditorDraftStorageVersion,
    savedAt: new Date().toISOString(),
    draft,
  });
}

export function moveStoredWorkLogEditorDraft(input: {
  draft: WorkLogEditorDraft;
  fromWorkDate: string;
  toWorkDate: string;
  userId: string;
}): WorkLogEditorDraftMoveResult {
  if (!isClientStorageAvailable("local")) return "unavailable";
  if (input.fromWorkDate === input.toWorkDate) return "moved";
  const fromSuffix = workLogEditorDraftStorageSuffix({ userId: input.userId, workDate: input.fromWorkDate });
  const toSuffix = workLogEditorDraftStorageSuffix({ userId: input.userId, workDate: input.toWorkDate });
  const targetDraft = parseStoredWorkLogEditorDraft(
    readStorage("workLogEditorDraft", { suffix: toSuffix }),
  );
  if (targetDraft) return "targetOccupied";
  const wroteTarget = workLogEditorDraftHasAutosaveContent(input.draft)
    ? writeStorage(
        "workLogEditorDraft",
        serializeStoredWorkLogEditorDraft(input.draft),
        { suffix: toSuffix },
      )
    : removeStorage("workLogEditorDraft", { suffix: toSuffix });
  if (!wroteTarget) return "unavailable";
  if (!removeStorage("workLogEditorDraft", { suffix: fromSuffix })) {
    return "unavailable";
  }
  return "moved";
}

export function clearStoredWorkLogEditorDraft(input: { userId: string; workDate: string }) {
  removeStorage("workLogEditorDraft", { suffix: workLogEditorDraftStorageSuffix(input) });
}
