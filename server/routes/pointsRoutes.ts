import type { FastifyInstance } from "fastify";
import { requireAdminContext, requireUserScopeContext } from "../auth/accessPolicy";
import { createPointRecord, deletePointRecord, readPointsReportData, updatePointRecord } from "../points/pointsRepository";

export function registerPointsRoutes(app: FastifyInstance) {
  const path = "/api/reports/points";
  app.get(path, async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    return readPointsReportData(context.scope, context.user.id);
  });
  app.post(path, async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    const created = await createPointRecord(context.scope, context.user.id, request.body);
    return reply.code(201).send(created);
  });
  app.patch<{ Params: { id: string } }>(path + "/:id", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    return updatePointRecord(context.scope, context.user.id, request.params.id, request.body);
  });
  app.delete<{ Params: { id: string } }>(path + "/:id", async (request, reply) => {
    const context = await requireAdminContext(request, reply);
    if (!context) return reply;
    return deletePointRecord(context.scope, context.user.id, request.params.id);
  });
}
