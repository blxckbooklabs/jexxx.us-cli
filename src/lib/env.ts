import * as dotenv from 'dotenv';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import {
  MAMABASE_SUPABASE_ANON_KEY,
  MAMABASE_SUPABASE_URL,
  mamabaseDefaultsDisabled,
} from './mamabase-defaults.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export type OperatorEnv = {
  supabaseUrl: string;
  supabaseKey: string;
};

function validateSupabaseUrl(raw: string): string {
  const url = new URL(raw);
  if (url.username || url.password) {
    throw new Error("SUPABASE_URL must not contain embedded credentials.");
  }
  const host = url.hostname.toLowerCase();
  const isLocal = host === "localhost" || host === "127.0.0.1";
  const isAllowed =
    isLocal ||
    host.endsWith(".supabase.co") ||
    host.endsWith(".supabase.in") ||
    host === "jexxx.us" ||
    host.endsWith(".jexxx.us");
  if (!isAllowed) {
    throw new Error(
      `SUPABASE_URL must point to *.supabase.co, *.jexxx.us, or localhost (got ${host}).`,
    );
  }
  if (url.protocol !== "https:" && !isLocal) {
    throw new Error(`SUPABASE_URL must use https:// (got ${url.protocol}//${url.host}).`);
  }
  return url.origin;
}

export function loadOperatorEnv(envPath = resolve(__dirname, '../../.env')): OperatorEnv | null {
  dotenv.config({ path: envPath, quiet: true });

  const supabaseUrl = process.env.SUPABASE_URL?.trim() ?? '';
  const supabaseKey = process.env.SUPABASE_KEY?.trim() ?? '';

  if (!supabaseUrl || !supabaseKey) {
    return null;
  }

  return { supabaseUrl: validateSupabaseUrl(supabaseUrl), supabaseKey };
}

export type UserEnv = {
  supabaseUrl: string;
  supabaseAnonKey: string;
  /** True when URL/anon came from baked MAMAbase defaults (no local .env). */
  fromDefaults?: boolean;
};

/**
 * Anon key + user-JWT env, distinct from OperatorEnv's service-role key.
 * This is the *public* anon key (same one shipped to dxsh.blxckbook.jexxx.us
 * / dxsh.nxt.jexxx.us browser bundles as VITE_SUPABASE_ANON_KEY) — safe to
 * read from a plain .env since RLS, not secrecy of this key, is what
 * scopes access. Never conflate this with SUPABASE_KEY (service role,
 * bypasses RLS) from loadOperatorEnv() above.
 *
 * When no local env is set, falls back to baked MAMAbase public defaults so
 * end users only need `jexxxus auth login` (same posture as jexxx.us-desktop).
 */
function firstNonEmpty(...values: Array<string | undefined>): string {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return '';
}

export function loadUserEnv(envPath = resolve(__dirname, '../../.env')): UserEnv | null {
  dotenv.config({ path: envPath, quiet: true });

  const supabaseUrl = firstNonEmpty(
    process.env.SUPABASE_URL,
    process.env.VITE_SUPABASE_URL,
    process.env.NEXT_PUBLIC_SUPABASE_URL,
  );
  const supabaseAnonKey = firstNonEmpty(
    process.env.SUPABASE_ANON_KEY,
    process.env.VITE_SUPABASE_ANON_KEY,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  );

  if (supabaseUrl && supabaseAnonKey) {
    return { supabaseUrl: validateSupabaseUrl(supabaseUrl), supabaseAnonKey, fromDefaults: false };
  }

  if (!mamabaseDefaultsDisabled()) {
    return {
      supabaseUrl: MAMABASE_SUPABASE_URL,
      supabaseAnonKey: MAMABASE_SUPABASE_ANON_KEY,
      fromDefaults: true,
    };
  }

  return null;
}

/** Human-readable reason when loadUserEnv() returns null (for TUI / account_query). */
export function describeMissingUserEnv(): string {
  dotenv.config({ path: resolve(__dirname, '../../.env'), quiet: true });
  const hasUrl = Boolean(
    firstNonEmpty(
      process.env.SUPABASE_URL,
      process.env.VITE_SUPABASE_URL,
      process.env.NEXT_PUBLIC_SUPABASE_URL,
    ),
  );
  const hasAnon = Boolean(
    firstNonEmpty(
      process.env.SUPABASE_ANON_KEY,
      process.env.VITE_SUPABASE_ANON_KEY,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    ),
  );

  if (process.env.JEXXXUS_EMBEDDED === "1") {
    return (
      "Missing MAMAbase public credentials in the embedded JEXXXUS | CLI session. " +
      "Restart the app or sign in again — the desktop shell should inject SUPABASE_URL " +
      "and SUPABASE_ANON_KEY automatically."
    );
  }

  if (mamabaseDefaultsDisabled() && !hasUrl && !hasAnon) {
    return (
      "MAMAbase defaults are disabled (JEXXXUS_DISABLE_MAMABASE_DEFAULTS) and no " +
      "SUPABASE_URL / SUPABASE_ANON_KEY are set. Re-enable defaults, or set the public " +
      "anon credentials (same as VITE_SUPABASE_* in dxsh.blxckbook.jexxx.us)."
    );
  }

  if (!hasUrl && !hasAnon) {
    return (
      "Could not resolve MAMAbase public credentials. Sign in with `jexxxus auth login` — " +
      "the CLI ships public SUPABASE_URL + SUPABASE_ANON_KEY defaults (RLS-scoped by your Clerk JWT). " +
      "Operators may also set them in jexxx.us-cli/.env."
    );
  }
  if (!hasAnon) {
    return (
      "Missing SUPABASE_ANON_KEY. Add the public anon key (not SUPABASE_KEY service role) — " +
      "same value as VITE_SUPABASE_ANON_KEY in dxsh.blxckbook.jexxx.us/.env — or unset " +
      "JEXXXUS_DISABLE_MAMABASE_DEFAULTS to use the baked-in MAMAbase defaults."
    );
  }
  return "Missing SUPABASE_URL. Set it in .env or use baked MAMAbase defaults.";
}
