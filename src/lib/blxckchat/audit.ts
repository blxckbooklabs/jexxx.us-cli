import * as fs from "fs";
import { ensureJexxxusDir, jexxxusFile } from "../jexxxus-cache-dir.js";

const AUDIT_LOG_PATH = jexxxusFile("blxckchat-audit.log");

export interface AuditEntry {
  timestamp: string;
  toolName: string;
  arguments: Record<string, unknown>;
  confirmed: boolean;
  outcome: "executed" | "declined" | "blocked" | "error";
  elevated?: boolean;
  resultPreview?: string;
}

const SENSITIVE_ARG_KEYS = new Set([
  "contactName",
  "asUserId",
  "playlistName",
  "notes",
  "content",
  "message",
  "body",
  "context",
  "phone",
  "email",
  "newText",
  "oldText",
  "caption",
  "command",
]);

const REDACT_PREVIEW_TOOLS = new Set([
  "account_query",
  "get_contact_message_history",
  "read_local_file",
  "list_feed_posts",
  "get_vault_asset_details",
]);

/** Redact PII from tool arguments before logging (file paths, vault terms, user IDs, free-text payloads). */
function redactArguments(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(args)) {
    if (SENSITIVE_ARG_KEYS.has(key) && value !== undefined && value !== null && value !== "") {
      redacted[key] = "[REDACTED]";
    } else {
      redacted[key] = value;
    }
  }

  if (toolName === "bible_query" && redacted.query) {
    redacted.query = "[REDACTED]";
  }

  return redacted;
}

/** Append-only JSONL audit trail of every tool call BLXCKCHAT attempts. */
export function recordAudit(entry: Omit<AuditEntry, "timestamp">): void {
  if (!ensureJexxxusDir()) return;

  const redactedArgs = redactArguments(entry.toolName, entry.arguments);
  const redactedPreview =
    entry.resultPreview !== undefined && REDACT_PREVIEW_TOOLS.has(entry.toolName)
      ? "[REDACTED]"
      : entry.resultPreview;

  const fullEntry: AuditEntry = {
    timestamp: new Date().toISOString(),
    ...entry,
    arguments: redactedArgs,
    ...(redactedPreview !== undefined ? { resultPreview: redactedPreview } : {}),
  };

  try {
    fs.appendFileSync(AUDIT_LOG_PATH, JSON.stringify(fullEntry) + "\n", {
      mode: 0o600,
    });
  } catch {
    // No writable state dir (serverless) — skip audit file.
  }
}
