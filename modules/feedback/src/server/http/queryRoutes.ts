import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  feedbackIssueListRequestFromInput,
  feedbackReferenceCardDataFromReadModel,
  type FeedbackIssueListRequestInput,
} from "../../contracts";
import { buildFeedbackIssueCurrentViewCsv, feedbackIssueCsvExportFileName } from "../../contracts/currentViewCsv";
import type { FeedbackServerApplication } from "../application";
import type { FeedbackRequestContext } from "../applicationPorts";
import { registerInboxRoutes } from "./inboxRoutes";
import { registerIssueViewRoutes } from "./savedViewRoutes";
import { applicationActor, contentDispositionHeader, requireActiveFeedbackTransferActor } from "./responses";
import {
  feedbackParamsSchema,
  feedbackReferenceCardQuerySchema,
  feedbackReportAttachmentContentQuerySchema,
  feedbackReportAttachmentParamsSchema,
  parseFeedbackReferenceQuery,
} from "./schemas";

function issueQuery(request: FastifyRequest, context: FeedbackRequestContext, defaultToAll = true) {
  const input = request.query as FeedbackIssueListRequestInput;
  const state = input.state ?? (defaultToAll ? "all" : undefined);
  return {
    ...feedbackIssueListRequestFromInput({ ...input, state }),
    scope: context.scope,
    viewerUserId: context.user.id,
  };
}

const insightsQuerySchema = z.object({ days: z.enum(["14", "30"]).default("14") });

export function registerFeedbackQueryRoutes(app: FastifyInstance, feedback: FeedbackServerApplication, mountPath: string) {
  app.get(mountPath, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;
    return feedback.getIssueList(issueQuery(request, context, mountPath === "/api/issues"));
  });

  if (mountPath === "/api/issues") {
    registerInboxRoutes(app, feedback);
    registerIssueViewRoutes(app, feedback);

    app.get(`${mountPath}/insights`, async (request, reply) => {
      const context = await feedback.actor.requireUserScopeContext(request, reply);
      if (!context) return reply;
      const { days } = insightsQuerySchema.parse(request.query);
      return feedback.getIssueInsights(issueQuery(request, context), days === "30" ? 30 : 14);
    });

    app.get(`${mountPath}/export.csv`, async (request, reply) => {
      const context = await feedback.actor.requireUserScopeContext(request, reply);
      if (!context || !requireActiveFeedbackTransferActor(reply, context)) return reply;
      const query = issueQuery(request, context);
      const { list } = await feedback.getIssueList({ ...query, pagination: null });
      if (!list) throw new Error("Issue export requires a list projection");
      const exportedAt = new Date().toISOString();
      return reply
        .header("Content-Disposition", contentDispositionHeader("attachment", feedbackIssueCsvExportFileName(exportedAt)))
        .type("text/csv;charset=utf-8")
        .send(buildFeedbackIssueCurrentViewCsv({ exportedAt, filters: list.filters, items: list.items }));
    });
  }

  app.get(`${mountPath}/counts`, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    return feedback.getSidebarCounts(context.scope, context.user);
  });

  app.get(`${mountPath}/assignees`, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const users = await feedback.listAssigneeOptions(context.scope);
    return { users };
  });

  app.get(`${mountPath}/references`, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const query = parseFeedbackReferenceQuery(request.query);
    const byId = await feedback.getReferences(context.scope, query.ids);
    const bySearch = query.q ? await feedback.searchReferences(context.scope, query.q, query.limit) : [];
    const byRecent = query.ids.length === 0 && !query.q ? await feedback.listReferences(context.scope, query.limit) : [];
    const seen = new Set<string>();
    return {
      feedback: [...byId, ...bySearch, ...byRecent].filter((item) => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      }),
    };
  });

  app.get(`${mountPath}/summary`, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    return feedback.getDashboardSummary(context.scope);
  });

  app.get(`${mountPath}/report-attachments/:attachmentId/content`, async (request, reply) => {
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const params = feedbackReportAttachmentParamsSchema.parse(request.params);
    const query = feedbackReportAttachmentContentQuerySchema.parse(request.query);
    const outcome = await feedback.getReportAttachmentContent(params.attachmentId, applicationActor(context), {
      ...query,
      rangeHeader: request.headers.range,
    });
    if (outcome.status === "notFound") {
      return reply.code(404).send({ error: "Feedback report attachment not found" });
    }
    if (outcome.status === "forbidden") return reply.code(403).send({ error: "Forbidden" });
    if (outcome.status === "rangeNotSatisfiable") {
      return feedback.sendReportAttachmentRangeNotSatisfiable(reply, outcome.totalContentLength);
    }
    return feedback.sendReportAttachmentContent(reply, {
      body: outcome.body,
      cacheControl: "private, max-age=60",
      contentDisposition: contentDispositionHeader(outcome.contentDisposition, outcome.fileName),
      contentLength: outcome.contentLength,
      contentType: outcome.contentType,
      range: outcome.range,
      totalContentLength: outcome.totalContentLength,
      xContentTypeOptions: "nosniff",
    });
  });

  app.get(`${mountPath}/:feedbackId/reference`, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = feedbackParamsSchema.parse(request.params);
    const query = feedbackReferenceCardQuerySchema.parse(request.query);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const data = await feedback.getIssueDetail(params.feedbackId, { scope: context.scope, viewerUserId: context.user.id });
    if (!data) return reply.code(404).send({ error: "Feedback not found" });

    const reference = feedbackReferenceCardDataFromReadModel(data, {
      activityId: query.activity,
      commentMessageId: query.comment,
      feedbackId: data.feedback[0].id,
    });
    if (!reference) return reply.code(404).send({ error: "Feedback reference not found" });
    return { reference };
  });

  app.get(`${mountPath}/:feedbackId`, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const params = feedbackParamsSchema.parse(request.params);
    const context = await feedback.actor.requireUserScopeContext(request, reply);
    if (!context) return reply;

    const data = await feedback.getIssueDetail(params.feedbackId, { scope: context.scope, viewerUserId: context.user.id });
    if (!data) return reply.code(404).send({ error: "Feedback not found" });
    return data;
  });
}
