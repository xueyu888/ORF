import type { FastifyInstance } from "fastify";
import { readLegacyLedger } from "../archive/legacyLedger";
import { requireUserScopeContext } from "../auth/accessPolicy";

export function registerArchiveRoutes(app: FastifyInstance) {
  app.get("/api/archive/legacy-ledger", async (request, reply) => {
    reply.header("Cache-Control", "private, no-store");
    const context = await requireUserScopeContext(request, reply);
    if (!context) return reply;
    const ledger = await readLegacyLedger(context.scope, context.user.id);
    if (!ledger) return reply.code(403).send({ error: "无权查看该团队历史积分" });
    return ledger;
  });
}
