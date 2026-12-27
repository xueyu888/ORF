import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { FastifyRequest } from "fastify";
import type { FeedbackReportAttachmentUpload } from "../applicationPorts";
import { createFeedbackBodySchema } from "../../contracts";
import {
  createFeedbackMultipartFieldsSchema,
  normalizeOptionalId,
  updateFeedbackReportBodySchema,
} from "./schemas";

type MultipartFilePart = {
  readonly file: Readable & { readonly truncated?: boolean };
  readonly fieldname: string;
  readonly filename: string;
  readonly mimetype: string;
  readonly type: "file";
  toBuffer(): Promise<Buffer>;
};

type MultipartFieldPart = {
  readonly fieldname: string;
  readonly type: "field";
  readonly value: unknown;
};

type MultipartPart = MultipartFilePart | MultipartFieldPart;

const feedbackReportAttachmentFileLimit = 1_000;

class FeedbackAttachmentUploadLimitError extends Error {
  readonly statusCode = 413;

  constructor(readonly maxBytes: number) {
    super("Feedback attachments exceed the configured total size limit");
    this.name = "FeedbackAttachmentUploadLimitError";
  }
}

export async function readCreateFeedbackBody(request: FastifyRequest, uploadMaxBytes: number) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.includes("multipart/form-data")) {
    const body = createFeedbackBodySchema.parse(request.body);
    return {
      input: {
        ...body,
        assigneeUserId: normalizeOptionalId(body.assigneeUserId),
        milestoneId: body.milestoneId === undefined ? undefined : normalizeOptionalId(body.milestoneId),
        projectId: body.projectId === undefined ? undefined : normalizeOptionalId(body.projectId),
        attachments: [],
      },
      dispose: async () => undefined,
    };
  }

  return readReportMultipart(request, uploadMaxBytes, (fields) => {
    const body = createFeedbackMultipartFieldsSchema.parse(fields);
    return {
      ...body,
      assigneeUserId: normalizeOptionalId(body.assigneeUserId),
      milestoneId: body.milestoneId === undefined ? undefined : normalizeOptionalId(body.milestoneId),
      projectId: body.projectId === undefined ? undefined : normalizeOptionalId(body.projectId),
    };
  });
}

export async function readUpdateReportBody(request: FastifyRequest, uploadMaxBytes: number) {
  if (!request.headers["content-type"]?.includes("multipart/form-data")) {
    return { input: updateFeedbackReportBodySchema.parse(request.body), dispose: async () => undefined };
  }
  return readReportMultipart(request, uploadMaxBytes, (fields) => updateFeedbackReportBodySchema.parse({
    ...fields, expectedVersion: /^\d+$/.test(fields.expectedVersion) ? Number(fields.expectedVersion) : undefined,
  }));
}

async function readReportMultipart<T>(request: FastifyRequest, uploadMaxBytes: number, parse: (fields: Record<string, string>) => T) {
  const fields: Record<string, string> = {};
  const attachments: FeedbackReportAttachmentUpload[] = [];
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "orf-feedback-upload-"));
  let aggregateBytes = 0;
  let attachmentIndex = 0;

  try {
    for await (const part of multipartParts(request, uploadMaxBytes, feedbackReportAttachmentFileLimit)) {
      if (part.type === "field" && typeof part.value === "string") {
        fields[part.fieldname] = part.value;
        continue;
      }
      if (part.type !== "file") continue;

      const clientId = part.fieldname.startsWith("attachment:")
        ? part.fieldname.slice("attachment:".length).trim()
        : "";
      if (!clientId) {
        for await (const _chunk of part.file) {
          // Consume unsupported file fields so multipart parsing can finish safely.
        }
        continue;
      }

      attachmentIndex += 1;
      const temporaryPath = join(temporaryDirectory, `${attachmentIndex}.upload`);
      const aggregateLimiter = new Transform({
        transform(chunk: Buffer | Uint8Array, _encoding, callback) {
          aggregateBytes += chunk.byteLength;
          if (aggregateBytes > uploadMaxBytes) {
            callback(new FeedbackAttachmentUploadLimitError(uploadMaxBytes));
            return;
          }
          callback(null, chunk);
        },
      });
      await pipeline(part.file, aggregateLimiter, createWriteStream(temporaryPath, { flags: "wx" }));
      if (part.file.truncated) {
        throw new FeedbackAttachmentUploadLimitError(uploadMaxBytes);
      }
      attachments.push({
        body: createReadStream(temporaryPath),
        clientId,
        fileName: part.filename,
        mimeType: part.mimetype,
      });
    }

    return {
      input: { ...parse(fields), attachments },
      dispose: () => rm(temporaryDirectory, { force: true, recursive: true }),
    };
  } catch (error) {
    await rm(temporaryDirectory, { force: true, recursive: true });
    throw error;
  }
}

export async function readFeedbackImportUpload(request: FastifyRequest, uploadMaxBytes: number) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.includes("multipart/form-data")) {
    return null;
  }

  let file: { body: Buffer; fileName: string; mimeType: string } | null = null;
  const fields: Record<string, string> = {};
  for await (const part of multipartParts(request, uploadMaxBytes)) {
    if (part.type === "field" && typeof part.value === "string") {
      fields[part.fieldname] = part.value;
      continue;
    }
    if (part.type === "file" && part.fieldname === "file") {
      file = {
        body: await part.toBuffer(),
        fileName: part.filename || "feedback-import.csv",
        mimeType: part.mimetype,
      };
    }
  }

  return file ? { ...file, fields } : null;
}

function multipartParts(request: FastifyRequest, uploadMaxBytes: number, files = 1): AsyncIterable<MultipartPart> {
  const requestWithMultipart = request as FastifyRequest & {
    parts?: (options: { limits: { fileSize: number; files: number } }) => AsyncIterable<MultipartPart>;
  };
  if (!requestWithMultipart.parts) {
    throw new Error("Feedback multipart request handling is not registered.");
  }
  return requestWithMultipart.parts({ limits: { fileSize: uploadMaxBytes, files } });
}
