import { eq } from "drizzle-orm";
import type { FeedbackTemplate } from "../../contracts";
import { feedbackTemplates as templates } from "../../infrastructure/database/schema";
import type { FeedbackWriteClient } from "../commands/types";

export const templateFields = {
  id: templates.id, name: templates.name, descriptionTemplate: templates.descriptionTemplate,
  defaultTitlePrefix: templates.defaultTitlePrefix, defaultPriority: templates.defaultPriority,
  defaultLabels: templates.defaultLabels, defaultProjectId: templates.defaultProjectId, sortOrder: templates.sortOrder,
};

export async function listIssueTemplates(database: Pick<FeedbackWriteClient, "select">, teamId: string): Promise<FeedbackTemplate[]> {
  return database.select(templateFields).from(templates).where(eq(templates.teamId, teamId))
    .orderBy(templates.sortOrder, templates.name, templates.id);
}
