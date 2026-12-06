/**
 * Public MAMAbase (Supabase) client config — same values shipped in
 * dxsh.blxckbook.jexxx.us / dxsh.nxt.jexxx.us browser bundles and
 * jexxx.us-desktop `kingdom-env.ts`.
 *
 * RLS + the signed-in user's Clerk JWT scope vault access. Never bundle
 * SUPABASE_KEY / service-role here.
 *
 * End users of `@jexxxus/cli` get these automatically via `loadUserEnv()` so
 * `jexxxus auth login` is enough — no local `.env` and no operator keys.
 */
export const MAMABASE_SUPABASE_URL =
  "https://yhemdcbzdangqkthqfsd.supabase.co" as const;

export const MAMABASE_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InloZW1kY2J6ZGFuZ3FrdGhxZnNkIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Njc5ODkxMTAsImV4cCI6MjA4MzU2NTExMH0.wha-yDwilbLKo3nXk1bYoDMsQfBKRw_YPhpeAmHtYzU" as const;

/** Opt out of baked defaults (tests / self-hosted operators). */
export function mamabaseDefaultsDisabled(): boolean {
  const flag = process.env.JEXXXUS_DISABLE_MAMABASE_DEFAULTS?.trim().toLowerCase();
  return flag === "1" || flag === "true" || flag === "yes" || flag === "on";
}
