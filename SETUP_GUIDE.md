# JEXXXUS CLI — Setup & Quick Start Guide

## End-User Quick Start (Zero `.env` / Zero Supabase Keys)

End users **never** need a `.env` file or any Supabase/Clerk **secret** keys. After `jexxxus auth login`, the CLI uses your Clerk session JWT with the **public** MAMAbase anon credentials baked into `@jexxxus/cli` (same values as the BLXCKBOOK / NXT web apps). Vault reads also fall back through **`https://api.jexxx.us`** when needed.

```bash
# 1. Install globally from npm (or run directly with `npx @jexxxus/cli`)
npm install -g @jexxxus/cli

# 2. Sign in with your JEXXXUS account (browser device flow via secure.jexxx.us)
jexxxus auth login

# 3. Confirm vault access (should show BLXCKBOOK / NXT / TV counts — no keys prompted)
jexxxus auth status

# 4. Connect your AI model (Anthropic, OpenAI, xAI, Gemini, or local Ollama) and launch BLXCKCHAT
jexxxus connect
jexxxus
```

In BLXCKCHAT you can ask: “show my account summary”, “list my contacts”, “who am I dating”.

### Keeping JEXXXUS CLI Up to Date
JEXXXUS CLI automatically checks GitHub for newer versions in the background (cached every 6 hours, zero startup lag) and displays an update notice when a new release is available.

```bash
# Upgrade to the latest version in one command
jexxxus update

# Check version status without installing
jexxxus update --check

# Pin a specific release if npm `latest` lags (example)
npm install -g @jexxxus/cli@1.6.10
```

Set `JEXXXUS_NO_UPDATE_CHECK=1` to disable automatic background update checks.

---

## Operator / Maintainer Setup (Direct Supabase Mode)

Only JEXXXUS ecosystem operators who run bulk CSV imports (`jexxxus import`), direct-DB health checks (`jexxxus doctor`), or self-hosted `jexxx.us-api` instances need a local `.env`:

```bash
git clone git@github.com:blxckbooklabs/jexxx.us-cli.git
cd jexxx.us-cli
npm install
cp .env.example .env
# Populate SUPABASE_URL, SUPABASE_ANON_KEY, and (operator-only) SUPABASE_KEY
npm run build
```

### Optional Local Content Overrides
Without these environment variables, every tool automatically uses the live public JEXXXUS web APIs (`bible.jexxx.us`, `veil.jexxx.us`, `tv.jexxx.us`, `docs.jexxx.us`, `api.jexxx.us`):

| Env Var | Purpose | Default Fallback |
|---|---|---|
| `JEXXXUS_API_URL` | Override JEXXXUS \| API gateway URL | `https://api.jexxx.us` |
| `JEXXXUS_ACCOUNT_API=off` | Disable gateway routing (server/direct Supabase only) | Enabled |
| `JEXXXUS_BIBLE_VAULT_PATH` | Local Bible vault clone | `https://bible.jexxx.us` |
| `JEXXXUS_VEIL_REPO_PATH` | Local VEIL repo | `https://veil.jexxx.us/feed.xml` |
| `JEXXXUS_TV_REPO_PATH` | Local JEXXXUS \| TV repo | `https://tv.jexxx.us/llms-full.txt` |
| `JEXXXUS_DOCS_SOURCE_PATH` | Local docs repo | Auto-fetched from `docs.jexxx.us` |
| `JEXXXUS_OBSIDIAN_PERSONAS_PATH` | Private Divinities persona vault (operator-only) | Built-in defaults |
