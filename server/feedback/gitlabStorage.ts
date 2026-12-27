import { createFeedbackGitLabStorage } from "@orf/feedback-module/server";
import { db } from "../db/client";

export const feedbackGitLabStorage = createFeedbackGitLabStorage(db);
