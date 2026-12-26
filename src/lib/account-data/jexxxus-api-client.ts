import type { AccountQueryArgs, AccountSummary } from "./account-query.js";
import type { AuthenticatedAccountSession } from "./session.js";

export type AccountExportTarget = "blxckbook" | "nxt" | "all";

export interface AccountExportPayload {
  exported_at?: string;
  live?: boolean;
  source?: string;
  user?: { id: string; email: string };
  elevated?: boolean;
  blxckbook?: unknown;
  nxt?: unknown;
  tv?: unknown;
}

const DISABLED = new Set(["off", "false", "0", "disabled", "none"]);
const SAFE_HOSTNAME_RE = /^[a-z0-9.-]+$/i;
/** Fail fast when JEXXXUS | API is unreachable — avoids Vercel function timeouts. */
const API_FETCH_TIMEOUT_MS = 8_000;

/**
 * Strict allowlist validator for credential-bearing JEXXXUS service URLs.
 * Allows https://*.jexxx.us (or http(s)://localhost|127.0.0.1 for local dev)
 * and rejects embedded credentials or arbitrary third-party hosts.
 */
export function validateJexxxusServiceUrl(raw: string, envName: string): string {
  const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (url.username || url.password) {
    throw new Error(`${envName} must not contain embedded credentials.`);
  }
  const host = url.hostname.toLowerCase();
  if (!SAFE_HOSTNAME_RE.test(host)) {
    throw new Error(`${envName} contains an invalid hostname.`);
  }
  const isLocal = host === "localhost" || host === "127.0.0.1";
  const isJexxxus = host === "jexxx.us" || host.endsWith(".jexxx.us");
  if (!isJexxxus && !isLocal) {
    throw new Error(
      `${envName} must target https://*.jexxx.us (or localhost/127.0.0.1 for dev); got ${host}.`,
    );
  }
  if (url.protocol !== "https:" && !isLocal) {
    throw new Error(`${envName} must use https:// (got ${url.protocol}//${url.host}).`);
  }
  return url.toString().replace(/\/$/, "");
}

export function getJexxxusApiBaseUrl(): string | null {
  const flag = process.env.JEXXXUS_ACCOUNT_API?.trim().toLowerCase();
  if (flag && DISABLED.has(flag)) return null;

  const url =
    process.env.JEXXXUS_API_URL?.trim() ||
    process.env.JEXXXUS_ACCOUNT_API_URL?.trim() ||
    "https://api.jexxx.us";

  if (DISABLED.has(url.toLowerCase())) return null;
  return validateJexxxusServiceUrl(url, "JEXXXUS_API_URL");
}

async function resolveAccessToken(
  session: AuthenticatedAccountSession,
): Promise<string> {
  if (session.resolveAccessToken) {
    const token = await session.resolveAccessToken();
    if (token) return token;
  }
  const token = session.creds.accessToken?.trim();
  if (!token) {
    throw new Error("No Clerk access token available for JEXXXUS | API.");
  }
  return token;
}

async function accountApiFetch<T>(
  session: AuthenticatedAccountSession,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const base = getJexxxusApiBaseUrl();
  if (!base) {
    throw new Error("JEXXXUS | API routing is disabled (JEXXXUS_ACCOUNT_API=off).");
  }

  const token = await resolveAccessToken(session);
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("Accept", "application/json");
  if (init?.body && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }

  let response: Response;
  try {
    response = await fetch(`${base}${path}`, {
      ...init,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(API_FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cannot reach JEXXXUS | API at ${base} (${detail}). ` +
        "Falling back to direct MAMAbase RLS with your Clerk session when available.",
    );
  }

  const text = await response.text();
  if (!response.ok) {
    throw new Error(
      `JEXXXUS | API ${response.status}${text ? `: ${text.slice(0, 240)}` : ""}`,
    );
  }

  if (!text.trim()) {
    throw new Error(`JEXXXUS | API returned empty body for ${path}.`);
  }

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`JEXXXUS | API returned non-JSON for ${path}.`);
  }
}

export async function fetchAccountSummaryViaApi(
  session: AuthenticatedAccountSession,
  asUserId?: string,
): Promise<AccountSummary> {
  const qs = asUserId ? `?asUserId=${encodeURIComponent(asUserId)}` : "";
  const payload = await accountApiFetch<{
    data: AccountSummary;
  }>(session, `/api/v1/account/summary${qs}`);
  if (!payload?.data) {
    throw new Error("JEXXXUS | API summary response missing data.");
  }
  return payload.data;
}

export async function executeAccountQueryViaApi(
  session: AuthenticatedAccountSession,
  args: AccountQueryArgs,
): Promise<string> {
  const payload = await accountApiFetch<{
    result?: string;
    data?: unknown;
    action?: string;
  }>(session, "/api/v1/account/query", {
    method: "POST",
    body: JSON.stringify(args),
  });

  if (typeof payload.result === "string") return payload.result;
  if (payload.data !== undefined) {
    return JSON.stringify(payload.data, null, 2);
  }
  return JSON.stringify(payload, null, 2);
}

export async function fetchAccountExportViaApi(
  session: AuthenticatedAccountSession,
  options: {
    target: AccountExportTarget;
    includeTv?: boolean;
    asUserId?: string;
  },
): Promise<AccountExportPayload> {
  const params = new URLSearchParams();
  params.set("target", options.target);
  if (options.includeTv) {
    params.set("includeTv", "true");
  }
  if (options.asUserId?.trim()) {
    params.set("asUserId", options.asUserId.trim());
  }

  return accountApiFetch<AccountExportPayload>(
    session,
    `/api/v1/account/export?${params.toString()}`,
  );
}

/**
 * Execute an authenticated BLXCKCHAT/vault write tool remotely via JEXXXUS | API
 * (`POST /api/v1/tools/execute`) using only the user's Clerk Bearer JWT — no
 * local Supabase keys or `.env` required on the end-user machine.
 */
export async function executeToolViaApi(
  session: AuthenticatedAccountSession,
  tool: string,
  args: Record<string, unknown>,
  confirm = false,
): Promise<string> {
  const payload = await accountApiFetch<{
    ok?: boolean;
    result?: string;
    message?: string;
    error?: string;
  }>(session, "/api/v1/tools/execute", {
    method: "POST",
    body: JSON.stringify({ tool, args, confirm }),
  });

  if (typeof payload.result === "string") return payload.result;
  if (typeof payload.message === "string") return payload.message;
  return JSON.stringify(payload, null, 2);
}

/**
 * Sync a local BLXCKBOOK export payload through JEXXXUS | API (`POST /api/v1/account/sync`)
 * using only the user's Clerk Bearer JWT (zero local Supabase keys).
 */
export async function syncBlxckbookExportViaApi(
  session: AuthenticatedAccountSession,
  blxckbook: { contacts?: unknown[]; journal_entries?: unknown[] },
): Promise<string> {
  const payload = await accountApiFetch<{
    ok?: boolean;
    summary?: string;
    message?: string;
  }>(session, "/api/v1/account/sync", {
    method: "POST",
    body: JSON.stringify({ blxckbook }),
  });

  if (typeof payload.summary === "string") return payload.summary;
  if (typeof payload.message === "string") return payload.message;
  return JSON.stringify(payload, null, 2);
}