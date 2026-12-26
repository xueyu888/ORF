import { ApiError, apiJson, type AuthSession } from "./apiClient";
import type { OrfUser } from "../types/orf";

const AUTH_SESSION_TIMEOUT_MS = 8000;
const AUTH_PASSWORD_TIMEOUT_MS = 2000;
const LOGOUT_PUSH_REVOKE_TIMEOUT_MS = 1_500;
const LOGOUT_BACKGROUND_CACHE_REDIRECT_WAIT_MS = 400;

function waitWithTimeout(task: Promise<unknown>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    void task.then(finish, finish);
  });
}

export async function executeLogoutTeardown(options: {
  backgroundCacheCleanup: Promise<unknown>;
  backgroundCacheRedirectWaitMs?: number;
  pushRevokeTimeoutMs?: number;
  redirectToAuth: () => void;
  revokePushNotifications: () => Promise<unknown>;
  revokeServerSession: () => Promise<unknown>;
}): Promise<void> {
  const pushRevokeTimeoutMs = options.pushRevokeTimeoutMs ?? LOGOUT_PUSH_REVOKE_TIMEOUT_MS;
  const backgroundCacheRedirectWaitMs =
    options.backgroundCacheRedirectWaitMs ?? LOGOUT_BACKGROUND_CACHE_REDIRECT_WAIT_MS;

  // Revoke push registration first while the authenticated cookie is still active,
  // bounded by a timeout so native plugin stalls cannot delay server logout.
  await waitWithTimeout(
    Promise.resolve().then(() => options.revokePushNotifications()).catch(() => undefined),
    pushRevokeTimeoutMs,
  );

  // Never make browser Cache Storage cleanup a precondition for /api/auth/logout.
  try {
    await options.revokeServerSession();
  } catch {
    // Proceed to local redirect even when server logout request fails.
  }

  // Give the already-started Cache Storage cleanup a short bounded window before navigating away.
  await waitWithTimeout(
    options.backgroundCacheCleanup.catch(() => undefined),
    backgroundCacheRedirectWaitMs,
  );

  options.redirectToAuth();
}

export type AuthResult = { ok: true; user: OrfUser } | { ok: false; message: string };
export type ApiAuthenticationExpiryConfirmation = "authenticated" | "expired" | "unavailable";
export async function fetchCurrentAuthSession() {
  return apiJson<AuthSession>("/api/auth/session", {
    signal: AbortSignal.timeout(AUTH_SESSION_TIMEOUT_MS),
  });
}

export async function authenticateWithPasswordRequest(
  path: "/api/auth/login" | "/api/auth/registration",
  body: unknown,
): Promise<AuthResult> {
  try {
    const session = await apiJson<AuthSession>(path, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(AUTH_PASSWORD_TIMEOUT_MS),
    });
    if (!session.authenticated) {
      return { ok: false, message: "认证服务没有返回登录会话" };
    }
    return { ok: true, user: session.user };
  } catch (error) {
    return { ok: false, message: authFailureMessage(error, path === "/api/auth/login" ? "login" : "registration") };
  }
}

export function authFailureMessage(error: unknown, action: "login" | "registration") {
  if (error instanceof DOMException && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return "认证服务暂时不可用，请联系管理员。";
  }

  if (error instanceof ApiError) {
    if (error.status === 401) {
      return "账号或密码不正确";
    }

    if (error.status === 403 && action === "login") {
      return error.message || "账号未加入当前默认团队，请联系管理员。";
    }

    if (error.status === 400) {
      if (action === "registration" && error.message && error.message !== "Registration failed") {
        return error.message;
      }

      return action === "registration" ? "注册失败，请检查邮箱和密码" : "账号或密码不正确";
    }

    if (error.status === 502 || error.status === 503 || error.status === 504) {
      return error.message || "认证服务暂时不可用，请联系管理员。";
    }
  }

  return "无法连接后端服务，请确认服务已启动";
}

export async function confirmApiAuthenticationExpiredSession(input: {
  loadSession: () => Promise<AuthSession>;
  setAuthConnectionError: (error: string | null) => void;
  setCurrentUser: (user: OrfUser | null) => void;
}): Promise<ApiAuthenticationExpiryConfirmation> {
  let session: AuthSession;
  try {
    session = await input.loadSession();
  } catch (error) {
    input.setAuthConnectionError(authFailureMessage(error, "login"));
    return "unavailable";
  }
  input.setAuthConnectionError(null);
  input.setCurrentUser(session.user);
  return session.authenticated ? "authenticated" : "expired";
}
