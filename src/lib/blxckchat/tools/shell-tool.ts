import { exec } from "child_process";
import { promisify } from "util";
import type { BlxckchatTool } from "./types.js";

const execAsync = promisify(exec);

/**
 * Patterns that are refused outright, regardless of user confirmation.
 * This is a defense-in-depth backstop, not the primary safety mechanism —
 * the primary mechanism is that this tool only exists in the registry when
 * the user passes --shell, and every call still requires confirmation.
 */
const BLOCKED_PATTERNS: RegExp[] = [
  /\brm\s+-(?=[a-z]*r)(?=[a-z]*f)[a-z]+\b/i, // rm -rf, rm -fr, rm -Rf, rm -rfv, etc.
  /\brm\s+(?:.*\s)?(?:-[a-z]*r[a-z]*|--recursive)\b.*(?:-[a-z]*f[a-z]*|--force)\b/i, // rm -r -f, rm --recursive --force
  /\brm\s+(?:.*\s)?(?:-[a-z]*f[a-z]*|--force)\b.*(?:-[a-z]*r[a-z]*|--recursive)\b/i, // rm -f -r, rm --force --recursive
  /\bfind\b.*\s-delete\b/i,
  /\bdrop\s+(table|database|schema)\b/i,
  /\btruncate\s+table\b/i,
  /\bgit\s+push\s+.*(--force|--force-with-lease|-f)\b/i,
  /\bgit\s+push\s+\S+\s+\+\S+/i, // git push origin +main refspec force-push
  /\b(sudo|doas)\b/i,
  /\bmkfs\b/i,
  /\bdd\s+.*\bof=/i,
  /curl.*\|\s*(sh|bash|zsh)\b/i,
  /wget.*\|\s*(sh|bash|zsh)\b/i,
  />\s*\/dev\/(sd|nvme|disk)/i,
  /\b:\(\)\{.*:\|:.*&.*\};:/, // fork bomb
];

export function isBlockedCommand(command: string): boolean {
  return BLOCKED_PATTERNS.some((pattern) => pattern.test(command));
}

/**
 * Shell execution tool. Only registered when the user passes --shell to
 * `jexxxus blxckchat` (see tools/registry.ts) — off by default. Every
 * invocation still requires interactive confirmation (see confirm.ts) on
 * top of the hard blocklist above, which cannot be overridden by confirming.
 */
const SCRUB_ENV_RE =
  /^(?:SUPABASE_|CLERK_|JEXXXUS_|HF_TOKEN|OPENAI_|XAI_|VENICE_|ABLITERATION_|ANTHROPIC_|GEMINI_|GOOGLE_API|GROQ_|DATABASE_URL|.*(?:_API_KEY|_SECRET|_TOKEN|_PASSWORD|_PRIVATE_KEY)$)/i;

function buildScrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || SCRUB_ENV_RE.test(k)) continue;
    env[k] = v;
  }
  return env;
}

const PINNED_SHELL_CWD = process.cwd();

export const shellTool: BlxckchatTool = {
  name: "run_shell",
  description:
    "Execute a shell command on the operator's local machine (opt-in --shell, per-call confirm, scrubbed env, pinned cwd). " +
    "Destructive patterns (rm -rf, DROP TABLE, git push --force, sudo, etc.) are blocked as a guardrail. " +
    "Use only when the user's request genuinely requires shell access.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to execute" },
    },
    required: ["command"],
  },
  requiresConfirmation: true,
  async execute(args: Record<string, unknown>): Promise<string> {
    const command = args.command as string;

    if (isBlockedCommand(command)) {
      return `Error: command blocked by BLXCKCHAT safety policy (destructive pattern detected): ${command}`;
    }

    try {
      const { stdout, stderr } = await execAsync(command, {
        cwd: PINNED_SHELL_CWD,
        env: buildScrubbedEnv(),
        timeout: 30_000,
        maxBuffer: 1024 * 1024,
      });
      return stderr ? `${stdout}\n[stderr]: ${stderr}` : stdout || "(no output)";
    } catch (err) {
      return `Error executing command: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
};
