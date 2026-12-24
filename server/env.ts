import "dotenv/config";
import { z } from "zod";

const postgresUrl = z.string().startsWith("postgresql://");
const booleanString = (defaultValue: "true" | "false") =>
  z.enum(["true", "false"]).default(defaultValue).transform((value) => value === "true");
const optionalSecret = z.string().trim().min(16).optional();
const optionalUrl = z
  .union([z.string().trim().url(), z.literal("").transform(() => undefined)])
  .optional();

const envSchema = z.object({
  DATABASE_URL: postgresUrl.optional(),
  REMOTE_DATABASE_URL: postgresUrl.optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(4),
  DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  DATABASE_QUERY_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  DATABASE_IDLE_TIMEOUT_MS: z.coerce.number().int().positive().default(10_000),
  SERVER_HOST: z.string().default("0.0.0.0"),
  SERVER_PORT: z.coerce.number().int().positive().default(8787),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  ORF_APP_URL: z.string().url().default("http://127.0.0.1:5173"),
  ORY_PUBLIC_URL: z.string().url().default("http://127.0.0.1:4433"),
  ORY_ADMIN_URL: z.string().url().optional(),
  OBJECT_STORAGE_DRIVER: z.enum(["s3"]).default("s3"),
  OBJECT_STORAGE_ENDPOINT: z.string().url().default("http://127.0.0.1:9000"),
  OBJECT_STORAGE_REGION: z.string().trim().min(1).default("us-east-1"),
  OBJECT_STORAGE_BUCKET: z.string().trim().min(1).default("orf-comment-attachments"),
  OBJECT_STORAGE_ACCESS_KEY: z.string().trim().min(1).default("orf-dev-minio"),
  OBJECT_STORAGE_SECRET_KEY: z.string().trim().min(1).default("orf-dev-minio-secret"),
  OBJECT_STORAGE_FORCE_PATH_STYLE: z.coerce.boolean().default(true),
  ORF_INFRA_UPLOAD_MAX_BYTES: z.coerce.number().int().positive().default(10 * 1024 * 1024 * 1024),
  OBJECT_STORAGE_UPLOAD_MAX_BYTES: z.coerce.number().int().positive().default(10 * 1024 * 1024),
  ORF_DRIVE_PREVIEW_MAX_BYTES: z.coerce.number().int().positive().default(50 * 1024 * 1024),
  ORF_DRIVE_PREVIEW_LIBREOFFICE_BIN: z.string().trim().min(1).default("soffice"),
  ORF_DRIVE_PREVIEW_CONVERSION_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  ORF_PUSH_ENABLED: booleanString("false"),
  ORF_PUSH_CONTENT_MODE: z.enum(["private", "preview"]).default("private"),
  ORF_FIREBASE_SERVICE_ACCOUNT_JSON: z.string().optional(),
  ORF_FIREBASE_SERVICE_ACCOUNT_PATH: z.string().optional(),
  ORF_FIREBASE_HTTP_PROXY: z.string().url().optional(),
  ORF_VIVO_PUSH_ENABLED: booleanString("false"),
  ORF_VIVO_PUSH_API_BASE_URL: z.string().url().default("https://api-push.vivo.com.cn"),
  ORF_VIVO_PUSH_APP_ID: z.string().trim().optional(),
  ORF_VIVO_PUSH_APP_KEY: z.string().trim().optional(),
  ORF_VIVO_PUSH_APP_SECRET: z.string().trim().optional(),
  ORF_CLIENT_UPDATE_PUSH_ENABLED: booleanString("true"),
  ORF_CLIENT_UPDATE_PUSH_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(10 * 60 * 1000),
  ORF_CLIENT_UPDATE_ASSET_DIR: z.string().trim().min(1).default(".orf/client-updates"),
  ORF_SETTINGS_DATA_DIR: z.string().trim().min(1).default(".orf/settings"),
  ORF_CLIENT_UPDATE_DOWNLOAD_BASE_URL: optionalUrl,
  ORF_CLIENT_UPDATE_PUBLISH_SECRET: optionalSecret,
  ORF_NOTIFICATION_DELIVERY_RETRY_INTERVAL_MS: z.coerce.number().int().positive().default(60 * 1000),
  ORF_E2E_NOTIFICATION_ISOLATION_ENABLED: booleanString("false"),
  ORF_E2E_NOTIFICATION_VIEWER_EMAILS: z.string().trim().optional().default(""),
  ORF_CHAT_PUSH_RETRY_INTERVAL_MS: z.coerce.number().int().positive().default(15 * 1000),
  ORF_REESTIMATE_AUTO_FREEZE_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(5 * 60 * 1000),
  ORF_CLIENT_UPDATE_BROADCAST_SECRET: optionalSecret,
  ORF_LOCAL_SETTLEMENT_SERVICE_URL: z.string().url().default("http://127.0.0.1:8799"),
  ORF_LOCAL_SETTLEMENT_SERVICE_TOKEN: optionalSecret,
  ORF_LOCAL_SETTLEMENT_TIMEOUT_MS: z.coerce.number().int().positive().default(5_000),
  ORF_LLM_BASE_URL: optionalUrl,
  ORF_LLM_API_KEY: z.string().trim().optional().default(""),
  ORF_LLM_MODEL: z.string().trim().optional().default(""),
  ORF_LLM_TIMEOUT_MS: z.coerce.number().int().positive().default(8_000),
  AGENT_LLM_BASE_URL: optionalUrl,
  AGENT_LLM_API_KEY: z.string().trim().optional().default(""),
  AGENT_LLM_MODEL: z.string().trim().optional().default(""),
  AUTO_CLASSIFY_MODEL_API_URL: optionalUrl,
  AUTO_CLASSIFY_MODEL_API_KEY: z.string().trim().optional().default(""),
  AUTO_CLASSIFY_MODEL_NAME: z.string().trim().optional().default(""),
  CHAT_MODEL_API_URL: optionalUrl,
  CHAT_MODEL_API_KEY: z.string().trim().optional().default(""),
  CHAT_MODEL_NAME: z.string().trim().optional().default(""),
  ORF_WORK_LOG_REMINDER_ENABLED: booleanString("false"),
  ORF_WORK_LOG_REMINDER_TIME_ZONE: z.string().trim().min(1).default("Asia/Shanghai"),
  ORF_WORK_LOG_REMINDER_HOUR: z.coerce.number().int().min(0).max(23).default(17),
  ORF_WORK_LOG_REMINDER_MINUTE: z.coerce.number().int().min(0).max(59).default(20),
  ORF_WORK_LOG_REMINDER_END_HOUR: z.coerce.number().int().min(0).max(24).default(24),
  ORF_WORK_LOG_REMINDER_END_MINUTE: z.coerce.number().int().min(0).max(59).default(0),
  ORF_WORK_LOG_REMINDER_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(60 * 1000),
  ORF_WORK_LOG_REMINDER_SNOOZE_MINUTES: z.coerce.number().int().positive().default(10),
  ORF_WORK_LOG_REMINDER_WINDOW_DAYS: z.coerce.number().int().positive().max(31).default(7),
  ORF_FEEDBACK_DAILY_DIGEST_ENABLED: booleanString("true"),
  ORF_FEEDBACK_DAILY_DIGEST_TIME_ZONE: z.string().trim().min(1).default("Asia/Shanghai"),
  ORF_FEEDBACK_DAILY_DIGEST_HOUR: z.coerce.number().int().min(0).max(23).default(8),
  ORF_FEEDBACK_DAILY_DIGEST_MINUTE: z.coerce.number().int().min(0).max(59).default(0),
  ORF_FEEDBACK_DAILY_DIGEST_POLL_INTERVAL_MS: z.coerce.number().int().positive().default(60 * 1000),
}).transform((value, context) => {
  const databaseUrl = value.DATABASE_URL ?? value.REMOTE_DATABASE_URL;

  if (!databaseUrl) {
    context.addIssue({
      code: "custom",
      message: "DATABASE_URL or REMOTE_DATABASE_URL is required",
      path: ["DATABASE_URL"],
    });
    return z.NEVER;
  }
  if (value.ORF_WORK_LOG_REMINDER_END_HOUR === 24 && value.ORF_WORK_LOG_REMINDER_END_MINUTE !== 0) {
    context.addIssue({
      code: "custom",
      message: "ORF_WORK_LOG_REMINDER_END_MINUTE must be 0 when ORF_WORK_LOG_REMINDER_END_HOUR is 24",
      path: ["ORF_WORK_LOG_REMINDER_END_MINUTE"],
    });
    return z.NEVER;
  }

  return {
    ...value,
    DATABASE_URL: databaseUrl,
  };
});

export const env = envSchema.parse(process.env);
