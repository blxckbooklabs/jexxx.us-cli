import type { BlxckchatTool } from "./types.js";
import { resolveAuthenticatedAccountSession } from "../../account-data/session.js";
import {
  listNotifications,
  connectContactBack,
  getRelationshipTier,
} from "../../account-data/connections.js";
import {
  markNotificationsRead,
  getPointLedgerSummary,
} from "../../account-data/mutations.js";
import { executeToolViaApi } from "../../account-data/jexxxus-api-client.js";

function shouldProxyViaApi(session: { mode?: string }): boolean {
  return session.mode === "api";
}

export const listNotificationsTool: BlxckchatTool = {
  name: "list_notifications",
  description:
    "List the signed-in user's contact-connection notifications (someone added them on JEXXXUS), " +
    "pending event invites, and pending collaborative journal invites. Read-only. Requires /auth login. " +
    "Each contact notification is pre-checked against the user's own contacts and marked already-connected " +
    "or not — always check this flag before offering to connect_contact_back. For pending journal " +
    "collaboration invites, use manage_journal_collaboration(action='accept'|'decline', inviteId).",
  parameters: { type: "object", properties: {} },
  requiresConfirmation: false,
  async execute(): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    if (shouldProxyViaApi(resolved.session)) {
      return executeToolViaApi(resolved.session, "list_notifications", {}, false);
    }

    const { contactNotifications, pendingInvites, pendingJournalInvites } =
      await listNotifications(resolved.session);

    if (
      contactNotifications.length === 0 &&
      pendingInvites.length === 0 &&
      pendingJournalInvites.length === 0
    ) {
      return "No notifications or pending invites.";
    }

    const lines: string[] = [];
    if (contactNotifications.length > 0) {
      lines.push("Contact notifications:");
      for (const n of contactNotifications) {
        const status = n.alreadyConnected
          ? "[already connected — do not offer to reconnect]"
          : n.read
            ? ""
            : "[unread] ";
        lines.push(
          `  • ${status}${n.actor_name} added you (actor_user_id: ${n.actor_user_id}) — ${n.created_at}`,
        );
      }
    }
    if (pendingInvites.length > 0) {
      lines.push("Pending event invites:");
      for (const inv of pendingInvites) {
        lines.push(
          `  • "${inv.title}" from ${inv.organizer_name} on ${inv.event_date}${inv.location ? ` at ${inv.location}` : ""} (invite id: ${inv.id})`,
        );
      }
    }
    if (pendingJournalInvites.length > 0) {
      lines.push("Pending collaborative journal invites:");
      for (const jinv of pendingJournalInvites) {
        lines.push(
          `  • "${jinv.journal_title}" from ${jinv.owner_name} (invite id: ${jinv.id}, journal id: ${jinv.journal_id}) — accept via manage_journal_collaboration`,
        );
      }
    }
    return lines.join("\n");
  },
};

export const connectContactBackTool: BlxckchatTool = {
  name: "connect_contact_back",
  description:
    "Connect back with a Clerk user who added the signed-in user as a contact (from " +
    "list_notifications output — pass their actor_user_id and actor_name). Merge-aware: if an " +
    "existing unlinked (dummy/manual) contact with the same name already exists, this merges " +
    "into it rather than creating a duplicate — the exact bug class that silently drops the " +
    "ecosystem connection when merged the other way around. Also restores any previously " +
    "archived relationship points and notifies the other user back. Requires /auth login.",
  parameters: {
    type: "object",
    properties: {
      actorUserId: { type: "string", description: "Clerk user id from list_notifications" },
      actorName: { type: "string", description: "Display name from list_notifications" },
      actorAvatarUrl: { type: "string", description: "Optional avatar URL from list_notifications" },
    },
    required: ["actorUserId", "actorName"],
  },
  requiresConfirmation: true,
  async execute(args: Record<string, unknown>): Promise<string> {
    const actorUserId = String(args.actorUserId ?? "").trim();
    const actorName = String(args.actorName ?? "").trim();
    if (!actorUserId || !actorName) {
      return "Error: actorUserId and actorName are required (from list_notifications output).";
    }

    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    if (shouldProxyViaApi(resolved.session)) {
      return executeToolViaApi(resolved.session, "connect_contact_back", args, true);
    }

    const actorAvatarUrl = typeof args.actorAvatarUrl === "string" ? args.actorAvatarUrl : undefined;
    const result = await connectContactBack(resolved.session, actorUserId, actorName, actorAvatarUrl);
    return result.message;
  },
};

export const getRelationshipStatusTool: BlxckchatTool = {
  name: "get_relationship_status",
  description:
    "Get the signed-in user's current relationship tier and points total with a Clerk-linked " +
    "BLXCKBOOK contact (fuzzy-matched by name). Only meaningful for contacts that came from a " +
    "real JEXXXUS connection, not manually-created dummy contacts. Read-only. Requires /auth login.",
  parameters: {
    type: "object",
    properties: {
      contactName: { type: "string", description: "Contact name to look up" },
    },
    required: ["contactName"],
  },
  requiresConfirmation: false,
  async execute(args: Record<string, unknown>): Promise<string> {
    const contactName = String(args.contactName ?? "").trim();
    if (!contactName) return "Error: contactName is required.";

    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    if (shouldProxyViaApi(resolved.session)) {
      return executeToolViaApi(resolved.session, "get_relationship_status", args, false);
    }

    const result = await getRelationshipTier(resolved.session, contactName);
    return result.message;
  },
};

export const markNotificationsReadTool: BlxckchatTool = {
  name: "mark_notifications_read",
  description:
    "Mark unread contact/system notifications as read for the signed-in user (all unread if " +
    "notificationIds is omitted). Requires /auth login.",
  parameters: {
    type: "object",
    properties: {
      notificationIds: {
        type: "array",
        items: { type: "string" },
        description: "Optional specific notification IDs to mark read; omit to mark all unread as read",
      },
    },
  },
  requiresConfirmation: false,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    if (shouldProxyViaApi(resolved.session)) {
      return executeToolViaApi(resolved.session, "mark_notifications_read", args, false);
    }
    const ids = Array.isArray(args.notificationIds)
      ? args.notificationIds.filter((x): x is string => typeof x === "string")
      : undefined;
    const result = await markNotificationsRead(resolved.session, ids);
    return result.message;
  },
};

export const getPointLedgerTool: BlxckchatTool = {
  name: "get_point_ledger",
  description:
    "Get the signed-in user's JEXXXUS Relationship Points summary across all linked connections " +
    "and their recent point_transactions ledger. Read-only. Requires /auth login.",
  parameters: {
    type: "object",
    properties: {
      limit: { type: "number", description: "Max ledger rows to return (default: 15)" },
    },
  },
  requiresConfirmation: false,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    if (shouldProxyViaApi(resolved.session)) {
      return executeToolViaApi(resolved.session, "get_point_ledger", args, false);
    }
    const limit = typeof args.limit === "number" ? Math.min(50, Math.max(1, args.limit)) : 15;
    const result = await getPointLedgerSummary(resolved.session, limit);
    return result.message;
  },
};
