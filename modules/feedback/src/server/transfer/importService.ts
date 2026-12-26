import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import type { FeedbackWriteClient } from "../commands/types";
import type { FeedbackImportActor } from "../../contracts";
import {
  feedback,
  feedbackActivityEvents,
  feedbackCauseCategories,
  feedbackImportBatches,
  feedbackImportOrigins,
} from "../../infrastructure/database/schema";
import { feedbackNowIso, makeFeedbackActivityId, makeFeedbackId } from "../ids";
import type { FeedbackUserDirectoryPort } from "../applicationPorts";
import { getFeedbackTriageRecipients } from "../outbox/recipients";
import { insertFeedbackNotificationDispatch } from "../outbox/dispatchStore";
import { buildFeedbackCreatedNotificationDispatch } from "../outbox/dispatchPlans";
import { checkFeedbackAssignmentMembers } from "../membership";
import { parseCsv, resolveCsvImportFieldMapping, rowIndexForRecord } from "./csvParser";
import type {
  ExistingFeedbackImportRecord,
  FeedbackImportCommitResult,
  FeedbackImportMessage,
  FeedbackImportPreflight,
  FeedbackImportRecord,
  FeedbackImportReferenceIssue,
  FeedbackImportReferenceMappings,
  FeedbackImportUpdateDiff,
  FeedbackTransferDatabase,
  StoredFeedbackImportSummary,
} from "./types";
import {
  buildFeedbackImportResultReport,
  feedbackCsvImportCommitBlockedReason,
  feedbackCurrentViewCsvVersion,
  feedbackImportUpdateFields,
  importRecordFromCsvRow,
  publicImportSummary,
  readStoredImportSummary,
  resolveImportRecordReferences,
  validateImportRecord,
} from "./validation";

export async function preflightFeedbackImport(
  database: FeedbackTransferDatabase,
  input: {
    actor: FeedbackImportActor;
    body: Buffer;
    fileName: string;
    knownAssigneeUserIds: ReadonlySet<string>;
    knownProjectIds: ReadonlySet<string>;
    mimeType?: string;
    referenceMappings?: FeedbackImportReferenceMappings;
  },
): Promise<FeedbackImportPreflight> {
  return preflightFeedbackImportCsv(database, {
    actor: input.actor,
    fileName: input.fileName,
    knownAssigneeUserIds: input.knownAssigneeUserIds,
    knownProjectIds: input.knownProjectIds,
    referenceMappings: input.referenceMappings,
    text: input.body.toString("utf8"),
  });
}

export async function preflightFeedbackImportCsv(
  database: FeedbackTransferDatabase,
  input: {
    actor: FeedbackImportActor;
    fileName: string;
    knownAssigneeUserIds: ReadonlySet<string>;
    knownProjectIds: ReadonlySet<string>;
    referenceMappings?: FeedbackImportReferenceMappings;
    text: string;
  },
): Promise<FeedbackImportPreflight> {
  const batchId = makeFeedbackImportBatchId();
  const createdAt = feedbackNowIso();
  const parsed = parseCsv(input.text);
  const errors: FeedbackImportMessage[] = [];
  const warnings: FeedbackImportMessage[] = [];
  const referenceIssues = new Map<string, FeedbackImportReferenceIssue>();
  const records: FeedbackImportRecord[] = [];
  const fieldMapping = resolveCsvImportFieldMapping(parsed.headers);
  errors.push(...fieldMapping.errors);
  warnings.push(...fieldMapping.warnings);

  if (parsed.rows.length === 0) {
    errors.push({ message: "CSV 没有数据行" });
  }

  const sourceExternalIds: string[] = [];
  const sourceExternalIdRows = new Map<string, number>();
  if (errors.length === 0) {
    for (const row of parsed.rows) {
      const imported = importRecordFromCsvRow(row, fieldMapping.fieldMap);
      const record = resolveImportRecordReferences(imported, row.index, input, referenceIssues);
      const rowErrors = validateImportRecord(record, row.index, input);
      const previousRow = record.externalId ? sourceExternalIdRows.get(record.externalId) : undefined;
      if (previousRow !== undefined) {
        rowErrors.push({ field: "feedback_id", message: `反馈来源 ID 与第 ${previousRow} 行重复`, row: row.index });
      } else if (record.externalId) {
        sourceExternalIdRows.set(record.externalId, row.index);
      }
      errors.push(...rowErrors);
      if (rowErrors.length > 0) continue;
      records.push(record);
      sourceExternalIds.push(record.externalId);
    }
  }

  const unresolvedReferenceIssues = [...referenceIssues.values()];
  const canEvaluateRecords = errors.length === 0 && unresolvedReferenceIssues.length === 0;
  const [existingOrigins, existingFeedbackById] = canEvaluateRecords
    ? await Promise.all([
        existingImportOrigins(database, input.actor.teamId, sourceExternalIds),
        existingFeedbackRecords(database, input.actor.teamId, sourceExternalIds),
      ])
    : [new Map<string, string>(), new Map<string, ExistingFeedbackImportRecord>()];
  const originFeedbackIds = [...new Set([...existingOrigins.values()].filter((feedbackId) => !existingFeedbackById.has(feedbackId)))];
  const originFeedbackById = canEvaluateRecords
    ? await existingFeedbackRecords(database, input.actor.teamId, originFeedbackIds)
    : new Map<string, ExistingFeedbackImportRecord>();

  const newRecords: FeedbackImportRecord[] = [];
  const updateDiffs: FeedbackImportUpdateDiff[] = [];
  let skippedRecords = 0;
  if (canEvaluateRecords) {
    for (const record of records) {
      const existingFeedbackId = existingOrigins.get(record.externalId) ?? (existingFeedbackById.has(record.externalId) ? record.externalId : null);
      if (existingFeedbackId) {
        skippedRecords += 1;
        const row = rowIndexForRecord(parsed.rows, fieldMapping.fieldMap, record.externalId);
        const existing = existingFeedbackById.get(existingFeedbackId) ?? originFeedbackById.get(existingFeedbackId);
        const fields = existing ? feedbackImportUpdateFields(record, existing) : [];
        if (fields.length > 0) {
          updateDiffs.push({ externalId: record.externalId, feedbackId: existingFeedbackId, fields, row });
        }
        continue;
      }
      newRecords.push(record);
    }
  }

  const summary: StoredFeedbackImportSummary = {
    attachmentBytes: 0,
    errors: errors.length,
    newRecords: newRecords.length,
    records: newRecords,
    skippedRecords,
    totalRecords: parsed.rows.length,
    updateDiffs,
    updateRecords: updateDiffs.length,
  };

  await database.insert(feedbackImportBatches).values({
    id: batchId,
    teamId: input.actor.teamId,
    createdBy: input.actor.id,
    status: errors.length > 0 ? "failed" : unresolvedReferenceIssues.length > 0 ? "uploaded" : "validated",
    sourceKind: "csv",
    fileName: input.fileName,
    summary,
    error: errors.length > 0 ? "preflight_failed" : null,
    createdAt,
    updatedAt: createdAt,
    committedAt: null,
  });

  return {
    batchId,
    commitAvailable: errors.length === 0 && unresolvedReferenceIssues.length === 0 && newRecords.length > 0,
    commitBlockedReason: feedbackCsvImportCommitBlockedReason(errors, newRecords.length, updateDiffs.length, unresolvedReferenceIssues.length),
    errors,
    fieldMappings: fieldMapping.publicMappings,
    fileName: input.fileName,
    referenceIssues: unresolvedReferenceIssues,
    sourceKind: "csv",
    summary: publicImportSummary(summary),
    updateDiffs,
    warnings,
  };
}

export async function commitFeedbackImportBatch(
  database: FeedbackTransferDatabase,
  input: {
    actor: FeedbackImportActor;
    batchId: string;
  },
  listActiveMembers: FeedbackUserDirectoryPort["listActiveMembers"],
): Promise<FeedbackImportCommitResult> {
  const [batch] = await database
    .select()
    .from(feedbackImportBatches)
    .where(and(eq(feedbackImportBatches.id, input.batchId), eq(feedbackImportBatches.teamId, input.actor.teamId)))
    .limit(1);
  if (!batch) return { status: "notFound" };
  if (batch.status !== "validated") return { status: "invalid" };

  const summary = readStoredImportSummary(batch.summary);
  if (!summary || summary.errors > 0) return { status: "invalid" };
  if (batch.sourceKind !== "csv") return { status: "invalid" };

  const now = feedbackNowIso();
  const createdFeedbackIds: string[] = [];
  let skippedRecords = 0;

  return database.transaction(async (tx): Promise<FeedbackImportCommitResult> => {
    const membership = await checkFeedbackAssignmentMembers(
      tx, input.actor, summary.records.map((record) => record.assigneeUserId), listActiveMembers,
    );
    if (membership.status !== "ok") return membership;

    const triageRecipients = await getFeedbackTriageRecipients(tx, input.actor.teamId, listActiveMembers);
    for (const record of summary.records) {
      const [existingOrigin] = await tx
        .select({ feedbackId: feedbackImportOrigins.feedbackId })
        .from(feedbackImportOrigins)
        .where(and(
          eq(feedbackImportOrigins.teamId, input.actor.teamId),
          eq(feedbackImportOrigins.sourceSystem, record.sourceSystem),
          eq(feedbackImportOrigins.externalId, record.externalId),
        ))
        .limit(1);
      if (existingOrigin) {
        skippedRecords += 1;
        continue;
      }

      const [existingFeedbackId] = await tx
        .select({ id: feedback.id })
        .from(feedback)
        .where(and(eq(feedback.teamId, input.actor.teamId), eq(feedback.id, record.externalId)))
        .limit(1);
      if (existingFeedbackId) {
        skippedRecords += 1;
        continue;
      }

      const feedbackId = await createImportedFeedbackIssue(tx, {
        actor: input.actor,
        batchId: input.batchId,
        createdAt: now,
        triageRecipients,
        record,
      });
      await tx.insert(feedbackImportOrigins).values({
        teamId: input.actor.teamId,
        sourceSystem: record.sourceSystem,
        externalId: record.externalId,
        feedbackId,
        importBatchId: input.batchId,
        createdAt: now,
      });
      createdFeedbackIds.push(feedbackId);
    }

    await tx
      .update(feedbackImportBatches)
      .set({
        status: "committed",
        updatedAt: now,
        committedAt: now,
        summary: {
          ...summary,
          skippedRecords: summary.skippedRecords + skippedRecords,
        },
      })
      .where(eq(feedbackImportBatches.id, input.batchId));

    return {
      status: "ok",
      batchId: input.batchId,
      createdFeedbackIds,
      report: buildFeedbackImportResultReport({
        batchId: input.batchId,
        createdFeedbackIds,
        fileName: batch.fileName ?? null,
        skippedRecords: summary.skippedRecords + skippedRecords,
        totalRecords: summary.totalRecords,
      }),
      skippedRecords: summary.skippedRecords + skippedRecords,
    };
  });
}

async function createImportedFeedbackIssue(
  database: FeedbackWriteClient,
  input: {
    actor: FeedbackImportActor;
    batchId: string;
    createdAt: string;
    record: FeedbackImportRecord;
    triageRecipients: Awaited<ReturnType<typeof getFeedbackTriageRecipients>>;
  },
) {
  const feedbackId = makeFeedbackId();
  const assigneeUserId = input.record.assigneeUserId?.trim() || null;
  const projectId = input.record.projectId?.trim() || null;
  await database.insert(feedback).values({
    id: feedbackId,
    teamId: input.actor.teamId,
    projectId,
    title: input.record.title,
    description: input.record.description,
    stage: "triage",
    selfCloseEligible: false,
    teamAdopted: false,
    resolution: null,
    impact: input.record.impact,
    priority: input.record.priority ?? null,
    assigneeUserId,
    createdBy: input.actor.id,
    updatedBy: input.actor.id,
    version: 0,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    closedAt: null,
    closedByUserId: null,
  });

  await database.insert(feedbackCauseCategories).values(
    input.record.causeCategories.map((category, index) => ({
      teamId: input.actor.teamId,
      feedbackId,
      category,
      sortOrder: index,
    })),
  );

  const activityEventId = makeFeedbackActivityId();
  await database.insert(feedbackActivityEvents).values({
    id: activityEventId,
    teamId: input.actor.teamId,
    feedbackId,
    actorUserId: input.actor.id,
    activityType: "feedback.created",
    payload: {
      assigneeUserId,
      externalId: input.record.externalId,
      importBatchId: input.batchId,
      imported: true,
      stage: "triage",
      priority: input.record.priority ?? null,
      projectId,
      sourceSystem: input.record.sourceSystem,
      title: input.record.title,
    },
    createdAt: input.createdAt,
  });

  await insertFeedbackNotificationDispatch(database, {
    activityEventId,
    dispatch: buildFeedbackCreatedNotificationDispatch({
      actorName: "CSV 导入",
      actorUserId: input.actor.id,
      feedbackId,
      project: null,
      recipients: input.triageRecipients,
      teamId: input.actor.teamId,
      title: input.record.title,
    }),
  });
  return feedbackId;
}

async function existingImportOrigins(database: FeedbackTransferDatabase, teamId: string, externalIds: readonly string[]) {
  if (externalIds.length === 0) return new Map<string, string>();
  const rows = await database
    .select({ externalId: feedbackImportOrigins.externalId, feedbackId: feedbackImportOrigins.feedbackId })
    .from(feedbackImportOrigins)
    .where(and(
      eq(feedbackImportOrigins.teamId, teamId),
      eq(feedbackImportOrigins.sourceSystem, feedbackCurrentViewCsvVersion),
      inArray(feedbackImportOrigins.externalId, [...new Set(externalIds)]),
    ));
  return new Map(rows.map((row) => [row.externalId, row.feedbackId]));
}

async function existingFeedbackRecords(database: FeedbackTransferDatabase, teamId: string, feedbackIds: readonly string[]) {
  if (feedbackIds.length === 0) return new Map<string, ExistingFeedbackImportRecord>();
  const ids = [...new Set(feedbackIds)];
  const [feedbackRows, categoryRows] = await Promise.all([
    database
      .select({
        assigneeUserId: feedback.assigneeUserId,
        description: feedback.description,
        id: feedback.id,
        impact: feedback.impact,
        priority: feedback.priority,
        projectId: feedback.projectId,
        title: feedback.title,
      })
      .from(feedback)
      .where(and(eq(feedback.teamId, teamId), inArray(feedback.id, ids))),
    database
      .select({
        category: feedbackCauseCategories.category,
        feedbackId: feedbackCauseCategories.feedbackId,
        sortOrder: feedbackCauseCategories.sortOrder,
      })
      .from(feedbackCauseCategories)
      .where(and(eq(feedbackCauseCategories.teamId, teamId), inArray(feedbackCauseCategories.feedbackId, ids))),
  ]);
  const categoriesByFeedbackId = new Map<string, string[]>();
  for (const row of categoryRows.sort((left, right) => left.sortOrder - right.sortOrder)) {
    const list = categoriesByFeedbackId.get(row.feedbackId) ?? [];
    list.push(row.category);
    categoriesByFeedbackId.set(row.feedbackId, list);
  }
  return new Map(feedbackRows.map((row) => [row.id, {
    ...row,
    causeCategories: categoriesByFeedbackId.get(row.id) ?? [],
  }]));
}

function makeFeedbackImportBatchId() {
  return `fimp-${Date.now()}-${randomUUID()}`;
}
