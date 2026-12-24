import type { FastifyInstance } from "fastify";
import type { FeedbackServerApplication } from "../application";
import { registerFeedbackCommandRoutes } from "./commandRoutes";
import { registerFeedbackQueryRoutes } from "./queryRoutes";

export function registerFeedbackHttpRoutes(app: FastifyInstance, feedback: FeedbackServerApplication) {
  registerFeedbackQueryRoutes(app, feedback);
  registerFeedbackCommandRoutes(app, feedback);
}
