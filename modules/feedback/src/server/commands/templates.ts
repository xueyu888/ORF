import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { FeedbackTemplateInput } from "../../contracts";
import { feedbackTemplates as templates } from "../../infrastructure/database/schema";
import type { FeedbackRequestContext, FeedbackServerApplicationPorts } from "../applicationPorts";
import { feedbackNowIso } from "../ids";
import { listIssueTemplates, templateFields } from "../queries/templates";

const recommended = [
  { name: "Bug 排查", descriptionTemplate: "## 复现步骤\n\n## 预期结果\n\n## 实际结果" },
  { name: "客户问题", descriptionTemplate: "## 客户场景\n\n## 遇到的问题\n\n## 影响范围" },
  { name: "功能需求", descriptionTemplate: "## 使用场景\n\n## 期望能力\n\n## 验收条件" },
];

function identity(context: FeedbackRequestContext) {
  const now = feedbackNowIso();
  return { id: randomUUID(), teamId: context.scope.storageScopeId, createdBy: context.user.id, createdAt: now, updatedAt: now };
}

function target(context: FeedbackRequestContext, id: string) {
  return and(eq(templates.teamId, context.scope.storageScopeId), eq(templates.id, id));
}

export function createIssueTemplates({ database, projectDirectory }: Pick<FeedbackServerApplicationPorts, "database" | "projectDirectory">) {
  return {
    list(context: FeedbackRequestContext) {
      return listIssueTemplates(database, context.scope.storageScopeId);
    },
    async save(context: FeedbackRequestContext, input: FeedbackTemplateInput, id?: string) {
      if (input.defaultProjectId && !await projectDirectory.getById(context.scope, input.defaultProjectId)) {
        return { status: "invalidProject" } as const;
      }
      const fields = { ...input, defaultLabels: [...new Set(input.defaultLabels)] };
      const [template] = id
        ? await database.update(templates).set({ ...fields, updatedAt: feedbackNowIso() })
          .where(target(context, id)).returning(templateFields)
        : await database.insert(templates).values({ ...fields, ...identity(context) }).returning(templateFields);
      return template ? { status: "ok", template } as const : { status: "notFound" } as const;
    },
    async remove(context: FeedbackRequestContext, id: string) {
      const [removed] = await database.delete(templates).where(target(context, id)).returning({ id: templates.id });
      return Boolean(removed);
    },
    restore(context: FeedbackRequestContext) {
      const teamId = context.scope.storageScopeId;
      return database.transaction(async tx => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('feedback_templates:' || ${teamId}))`);
        const existing = await listIssueTemplates(tx, teamId);
        const names = new Set(existing.map(item => item.name));
        const missing = recommended.flatMap((item, sortOrder) =>
          names.has(item.name) ? [] : [{ ...identity(context), ...item, sortOrder }]);
        if (!missing.length) return existing;
        await tx.insert(templates).values(missing);
        return listIssueTemplates(tx, teamId);
      });
    },
  };
}
