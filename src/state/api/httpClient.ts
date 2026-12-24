export type ApiUploadProgress = {
  lengthComputable: boolean;
  loadedBytes: number;
  percent: number | null;
  timestampMs: number;
  totalBytes: number | null;
};

export type ApiEnvelope<T> = {
  code: number;
  message: string;
  data: T;
};

export type AuthExpiredHandler = (detail: { path: string; status: number }) => void;

export const API_AUTHENTICATION_EXPIRED_EVENT = "orf:api-authentication-expired";

const authExpiredHandlers = new Set<AuthExpiredHandler>();

export function onApiAuthenticationExpired(handler: AuthExpiredHandler): () => void {
  authExpiredHandlers.add(handler);
  return () => {
    authExpiredHandlers.delete(handler);
  };
}

export class ApiError extends Error {
  status: number;
  path: string;

  constructor(status: number, path: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.path = path;
  }
}

function defaultApiErrorMessage(status: number, path: string) {
  if (status === 502 || status === 503 || status === 504) {
    return "服务暂时不可用，请稍后重试";
  }
  if (status >= 500) {
    return "服务端暂时出错，请稍后重试";
  }
  return `API ${status}: ${path}`;
}

function textPayloadLooksLikeHtmlErrorPage(payload: string) {
  return /<!doctype\s+html|<html[\s>]|<body[\s>]|<\/html>/i.test(payload);
}

function apiErrorMessage(payload: unknown, status: number, path: string) {
  if (status === 401 && !path.startsWith("/api/auth/")) {
    return "登录已失效，请重新登录";
  }

  if (payload && typeof payload === "object" && "error" in payload) {
    const error = (payload as { error?: unknown }).error;
    if (typeof error === "string" && error.trim()) {
      return error;
    }
  }

  if (typeof payload === "string" && payload.trim()) {
    if (textPayloadLooksLikeHtmlErrorPage(payload) || status >= 500) {
      return defaultApiErrorMessage(status, path);
    }
    return payload.trim();
  }

  return defaultApiErrorMessage(status, path);
}

function emitAuthenticationExpired(path: string, status: number) {
  if (status !== 401 || path.startsWith("/api/auth/")) {
    return;
  }

  for (const handler of [...authExpiredHandlers]) {
    handler({ path, status });
  }

  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(API_AUTHENTICATION_EXPIRED_EVENT, { detail: { path } }));
  }
}

async function readErrorPayload(response: Response) {
  const contentType = response.headers.get("content-type") ?? "";
  try {
    return contentType.includes("application/json") ? await response.json() : await response.text();
  } catch {
    return "";
  }
}

function parseXhrPayload(xhr: XMLHttpRequest) {
  const contentType = xhr.getResponseHeader("content-type") ?? "";
  const text = typeof xhr.responseText === "string" ? xhr.responseText : "";
  if (!contentType.includes("application/json")) return text;

  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return text;
  }
}

export async function apiJson<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  if (init?.body && !headers.has("Content-Type") && !(init.body instanceof FormData)) {
    headers.set("Content-Type", "application/json");
  }

  const response = await fetch(path, {
    ...init,
    headers,
    credentials: "include",
  });

  if (!response.ok) {
    const payload = await readErrorPayload(response);
    emitAuthenticationExpired(path, response.status);
    throw new ApiError(response.status, path, apiErrorMessage(payload, response.status, path));
  }

  return response.json() as Promise<T>;
}

export async function apiRequest(path: string, init?: RequestInit): Promise<void> {
  await apiJson<unknown>(path, init);
}

export function uploadFormDataJson<T>(
  path: string,
  formData: FormData,
  options: { method?: "POST" | "PUT" | "PATCH"; onProgress?: (progress: ApiUploadProgress) => void; signal?: AbortSignal } = {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open(options.method ?? "POST", path);
    xhr.withCredentials = true;

    if (options.onProgress) {
      xhr.upload.onprogress = (event) => {
        const totalBytes = event.lengthComputable && event.total > 0 ? event.total : null;
        options.onProgress?.({
          lengthComputable: event.lengthComputable,
          loadedBytes: event.loaded,
          percent: totalBytes ? Math.max(0, Math.min(100, (event.loaded / totalBytes) * 100)) : null,
          timestampMs: globalThis.performance?.now?.() ?? Date.now(),
          totalBytes,
        });
      };
    }

    xhr.onload = () => {
      const payload = parseXhrPayload(xhr);
      if (xhr.status < 200 || xhr.status >= 300) {
        emitAuthenticationExpired(path, xhr.status);
        reject(new ApiError(xhr.status, path, apiErrorMessage(payload, xhr.status, path)));
        return;
      }
      resolve(payload as T);
    };
    xhr.onerror = () => reject(new ApiError(0, path, "网络请求失败"));
    xhr.onabort = () => reject(new ApiError(0, path, "上传已取消"));
    if (options.signal) {
      const abort = () => xhr.abort();
      options.signal.addEventListener("abort", abort, { once: true });
      xhr.onloadend = () => options.signal?.removeEventListener("abort", abort);
    }
    xhr.send(formData);
  });
}
