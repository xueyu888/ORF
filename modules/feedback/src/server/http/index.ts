import type { FastifyInstance } from "fastify";
import type { FeedbackServerApplication } from "../application";
import { registerFeedbackCommandRoutes } from "./commandRoutes";
import { registerFeedbackQueryRoutes } from "./queryRoutes";

export function registerFeedbackHttpRoutes(
  app: FastifyInstance,
  feedback: FeedbackServerApplication,
  mountPath: "/api/feedback" | "/api/issues",
) {
  registerFeedbackQueryRoutes(app, feedback, mountPath);
  if (mountPath === "/api/feedback") registerFeedbackCommandRoutes(app, feedback);
}
