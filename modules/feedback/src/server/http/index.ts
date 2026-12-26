import type { FastifyInstance } from "fastify";
import type { FeedbackServerApplication } from "../application";
import { registerFeedbackCommandRoutes } from "./commandRoutes";
import { registerTemplateRoutes } from "./templateRoutes";
import { registerOrderRoutes } from "./orderRoutes";
import { registerFeedbackQueryRoutes } from "./queryRoutes";

export function registerFeedbackHttpRoutes(
  app: FastifyInstance,
  feedback: FeedbackServerApplication,
  mountPath: "/api/feedback" | "/api/issues",
) {
  if (mountPath === "/api/issues") {
    registerTemplateRoutes(app, feedback);
    registerOrderRoutes(app, feedback);
  }
  registerFeedbackQueryRoutes(app, feedback, mountPath);
  registerFeedbackCommandRoutes(app, feedback, mountPath);
}
