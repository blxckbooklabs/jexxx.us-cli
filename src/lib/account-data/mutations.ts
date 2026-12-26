import type { SupabaseClient } from "@supabase/supabase-js";

import type { AuthenticatedAccountSession } from "./session.js";
import { validateJexxxusServiceUrl } from "./jexxxus-api-client.js";
import { resolveTvClient, resolveVaultClient } from "./session.js";
import type { DashboardTarget } from "../supabase.js";
import { fuzzyMatchContact, normalizeName } from "./account-query.js";

/**
 * Vault write path — mirrors account-query.ts's read path exactly:
 * resolveVaultClient()/resolveTvClient() with NO asUserId. Mutations never
 * accept asUserId, even for super-admins — reading another user's data is
 * one thing, writing to it on their behalf is a different risk class this
 * tool surface deliberately does not take on. Every mutation re-checks
 * `.eq("user_id", userId)` alongside RLS, same defense-in-depth rationale
 * as the export fetchers.
 */

/** Matches dxsh.blxckbook.jexxx.us + dxsh.nxt.jexxx.us editable contact/vessel columns. */
export const CONTACT_UPDATABLE_FIELDS = [
  "name",
  "photo",
  "notes",
  "tags",
  "phone",
  "email",
  "social_links",
  "relationship_status",
  "visibility",
  "is_discoverable",
  "linked_ecosystem_id",
  "priority_level",
  "primary_platform",
  "personality_traits",
  "urls",
  "vibe",
  "engagement_style",
  "chemistry_notes",
  "last_interaction_date",
  "metadata",
] as const;
type ContactUpdatableField = (typeof CONTACT_UPDATABLE_FIELDS)[number];

const CONTACT_FIELD_ALIASES: Record<string, ContactUpdatableField> = {
  phoneNumber: "phone",
  phone_number: "phone",
  emailAddress: "email",
  email_address: "email",
  relationshipStatus: "relationship_status",
  isDiscoverable: "is_discoverable",
  linkedEcosystemId: "linked_ecosystem_id",
  socialLinks: "social_links",
  photoUrl: "photo",
  priorityLevel: "priority_level",
  primaryPlatform: "primary_platform",
  personalityTraits: "personality_traits",
  engagementStyle: "engagement_style",
  chemistryNotes: "chemistry_notes",
  lastInteractionDate: "last_interaction_date",
};

const CONTACT_UPDATABLE_SET = new Set<string>(CONTACT_UPDATABLE_FIELDS);

/** Map camelCase / model aliases to live Postgres column names. */
export function normalizeContactUpdates(
  updates: Record<string, unknown>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(updates)) {
    const dbKey = CONTACT_FIELD_ALIASES[key] ?? key;
    normalized[dbKey] = value;
  }
  return normalized;
}

/** NXT vessels have no fixed schema (see nxt-export.ts) — allow the same
 * shape BLXCKBOOK contacts use since dxsh.blxckbook.jexxx.us/dxsh.nxt sync
 * triggers keep both in the same column shape for shared fields, but never
 * accept id/user_id/created_at regardless of target. */
const PROTECTED_FIELDS = new Set(["id", "user_id", "created_at"]);

/**
 * Safe-to-interpolate Clerk-ish user id: prefix + word chars only. Blocks the
 * PostgREST filter-syntax characters (`(`, `)`, `,`, `.`) that could inject
 * into `.or()` strings; does not enforce Clerk's exact length (fixtures and
 * test ids are shorter).
 */
const CLERK_USER_ID_PATTERN = /^user_[A-Za-z0-9_-]+$/;

export interface UpdateContactResult {
  ok: boolean;
  message: string;
}

function sanitizeContactUpdates(
  updates: Record<string, unknown>,
): { fields: Record<string, unknown>; rejected: string[] } {
  const fields: Record<string, unknown> = {};
  const rejected: string[] = [];
  for (const [key, value] of Object.entries(updates)) {
    if (PROTECTED_FIELDS.has(key)) {
      rejected.push(key);
      continue;
    }
    if (!CONTACT_UPDATABLE_SET.has(key)) {
      rejected.push(key);
      continue;
    }
    // linked_ecosystem_id routes cross-user linkage (feeds the .or() tier
    // filters in connections.ts) — only accept real Clerk user IDs or null,
    // never arbitrary strings that could inject PostgREST filter syntax.
    if (key === "linked_ecosystem_id") {
      const v = typeof value === "string" ? value.trim() : value;
      const isEmpty = v === null || v === undefined || v === "";
      if (!isEmpty && (typeof v !== "string" || !CLERK_USER_ID_PATTERN.test(v))) {
        rejected.push(key);
        continue;
      }
      fields[key] = isEmpty ? null : v;
      continue;
    }
    fields[key] = value;
  }
  return { fields, rejected };
}

export interface AddContactResult {
  ok: boolean;
  message: string;
  contactId?: string;
}

/**
 * Create a brand-new contact. Always inserts into `api.contacts`
 * (BLXCKBOOK) only — `public.vessels` (NXT) is NOT written to separately.
 * `trg_sync_contact_to_vessel` (Postgres trigger, confirmed live: insert /
 * update / delete on api.contacts) mirrors the row into public.vessels
 * automatically, same id, in both directions. Writing to both tables from
 * here would race the trigger and risk two divergent rows — the exact bug
 * class this session already fixed once (a manual-merge bug that left two
 * rows for one person). One insert, one schema, the trigger keeps both
 * dashboards synchronized — hence "very synchronistic" without doing
 * anything explicit for NXT at all.
 */
export async function addContact(
  session: AuthenticatedAccountSession,
  name: string,
  options?: {
    notes?: string;
    tags?: string[];
    relationshipStatus?: string;
    visibility?: string;
    phone?: string;
    email?: string;
    photo?: string;
    socialLinks?: Array<{ platform: string; url: string }>;
  },
): Promise<AddContactResult> {
  const vault = resolveVaultClient(session, "blxckbook");

  const { data: existingRows } = await vault.client
    .from("contacts")
    .select("*")
    .eq("user_id", vault.effectiveUserId);
  const existing = fuzzyMatchContact((existingRows ?? []) as { name: string }[], name);
  if (existing) {
    return {
      ok: false,
      message:
        `A contact matching "${name}" already exists ("${existing.name}") — ` +
        `use update_contact to edit it instead of creating a duplicate.`,
    };
  }

  const { data: inserted, error } = await vault.client
    .from("contacts")
    .insert({
      user_id: vault.effectiveUserId,
      name,
      notes: options?.notes ?? "",
      tags: options?.tags ?? [],
      relationship_status: options?.relationshipStatus ?? null,
      visibility: options?.visibility ?? "private",
      phone: options?.phone ?? null,
      email: options?.email ?? null,
      photo: options?.photo ?? null,
      social_links: options?.socialLinks ?? [],
    })
    .select("id")
    .single();

  if (error || !inserted) {
    return { ok: false, message: `Failed to add contact: ${error?.message ?? "unknown error"}` };
  }

  return {
    ok: true,
    contactId: inserted.id as string,
    message: `Added "${name}" — synced automatically to both BLXCKBOOK and NXT (shared trigger).`,
  };
}

/**
 * Update one BLXCKBOOK contact or NXT vessel by fuzzy name match.
 * `target` must be "blxckbook" or "nxt" — no "auto" here, since the same
 * name could exist as a contact on one side and a vessel on the other and
 * silently updating the wrong one is worse than requiring the caller to
 * be explicit (the read-only account_query tool can disambiguate first).
 */
export async function updateContact(
  session: AuthenticatedAccountSession,
  target: DashboardTarget,
  contactName: string,
  updates: Record<string, unknown>,
): Promise<UpdateContactResult> {
  const normalized = normalizeContactUpdates(updates);
  const { fields, rejected } = sanitizeContactUpdates(normalized);
  if (rejected.length > 0) {
    const protectedOnly = rejected.every((k) => PROTECTED_FIELDS.has(k));
    return {
      ok: false,
      message: protectedOnly
        ? `Refused to update protected field(s): ${rejected.join(", ")}.`
        : `Refused unknown or protected field(s): ${rejected.join(", ")}. ` +
          `Allowed: ${CONTACT_UPDATABLE_FIELDS.join(", ")}. ` +
          "Use the dedicated phone/email columns — never stash phone numbers in notes.",
    };
  }
  if (Object.keys(fields).length === 0) {
    return { ok: false, message: "No updatable fields provided." };
  }

  let vault;
  try {
    vault = resolveVaultClient(session, target);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }

  const table = target === "blxckbook" ? "contacts" : "vessels";
  const { data: rows, error: findError } = await vault.client
    .from(table)
    .select("*")
    .eq("user_id", vault.effectiveUserId);

  if (findError) {
    return { ok: false, message: `Lookup failed: ${findError.message}` };
  }

  const match = fuzzyMatchContact((rows ?? []) as { name: string }[], contactName);
  if (!match) {
    return { ok: false, message: `No ${target} contact matching "${contactName}" found.` };
  }

  const row = match as Record<string, unknown>;
  const updatePayload: Record<string, unknown> =
    target === "nxt"
      ? Object.fromEntries(
          Object.entries(fields).map(([k, v]) => {
            if (k === "photo") return ["avatar_url", v];
            if (k === "notes") return ["personal_notes", v];
            if (k === "tags") return ["interests_and_kinks", v];
            return [k, v];
          }),
        )
      : fields;
  const { error: updateError } = await vault.client
    .from(table)
    .update(updatePayload)
    .eq("id", row.id)
    .eq("user_id", vault.effectiveUserId);

  if (updateError) {
    return { ok: false, message: `Update failed: ${updateError.message}` };
  }

  const changedKeys = Object.keys(fields).join(", ");
  return {
    ok: true,
    message: `Updated ${target} contact "${row.name}" (${changedKeys}).`,
  };
}

export interface UpdateContactContextResult {
  ok: boolean;
  contactId?: string;
  contactName?: string;
  message: string;
}

/**
 * Append or replace Markdown context in a contact's BLXCKBOOK Context Vault
 * (`api.contacts.notes`, which auto-syncs to NXT `public.vessels.personal_notes`
 * via the shared Postgres trigger). Works for both on-platform Clerk contacts
 * and off-platform contacts.
 */
export async function updateContactContext(
  session: AuthenticatedAccountSession,
  contactName: string,
  markdown: string,
  options?: {
    mode?: "append" | "replace";
    sectionHeading?: string;
  },
): Promise<UpdateContactContextResult> {
  const cleanMarkdown = markdown.trim();
  if (!cleanMarkdown) {
    return { ok: false, message: "Context markdown cannot be empty." };
  }

  let vault;
  try {
    vault = resolveVaultClient(session, "blxckbook");
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }

  const { data: rows, error: findError } = await vault.client
    .from("contacts")
    .select("id, name, notes, linked_ecosystem_id")
    .eq("user_id", vault.effectiveUserId);

  if (findError) {
    return { ok: false, message: `Lookup failed: ${findError.message}` };
  }

  const match = fuzzyMatchContact(
    (rows ?? []) as { id: string; name: string; notes?: string | null; linked_ecosystem_id?: string | null }[],
    contactName,
  );
  if (!match) {
    return {
      ok: false,
      message: `No contact matching "${contactName}" found in BLXCKBOOK. Use add_contact first if they are new.`,
    };
  }

  const mode = options?.mode ?? "append";
  const existing = (match.notes ?? "").trim();
  let nextNotes: string;

  if (mode === "replace") {
    nextNotes = cleanMarkdown;
  } else {
    const today = new Date().toISOString().slice(0, 10);
    const heading = (options?.sectionHeading ?? "BLXCKCHAT Agent Notes").trim();
    const taggedMarkdown = cleanMarkdown
      .split("\n")
      .map((line) => {
        const t = line.trim();
        if ((t.startsWith("- ") || t.startsWith("* ")) && !/^[-*]\s+\[AI\]/i.test(t)) {
          return `- [AI] ${t.slice(2).trim()}`;
        }
        return line;
      })
      .join("\n");
    const block = `## ${heading} (${today})\n${taggedMarkdown}`;
    nextNotes = existing ? `${existing}\n\n${block}` : `# ${match.name} — Context Vault\n\n${block}`;
  }

  const { error: updateError } = await vault.client
    .from("contacts")
    .update({ notes: nextNotes })
    .eq("id", match.id)
    .eq("user_id", vault.effectiveUserId);

  if (updateError) {
    return { ok: false, message: `Failed to save contact context: ${updateError.message}` };
  }

  const contactUrl = `https://dxsh.blxckbook.jexxx.us/#connections/${match.id}`;
  const kindLabel = match.linked_ecosystem_id ? "on-platform connection" : "off-platform contact";
  return {
    ok: true,
    contactId: match.id,
    contactName: match.name,
    message:
      `${mode === "replace" ? "Replaced" : "Appended"} Markdown Context Vault for "${match.name}" ` +
      `(${kindLabel}; synced to BLXCKBOOK, NXT, and simulated chat memory).\n` +
      `Open dossier: ${contactUrl}`,
  };
}

export async function uploadContactMarkdownFile(
  session: AuthenticatedAccountSession,
  contactName: string,
  title: string,
  content: string,
  options?: {
    filename?: string;
    source?: "upload" | "granola" | "call_transcript" | "blxckchat" | "manual";
    isPinned?: boolean;
  },
): Promise<UpdateContactContextResult> {
  const cleanContent = content.trim();
  if (!cleanContent) {
    return { ok: false, message: "Markdown file content cannot be empty." };
  }

  let bbVault;
  let nxtVault;
  try {
    bbVault = resolveVaultClient(session, "blxckbook");
    nxtVault = resolveVaultClient(session, "nxt");
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }

  const { data: rows, error: findError } = await bbVault.client
    .from("contacts")
    .select("id, name")
    .eq("user_id", bbVault.effectiveUserId);

  if (findError) {
    return { ok: false, message: `Lookup failed: ${findError.message}` };
  }

  const match = fuzzyMatchContact(
    (rows ?? []) as { id: string; name: string }[],
    contactName,
  );
  if (!match) {
    return {
      ok: false,
      message: `No contact matching "${contactName}" found in BLXCKBOOK.`,
    };
  }

  const cleanTitle = title.trim() || "BLXCKCHAT Markdown Note";
  const slug = cleanTitle
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  const filename = options?.filename?.trim() || `${slug || "note"}.md`;
  const source =
    options?.source ??
    (/granola/i.test(filename + cleanTitle + cleanContent.slice(0, 300))
      ? "granola"
      : "blxckchat");
  const wordCount = cleanContent.split(/\s+/).filter(Boolean).length;

  const { error: insertErr } = await nxtVault.client
    .from("contact_markdown_files")
    .insert({
      user_id: nxtVault.effectiveUserId,
      contact_id: match.id,
      title: cleanTitle,
      filename,
      content: cleanContent.slice(0, 60000),
      source,
      is_pinned: Boolean(options?.isPinned),
      word_count: wordCount,
    });

  if (insertErr) {
    return {
      ok: false,
      message: `Failed to save Markdown file: ${insertErr.message}`,
    };
  }

  return {
    ok: true,
    contactId: match.id,
    contactName: match.name,
    message:
      `Saved Markdown file "${cleanTitle}" (${wordCount} words${options?.isPinned ? ", pinned" : ""}) ` +
      `to ${match.name}'s Vault.\n` +
      `BLXCKBOOK: https://dxsh.blxckbook.jexxx.us/#connections/${match.id}\n` +
      `NXT: https://dxsh.nxt.jexxx.us/contacts/${match.id}`,
  };
}

export interface AddJournalEntryResult {
  ok: boolean;
  message: string;
  entryId?: string;
}

export interface JournalCollaboratorRow {
  id: string;
  journal_id: string;
  owner_user_id: string;
  owner_name: string;
  owner_avatar_url: string | null;
  collaborator_user_id: string;
  collaborator_name: string;
  collaborator_avatar_url: string | null;
  journal_title: string;
  status: "pending" | "accepted" | "declined";
  created_at: string;
  updated_at: string;
}

async function inviteCollaboratorsByName(
  session: AuthenticatedAccountSession,
  entryId: string,
  entryTitle: string,
  collaboratorContactNames: string[],
): Promise<{ invited: string[]; skipped: string[] }> {
  const invited: string[] = [];
  const skipped: string[] = [];
  if (!collaboratorContactNames.length) return { invited, skipped };

  const vault = resolveVaultClient(session, "blxckbook");
  const publicVault = resolveVaultClient(session, "nxt");

  const { data: contacts } = await vault.client
    .from("contacts")
    .select("id, name, photo, linked_ecosystem_id")
    .eq("user_id", vault.effectiveUserId);

  const contactRows = (contacts ?? []) as {
    id: string;
    name: string;
    photo: string | null;
    linked_ecosystem_id: string | null;
  }[];

  const ownerName =
    session.creds.fullName?.trim() ||
    session.creds.email?.split("@")[0] ||
    "A connection";

  const seenEcoIds = new Set<string>();
  for (const rawName of collaboratorContactNames) {
    const cleanName = rawName.trim();
    if (!cleanName) continue;
    const match = fuzzyMatchContact(contactRows, cleanName);
    if (!match) {
      skipped.push(`${cleanName} (not found in contacts)`);
      continue;
    }
    if (!match.linked_ecosystem_id) {
      skipped.push(`${match.name} (not linked to an on-platform JEXXXUS account yet)`);
      continue;
    }
    if (match.linked_ecosystem_id === vault.effectiveUserId) {
      skipped.push(`${match.name} (cannot invite yourself)`);
      continue;
    }
    if (seenEcoIds.has(match.linked_ecosystem_id)) continue;
    seenEcoIds.add(match.linked_ecosystem_id);

    const { error } = await publicVault.client
      .from("journal_collaborators")
      .upsert(
        {
          journal_id: entryId,
          owner_user_id: vault.effectiveUserId,
          owner_name: ownerName,
          owner_avatar_url: null,
          collaborator_user_id: match.linked_ecosystem_id,
          collaborator_name: match.name,
          collaborator_avatar_url: match.photo || null,
          journal_title: entryTitle || "Untitled Reflection",
          status: "pending",
        },
        { onConflict: "journal_id,collaborator_user_id" },
      );

    if (error) {
      skipped.push(`${match.name} (${error.message})`);
      continue;
    }

    // Notify the invitee via BLXCKBOOK/NXT shared contact_notifications bell
    await publicVault.client.from("contact_notifications").insert({
      recipient_user_id: match.linked_ecosystem_id,
      actor_user_id: vault.effectiveUserId,
      actor_name: ownerName,
      actor_avatar_url: null,
      kind: "journal_collab_invite",
    });

    invited.push(match.name);
  }

  return { invited, skipped };
}

/**
 * Create a BLXCKBOOK journal entry, optionally privately associated with
 * contacts (`linkedContactNames` -> `api.journal_contact_links`) and/or
 * inviting on-platform connections to collaborate (`collaboratorContactNames`
 * -> `public.journal_collaborators` + BLXCKBOOK/NXT notification).
 */
export async function addJournalEntry(
  session: AuthenticatedAccountSession,
  title: string,
  content: string,
  options?: {
    tags?: string[];
    linkedContactNames?: string[];
    collaboratorContactNames?: string[];
  },
): Promise<AddJournalEntryResult> {
  const vault = resolveVaultClient(session, "blxckbook");

  const { data: inserted, error: insertError } = await vault.client
    .from("journal_entries")
    .insert({
      user_id: vault.effectiveUserId,
      title,
      content,
      tags: options?.tags ?? [],
    })
    .select("id")
    .single();

  if (insertError || !inserted) {
    return {
      ok: false,
      message: `Failed to create journal entry: ${insertError?.message ?? "unknown error"}`,
    };
  }

  const entryId = inserted.id as string;
  const associatedNames: string[] = [];
  const unmatchedAssoc: string[] = [];

  if (options?.linkedContactNames?.length) {
    const { data: contacts } = await vault.client
      .from("contacts")
      .select("id, name")
      .eq("user_id", vault.effectiveUserId);

    const contactList = (contacts ?? []) as { name: string; id: string }[];
    const linkRows: { user_id: string; journal_id: string; contact_id: string }[] = [];
    const seenContactIds = new Set<string>();

    for (const name of options.linkedContactNames) {
      const match = fuzzyMatchContact(contactList, name);
      if (!match) {
        unmatchedAssoc.push(name);
        continue;
      }
      if (seenContactIds.has(match.id)) continue;
      seenContactIds.add(match.id);
      associatedNames.push(match.name);
      linkRows.push({
        user_id: vault.effectiveUserId,
        journal_id: entryId,
        contact_id: match.id,
      });
    }

    if (linkRows.length > 0) {
      await vault.client.from("journal_contact_links").insert(linkRows);
    }
  }

  const collabResult = options?.collaboratorContactNames?.length
    ? await inviteCollaboratorsByName(session, entryId, title, options.collaboratorContactNames)
    : { invited: [], skipped: [] };

  const parts = [`Created journal entry "${title}" (id ${entryId}).`];
  if (associatedNames.length > 0) {
    parts.push(`Privately associated with: ${associatedNames.join(", ")}.`);
  }
  if (unmatchedAssoc.length > 0) {
    parts.push(`Unmatched contacts (not associated): ${unmatchedAssoc.join(", ")}.`);
  }
  if (collabResult.invited.length > 0) {
    parts.push(
      `Sent collaboration invites (shared edit access once accepted) to: ${collabResult.invited.join(", ")}.`,
    );
  }
  if (collabResult.skipped.length > 0) {
    parts.push(`Could not invite to collaborate: ${collabResult.skipped.join("; ")}.`);
  }
  parts.push("Open in BLXCKBOOK: https://dxsh.blxckbook.jexxx.us/#journal");

  return {
    ok: true,
    message: parts.join(" "),
    entryId,
  };
}

export interface JournalEntryMutationResult {
  ok: boolean;
  message: string;
}

async function findJournalEntry(
  vault: { client: ReturnType<typeof resolveVaultClient>["client"]; effectiveUserId: string },
  entryIdOrTitle: string,
): Promise<{ id: string; title: string; content: string; user_id: string } | null> {
  // Rely on api.journal_entries RLS so accepted collaborators can also locate shared entries
  const { data } = await vault.client
    .from("journal_entries")
    .select("id, title, content, user_id");
  const rows = (data ?? []) as { id: string; title: string; content: string; user_id: string }[];
  const direct = rows.find((r) => r.id === entryIdOrTitle);
  if (direct) return direct;
  const needle = normalizeName(entryIdOrTitle);
  return (
    rows.find((r) => normalizeName(r.title ?? "") === needle) ??
    rows.find((r) => normalizeName(r.title ?? "").includes(needle)) ??
    null
  );
}

/** Update an existing BLXCKBOOK journal entry (owned or accepted collaborative), matched by id or title. */
export async function updateJournalEntry(
  session: AuthenticatedAccountSession,
  entryIdOrTitle: string,
  updates: {
    title?: string;
    content?: string;
    appendContent?: string;
    tags?: string[];
    linkedContactNames?: string[];
    collaboratorContactNames?: string[];
  },
): Promise<JournalEntryMutationResult> {
  const vault = resolveVaultClient(session, "blxckbook");
  const entry = await findJournalEntry(vault, entryIdOrTitle);
  if (!entry) {
    return { ok: false, message: `No journal entry matching "${entryIdOrTitle}" found.` };
  }

  const fields: Record<string, unknown> = {};
  if (updates.title !== undefined) fields.title = updates.title;
  if (updates.content !== undefined) {
    fields.content = updates.content;
  } else if (updates.appendContent !== undefined && updates.appendContent.trim()) {
    const existing = (entry.content ?? "").trimEnd();
    fields.content = existing
      ? `${existing}\n\n${updates.appendContent.trim()}`
      : updates.appendContent.trim();
  }
  if (updates.tags !== undefined) fields.tags = updates.tags;

  if (
    Object.keys(fields).length === 0 &&
    updates.linkedContactNames === undefined &&
    !updates.collaboratorContactNames?.length
  ) {
    return {
      ok: false,
      message:
        "No updatable fields provided (title, content, appendContent, tags, linkedContactNames, collaboratorContactNames).",
    };
  }

  if (Object.keys(fields).length > 0) {
    // RLS on api.journal_entries permits UPDATE for owner OR accepted collaborator
    const { error } = await vault.client
      .from("journal_entries")
      .update({ ...fields, updated_at: new Date().toISOString() })
      .eq("id", entry.id);
    if (error) return { ok: false, message: `Update failed: ${error.message}` };
  }

  if (updates.linkedContactNames !== undefined) {
    await vault.client
      .from("journal_contact_links")
      .delete()
      .eq("journal_id", entry.id)
      .eq("user_id", vault.effectiveUserId);

    if (updates.linkedContactNames.length > 0) {
      const { data: contacts } = await vault.client
        .from("contacts")
        .select("id, name")
        .eq("user_id", vault.effectiveUserId);
      const matchedIds = updates.linkedContactNames
        .map((n) => fuzzyMatchContact((contacts ?? []) as { id: string; name: string }[], n)?.id)
        .filter((id): id is string => Boolean(id));
      if (matchedIds.length > 0) {
        await vault.client.from("journal_contact_links").insert(
          matchedIds.map((contact_id) => ({
            journal_id: entry.id,
            contact_id,
            user_id: vault.effectiveUserId,
          })),
        );
      }
    }
  }

  const parts = [`Updated journal entry "${updates.title ?? entry.title}" (id ${entry.id}).`];
  if (updates.collaboratorContactNames?.length) {
    if (entry.user_id !== vault.effectiveUserId) {
      parts.push("Only the journal entry owner can invite additional collaborators.");
    } else {
      const collab = await inviteCollaboratorsByName(
        session,
        entry.id,
        updates.title ?? entry.title,
        updates.collaboratorContactNames,
      );
      if (collab.invited.length > 0) {
        parts.push(`Sent collaboration invites to: ${collab.invited.join(", ")}.`);
      }
      if (collab.skipped.length > 0) {
        parts.push(`Could not invite: ${collab.skipped.join("; ")}.`);
      }
    }
  }

  return { ok: true, message: parts.join(" ") };
}

/**
 * Manage collaborative access on a BLXCKBOOK journal entry:
 * invite an on-platform connection, accept/decline an incoming invite,
 * remove/leave collaboration, or list collaborators & pending invites.
 */
export async function manageJournalCollaboration(
  session: AuthenticatedAccountSession,
  args: {
    action: "invite" | "accept" | "decline" | "remove" | "list";
    entryIdOrTitle?: string;
    contactName?: string;
    inviteId?: string;
  },
): Promise<JournalEntryMutationResult> {
  const vault = resolveVaultClient(session, "blxckbook");
  const publicVault = resolveVaultClient(session, "nxt");

  if (args.action === "list") {
    let query = publicVault.client
      .from("journal_collaborators")
      .select("*")
      .order("created_at", { ascending: false });

    if (args.entryIdOrTitle?.trim()) {
      const entry = await findJournalEntry(vault, args.entryIdOrTitle.trim());
      if (!entry) {
        return {
          ok: false,
          message: `No journal entry matching "${args.entryIdOrTitle}" found.`,
        };
      }
      query = query.eq("journal_id", entry.id);
    }

    const { data, error } = await query;
    if (error) return { ok: false, message: `Failed to list collaborations: ${error.message}` };
    const rows = (data ?? []) as JournalCollaboratorRow[];
    if (rows.length === 0) {
      return { ok: true, message: "No journal collaborations or pending invites found." };
    }

    const lines = rows.map((r) => {
      const role = r.owner_user_id === vault.effectiveUserId ? "owner" : "invited";
      return `• [${r.status}] "${r.journal_title}" (journal_id: ${r.journal_id}, invite_id: ${r.id}) — ${
        role === "owner"
          ? `collaborator: ${r.collaborator_name}`
          : `from: ${r.owner_name}`
      }`;
    });
    return { ok: true, message: `Journal collaborations:\n${lines.join("\n")}` };
  }

  if (args.action === "invite") {
    if (!args.entryIdOrTitle?.trim()) {
      return { ok: false, message: "entryIdOrTitle is required for action=invite." };
    }
    if (!args.contactName?.trim()) {
      return { ok: false, message: "contactName is required for action=invite." };
    }
    const entry = await findJournalEntry(vault, args.entryIdOrTitle.trim());
    if (!entry) {
      return {
        ok: false,
        message: `No journal entry matching "${args.entryIdOrTitle}" found.`,
      };
    }
    if (entry.user_id !== vault.effectiveUserId) {
      return {
        ok: false,
        message: "Only the owner of this journal entry can invite collaborators.",
      };
    }

    const res = await inviteCollaboratorsByName(session, entry.id, entry.title, [
      args.contactName.trim(),
    ]);
    if (res.invited.length === 0) {
      return {
        ok: false,
        message: `Could not invite ${args.contactName}: ${res.skipped.join("; ") || "unknown error"}.`,
      };
    }
    return {
      ok: true,
      message: `Sent collaboration invite for "${entry.title}" to ${res.invited.join(", ")}. They will get shared edit access once they accept in BLXCKBOOK or NXT notifications.`,
    };
  }

  if (args.action === "accept" || args.action === "decline") {
    const nextStatus = args.action === "accept" ? "accepted" : "declined";
    const { data: pending, error: fetchErr } = await publicVault.client
      .from("journal_collaborators")
      .select("*")
      .eq("collaborator_user_id", vault.effectiveUserId)
      .eq("status", "pending")
      .order("created_at", { ascending: false });

    if (fetchErr) {
      return { ok: false, message: `Failed to look up pending invites: ${fetchErr.message}` };
    }
    const rows = (pending ?? []) as JournalCollaboratorRow[];
    if (rows.length === 0) {
      return { ok: false, message: "You have no pending journal collaboration invites." };
    }

    let target: JournalCollaboratorRow | undefined;
    if (args.inviteId?.trim()) {
      target = rows.find((r) => r.id === args.inviteId!.trim());
    } else if (args.entryIdOrTitle?.trim()) {
      const needle = normalizeName(args.entryIdOrTitle);
      target =
        rows.find((r) => r.journal_id === args.entryIdOrTitle!.trim()) ??
        rows.find((r) => normalizeName(r.journal_title).includes(needle));
    } else if (args.contactName?.trim()) {
      const needle = normalizeName(args.contactName);
      target = rows.find((r) => normalizeName(r.owner_name).includes(needle));
    } else if (rows.length === 1) {
      target = rows[0];
    }

    if (!target) {
      return {
        ok: false,
        message: `Multiple or unmatched pending invites (${rows.length}). Specify inviteId or entryIdOrTitle.`,
      };
    }

    const { error: updErr } = await publicVault.client
      .from("journal_collaborators")
      .update({ status: nextStatus })
      .eq("id", target.id);

    if (updErr) {
      return { ok: false, message: `Failed to ${args.action} invite: ${updErr.message}` };
    }

    // Mark companion contact_notifications ping as read
    await publicVault.client
      .from("contact_notifications")
      .update({ read: true })
      .eq("recipient_user_id", vault.effectiveUserId)
      .eq("actor_user_id", target.owner_user_id)
      .eq("kind", "journal_collab_invite");

    return {
      ok: true,
      message:
        nextStatus === "accepted"
          ? `Accepted collaboration invite from ${target.owner_name} on "${target.journal_title}". You now have shared read & edit access in BLXCKBOOK (https://dxsh.blxckbook.jexxx.us/#journal).`
          : `Declined collaboration invite from ${target.owner_name} on "${target.journal_title}".`,
    };
  }

  // action === "remove" (owner revoking a collaborator OR collaborator leaving)
  const { data: allRows, error: listErr } = await publicVault.client
    .from("journal_collaborators")
    .select("*");
  if (listErr) {
    return { ok: false, message: `Failed to look up collaborations: ${listErr.message}` };
  }
  const rows = (allRows ?? []) as JournalCollaboratorRow[];

  let target: JournalCollaboratorRow | undefined;
  if (args.inviteId?.trim()) {
    target = rows.find((r) => r.id === args.inviteId!.trim());
  } else {
    let candidates = rows;
    if (args.entryIdOrTitle?.trim()) {
      const entry = await findJournalEntry(vault, args.entryIdOrTitle.trim());
      if (entry) {
        candidates = candidates.filter((r) => r.journal_id === entry.id);
      } else {
        const needle = normalizeName(args.entryIdOrTitle);
        candidates = candidates.filter((r) =>
          normalizeName(r.journal_title).includes(needle),
        );
      }
    }
    if (args.contactName?.trim()) {
      const needle = normalizeName(args.contactName);
      candidates = candidates.filter(
        (r) =>
          normalizeName(r.collaborator_name).includes(needle) ||
          normalizeName(r.owner_name).includes(needle),
      );
    }
    if (candidates.length === 1) target = candidates[0];
  }

  if (!target) {
    return {
      ok: false,
      message: "Could not uniquely match a collaboration row to remove. Pass inviteId, or both entryIdOrTitle and contactName.",
    };
  }

  const { error: delErr } = await publicVault.client
    .from("journal_collaborators")
    .delete()
    .eq("id", target.id);
  if (delErr) {
    return { ok: false, message: `Failed to remove collaboration: ${delErr.message}` };
  }

  const isSelf = target.collaborator_user_id === vault.effectiveUserId;
  return {
    ok: true,
    message: isSelf
      ? `Left collaborative journal entry "${target.journal_title}".`
      : `Revoked ${target.collaborator_name}'s collaborative access to "${target.journal_title}".`,
  };
}

/** Add a non-date BLXCKBOOK timeline event / milestone directly in api.timeline_events. */
export async function addTimelineEvent(
  session: AuthenticatedAccountSession,
  fields: {
    title: string;
    kind?: string;
    happensAt?: string;
    contactName?: string;
  },
): Promise<{ ok: boolean; message: string; eventId?: string }> {
  const vault = resolveVaultClient(session, "blxckbook");
  let contactId: string | null = null;
  if (fields.contactName) {
    const { data: contacts } = await vault.client
      .from("contacts")
      .select("id, name")
      .eq("user_id", vault.effectiveUserId);
    const matched = fuzzyMatchContact(
      (contacts ?? []) as { id: string; name: string }[],
      fields.contactName,
    );
    if (matched) contactId = matched.id;
  }

  const { data: inserted, error } = await vault.client
    .from("timeline_events")
    .insert({
      user_id: vault.effectiveUserId,
      title: fields.title,
      kind: fields.kind ?? "milestone",
      happens_at: fields.happensAt ?? new Date().toISOString(),
      ...(contactId ? { contact_id: contactId } : {}),
    })
    .select("id")
    .single();

  if (error || !inserted) {
    return {
      ok: false,
      message: `Failed to add timeline milestone: ${error?.message ?? "unknown error"}`,
    };
  }
  return {
    ok: true,
    eventId: inserted.id as string,
    message:
      `Added BLXCKBOOK timeline ${fields.kind ?? "milestone"} "${fields.title}" (id: ${inserted.id}).` +
      `\n- Open in BLXCKBOOK Timeline: https://dxsh.blxckbook.jexxx.us/#timeline`,
  };
}

/** Mark unread contact_notifications and system_notifications as read. */
export async function markNotificationsRead(
  session: AuthenticatedAccountSession,
  notificationIds?: string[],
): Promise<{ ok: boolean; message: string }> {
  const vault = resolveVaultClient(session, "nxt");
  if (notificationIds && notificationIds.length > 0) {
    await vault.client
      .from("contact_notifications")
      .update({ read: true })
      .eq("recipient_user_id", vault.effectiveUserId)
      .in("id", notificationIds);
    await vault.client
      .from("system_notifications")
      .update({ read: true })
      .eq("user_id", vault.effectiveUserId)
      .in("id", notificationIds);
    return {
      ok: true,
      message: `Marked ${notificationIds.length} notification(s) as read.`,
    };
  }

  await vault.client
    .from("contact_notifications")
    .update({ read: true })
    .eq("recipient_user_id", vault.effectiveUserId)
    .eq("read", false);
  await vault.client
    .from("system_notifications")
    .update({ read: true })
    .eq("user_id", vault.effectiveUserId)
    .eq("read", false);
  return { ok: true, message: "Marked all unread notifications as read." };
}

/** Query Relationship Points tiers & recent point_transactions ledger. */
export async function getPointLedgerSummary(
  session: AuthenticatedAccountSession,
  limit = 15,
): Promise<{ ok: boolean; message: string }> {
  const vault = resolveVaultClient(session, "nxt");
  const uid = vault.effectiveUserId;
  // Defense in depth: .or() interpolates into PostgREST filter syntax — the
  // id must be a real Clerk user id before it can appear in that string.
  if (!CLERK_USER_ID_PATTERN.test(uid)) {
    return { ok: false, message: "Invalid session user id." };
  }
  const [tiersRes, txRes] = await Promise.all([
    vault.client
      .from("relationship_tiers")
      .select("user_a_id, user_b_id, total_points, current_tier")
      .or(`user_a_id.eq.${uid},user_b_id.eq.${uid}`)
      .order("total_points", { ascending: false }),
    vault.client
      .from("point_transactions")
      .select("action_type, points, created_at")
      .or(`user_a_id.eq.${uid},user_b_id.eq.${uid}`)
      .order("created_at", { ascending: false })
      .limit(limit),
  ]);

  const tiers = (tiersRes.data ?? []) as Array<{
    user_a_id: string;
    user_b_id: string;
    total_points: number;
    current_tier: number;
  }>;
  const txs = (txRes.data ?? []) as Array<{
    action_type: string;
    points: number;
    created_at: string;
  }>;
  const letters = ["J", "E", "X₁", "X₂", "X₃", "U", "S", "★"];
  const totalPts = tiers.reduce((s, r) => s + (r.total_points ?? 0), 0);

  const lines: string[] = [
    `Relationship Points Summary: ${totalPts} total pts across ${tiers.length} linked connection(s).`,
  ];
  if (tiers.length > 0) {
    lines.push("Tiers:");
    for (const r of tiers.slice(0, 10)) {
      const other = r.user_a_id === uid ? r.user_b_id : r.user_a_id;
      const letter = letters[r.current_tier] ?? "J";
      lines.push(`  • ${other}: Tier ${letter} (${r.total_points} pts)`);
    }
  }
  if (txs.length > 0) {
    lines.push("Recent Point Ledger:");
    for (const tx of txs) {
      lines.push(`  • +${tx.points} pts — ${tx.action_type} (${tx.created_at})`);
    }
  }
  return { ok: true, message: lines.join("\n") };
}

/** Delete a BLXCKBOOK journal entry (and its contact links), matched by id or title. */
export async function deleteJournalEntry(
  session: AuthenticatedAccountSession,
  entryIdOrTitle: string,
): Promise<JournalEntryMutationResult> {
  const vault = resolveVaultClient(session, "blxckbook");
  const entry = await findJournalEntry(vault, entryIdOrTitle);
  if (!entry) {
    return { ok: false, message: `No journal entry matching "${entryIdOrTitle}" found.` };
  }

  await vault.client
    .from("journal_contact_links")
    .delete()
    .eq("journal_id", entry.id)
    .eq("user_id", vault.effectiveUserId);

  const { error } = await vault.client
    .from("journal_entries")
    .delete()
    .eq("id", entry.id)
    .eq("user_id", vault.effectiveUserId);
  if (error) return { ok: false, message: `Delete failed: ${error.message}` };

  return { ok: true, message: `Deleted journal entry "${entry.title}".` };
}

/** Delete a BLXCKBOOK contact or NXT vessel by fuzzy name match. */
export async function deleteContact(
  session: AuthenticatedAccountSession,
  target: DashboardTarget,
  contactName: string,
): Promise<UpdateContactResult> {
  let vault;
  try {
    vault = resolveVaultClient(session, target);
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }

  const table = target === "blxckbook" ? "contacts" : "vessels";
  const { data: rows } = await vault.client
    .from(table)
    .select("*")
    .eq("user_id", vault.effectiveUserId);

  const match = fuzzyMatchContact((rows ?? []) as { name: string }[], contactName);
  if (!match) {
    return { ok: false, message: `No ${target} contact matching "${contactName}" found.` };
  }
  const row = match as Record<string, unknown>;

  const { error } = await vault.client
    .from(table)
    .delete()
    .eq("id", row.id)
    .eq("user_id", vault.effectiveUserId);
  if (error) return { ok: false, message: `Delete failed: ${error.message}` };

  return { ok: true, message: `Deleted ${target} contact "${row.name}".` };
}

export interface ContactEventMutationResult {
  ok: boolean;
  message: string;
  eventId?: string;
}

function formatIsoDateOnly(eventDate: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(eventDate.trim());
  if (m && m[1]) return m[1];
  const parsed = new Date(eventDate);
  if (!Number.isNaN(parsed.getTime())) {
    return parsed.toISOString().slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
}

export function buildEventDashboardLinks(eventDate: string): {
  calendarUrl: string;
  timelineUrl: string;
} {
  const dateOnly = formatIsoDateOnly(eventDate);
  return {
    calendarUrl: `https://dxsh.nxt.jexxx.us/dates?layout=calendar&date=${dateOnly}`,
    timelineUrl: "https://dxsh.blxckbook.jexxx.us/#timeline",
  };
}

/**
 * Create an NXT contact_events row (a logged date/event), linked to a
 * vessel by name. Column names verified live against a real (throwaway
 * test) row after the schema (public.contact_events: id, user_id,
 * vessel_id, event_date, event_type, title, location, notes, created_at,
 * updated_at — see supabase/supabase/migrations/20260708223504_remote_schema.sql
 * line ~1289) turned out to differ from the initial assumption (vessel_id,
 * not contact_id; event_type, not kind).
 */
export async function addContactEvent(
  session: AuthenticatedAccountSession,
  contactName: string,
  fields: {
    title: string;
    eventDate: string;
    eventType?: string;
    location?: string;
    notes?: string;
    sendInvite?: boolean;
  },
): Promise<ContactEventMutationResult> {
  const vault = resolveVaultClient(session, "nxt");
  const { data: vessels } = await vault.client
    .from("vessels")
    .select("*")
    .eq("user_id", vault.effectiveUserId);
  const vessel = fuzzyMatchContact(
    (vessels ?? []) as { name: string; id: string; linked_ecosystem_id?: string | null }[],
    contactName,
  );
  if (!vessel) {
    return { ok: false, message: `No NXT contact matching "${contactName}" found.` };
  }

  const row: Record<string, unknown> = {
    user_id: vault.effectiveUserId,
    vessel_id: vessel.id,
    title: fields.title,
    event_date: fields.eventDate,
    event_type: fields.eventType ?? "date",
  };
  if (fields.location !== undefined) row.location = fields.location;
  if (fields.notes !== undefined) row.notes = fields.notes;

  const { data: inserted, error } = await vault.client
    .from("contact_events")
    .insert(row)
    .select("id")
    .single();

  if (error || !inserted) {
    return { ok: false, message: `Failed to add event: ${error?.message ?? "unknown error"}` };
  }

  const links = buildEventDashboardLinks(fields.eventDate);
  let inviteNote = "";
  if (fields.sendInvite && vessel.linked_ecosystem_id) {
    const { error: inviteErr } = await vault.client.from("event_invites").insert({
      organizer_user_id: vault.effectiveUserId,
      invitee_user_id: vessel.linked_ecosystem_id,
      organizer_name: "Someone on JEXXXUS",
      organizer_avatar_url: null,
      title: fields.title,
      event_date: fields.eventDate,
      event_type: fields.eventType ?? "date",
      location: fields.location ?? null,
      notes: fields.notes ?? null,
    });
    inviteNote = inviteErr
      ? `\nNote: Could not send mutual invite (${inviteErr.message}).`
      : `\nMutual date invitation sent to ${vessel.name} (+5 Relationship Points).`;
  } else if (fields.sendInvite && !vessel.linked_ecosystem_id) {
    inviteNote = `\nNote: ${vessel.name} is not linked to a JEXXXUS member account yet, so the date was logged privately on your calendar.`;
  }

  return {
    ok: true,
    message:
      `Added event "${fields.title}" with ${vessel.name} on ${formatIsoDateOnly(fields.eventDate)} (id: ${inserted.id}).` +
      inviteNote +
      `\n- Open in NXT Calendar: ${links.calendarUrl}` +
      `\n- Open in BLXCKBOOK Timeline: ${links.timelineUrl}`,
    eventId: inserted.id as string,
  };
}

/**
 * Send a mutual date invite to a Clerk-linked contact AND log the organizer's
 * own contact_events row so both parties see the shared experience.
 */
export async function sendDateInvite(
  session: AuthenticatedAccountSession,
  contactName: string,
  fields: {
    title: string;
    eventDate: string;
    eventType?: string;
    location?: string;
    notes?: string;
  },
): Promise<ContactEventMutationResult> {
  return addContactEvent(session, contactName, { ...fields, sendInvite: true });
}

/**
 * Accept or decline a pending mutual date invite (public.event_invites).
 * On accept: finds/creates linked vessel, logs contact_events (which mirrors to
 * api.timeline_events), marks invite accepted (+10 pts), and restores any
 * archived relationship tier.
 */
export async function respondToDateInvite(
  session: AuthenticatedAccountSession,
  inviteId: string,
  accept: boolean,
): Promise<ContactEventMutationResult> {
  const vault = resolveVaultClient(session, "nxt");
  const { data: invite, error: fetchErr } = await vault.client
    .from("event_invites")
    .select("*")
    .eq("id", inviteId)
    .eq("invitee_user_id", vault.effectiveUserId)
    .maybeSingle();

  if (fetchErr || !invite) {
    return {
      ok: false,
      message: `No pending date invite matching "${inviteId}" found for your account.`,
    };
  }

  if (invite.status !== "pending") {
    return {
      ok: false,
      message: `Date invitation "${invite.title}" is already ${String(invite.status ?? "processed")} and cannot be modified again.`,
    };
  }

  if (!accept) {
    const { data: updated, error } = await vault.client
      .from("event_invites")
      .update({ status: "declined", updated_at: new Date().toISOString() })
      .eq("id", inviteId)
      .eq("invitee_user_id", vault.effectiveUserId)
      .eq("status", "pending")
      .select("id")
      .maybeSingle();
    if (error) {
      return { ok: false, message: `Failed to decline invite: ${error.message}` };
    }
    if (!updated) {
      return {
        ok: false,
        message: `Date invitation "${invite.title}" is no longer pending.`,
      };
    }
    return {
      ok: true,
      message: `Declined date invitation "${invite.title}" from ${invite.organizer_name}.`,
    };
  }

  const { data: existing } = await vault.client
    .from("vessels")
    .select("id")
    .eq("user_id", vault.effectiveUserId)
    .eq("linked_ecosystem_id", invite.organizer_user_id)
    .maybeSingle();

  let vesselId = (existing as { id?: string } | null)?.id;
  if (!vesselId) {
    const { data: created, error: vesselErr } = await vault.client
      .from("vessels")
      .insert({
        user_id: vault.effectiveUserId,
        name: invite.organizer_name,
        avatar_url: invite.organizer_avatar_url ?? null,
        linked_ecosystem_id: invite.organizer_user_id,
      })
      .select("id")
      .single();
    if (vesselErr || !created) {
      return {
        ok: false,
        message: `Failed to link organizer contact: ${vesselErr?.message ?? "unknown error"}`,
      };
    }
    vesselId = created.id as string;
    await vault.client.rpc("record_contact_added", {
      p_contact_user_id: invite.organizer_user_id,
    });
  }

  // Atomically claim the pending invite before inserting side-effect rows to prevent double-accept.
  const { data: claimed, error: statusErr } = await vault.client
    .from("event_invites")
    .update({ status: "accepted", updated_at: new Date().toISOString() })
    .eq("id", inviteId)
    .eq("invitee_user_id", vault.effectiveUserId)
    .eq("status", "pending")
    .select("id")
    .maybeSingle();
  if (statusErr) {
    return { ok: false, message: `Failed to mark invite accepted: ${statusErr.message}` };
  }
  if (!claimed) {
    return {
      ok: false,
      message: `Date invitation "${invite.title}" is no longer pending.`,
    };
  }

  const { data: insertedEvent, error: eventErr } = await vault.client
    .from("contact_events")
    .insert({
      user_id: vault.effectiveUserId,
      vessel_id: vesselId,
      event_date: invite.event_date,
      event_type: invite.event_type ?? "date",
      title: invite.title,
      location: invite.location ?? null,
      notes: invite.notes ?? null,
    })
    .select("id")
    .single();
  if (eventErr) {
    return { ok: false, message: `Failed to log accepted date: ${eventErr.message}` };
  }

  await vault.client.rpc("restore_relationship", {
    p_contact_user_id: invite.organizer_user_id,
  });

  const links = buildEventDashboardLinks(String(invite.event_date));
  const eventId = typeof insertedEvent?.id === "string" ? insertedEvent.id : undefined;
  return {
    ok: true,
    ...(eventId ? { eventId } : {}),
    message:
      `Accepted date invitation "${invite.title}" from ${invite.organizer_name} (+10 Relationship Points) and added to your calendar.` +
      `\n- Open in NXT Calendar: ${links.calendarUrl}` +
      `\n- Open in BLXCKBOOK Timeline: ${links.timelineUrl}`,
  };
}

/** Update an NXT contact_events row, matched by id. */
export async function updateContactEvent(
  session: AuthenticatedAccountSession,
  eventId: string,
  updates: { title?: string; eventDate?: string; eventType?: string; location?: string; notes?: string },
): Promise<ContactEventMutationResult> {
  const vault = resolveVaultClient(session, "nxt");
  const fields: Record<string, unknown> = {};
  if (updates.title !== undefined) fields.title = updates.title;
  if (updates.eventDate !== undefined) fields.event_date = updates.eventDate;
  if (updates.eventType !== undefined) fields.event_type = updates.eventType;
  if (updates.location !== undefined) fields.location = updates.location;
  if (updates.notes !== undefined) fields.notes = updates.notes;
  if (Object.keys(fields).length === 0) {
    return { ok: false, message: "No updatable fields provided (title, eventDate, eventType, location, notes)." };
  }

  const { error } = await vault.client
    .from("contact_events")
    .update(fields)
    .eq("id", eventId)
    .eq("user_id", vault.effectiveUserId);
  if (error) return { ok: false, message: `Update failed: ${error.message}` };
  return { ok: true, message: `Updated event ${eventId}.` };
}

/** Delete an NXT contact_events row, matched by id. */
export async function deleteContactEvent(
  session: AuthenticatedAccountSession,
  eventId: string,
): Promise<ContactEventMutationResult> {
  const vault = resolveVaultClient(session, "nxt");
  const { error } = await vault.client
    .from("contact_events")
    .delete()
    .eq("id", eventId)
    .eq("user_id", vault.effectiveUserId);
  if (error) return { ok: false, message: `Delete failed: ${error.message}` };
  return { ok: true, message: `Deleted event ${eventId}.` };
}

export type PlaylistAction =
  | "create"
  | "rename"
  | "delete"
  | "add_video"
  | "remove_video";

export interface ManagePlaylistResult {
  ok: boolean;
  message: string;
}

/** JEXXXUS | TV custom playlist mutations — always the signed-in user's own. */
export async function managePlaylist(
  session: AuthenticatedAccountSession,
  action: PlaylistAction,
  playlistName: string,
  options?: { newName?: string; videoId?: string; isPrivate?: boolean },
): Promise<ManagePlaylistResult> {
  const tv = resolveTvClient(session);

  const findPlaylist = async (): Promise<{ id: string; name: string } | null> => {
    const { data } = await tv.client
      .from("playlists")
      .select("id, name")
      .eq("user_id", tv.effectiveUserId);
    const rows = (data ?? []) as { id: string; name: string }[];
    const needle = normalizeName(playlistName);
    return (
      rows.find((r) => normalizeName(r.name) === needle) ??
      rows.find((r) => normalizeName(r.name).includes(needle)) ??
      null
    );
  };

  switch (action) {
    case "create": {
      const { error } = await tv.client.from("playlists").insert({
        user_id: tv.effectiveUserId,
        name: playlistName,
        is_private: options?.isPrivate ?? true,
      });
      if (error) return { ok: false, message: `Failed to create playlist: ${error.message}` };
      return { ok: true, message: `Created playlist "${playlistName}".` };
    }

    case "rename": {
      if (!options?.newName) {
        return { ok: false, message: "newName is required for action=rename." };
      }
      const playlist = await findPlaylist();
      if (!playlist) return { ok: false, message: `No playlist matching "${playlistName}" found.` };
      const { error } = await tv.client
        .from("playlists")
        .update({ name: options.newName })
        .eq("id", playlist.id)
        .eq("user_id", tv.effectiveUserId);
      if (error) return { ok: false, message: `Rename failed: ${error.message}` };
      return { ok: true, message: `Renamed playlist "${playlist.name}" to "${options.newName}".` };
    }

    case "delete": {
      const playlist = await findPlaylist();
      if (!playlist) return { ok: false, message: `No playlist matching "${playlistName}" found.` };
      const { error } = await tv.client
        .from("playlists")
        .delete()
        .eq("id", playlist.id)
        .eq("user_id", tv.effectiveUserId);
      if (error) return { ok: false, message: `Delete failed: ${error.message}` };
      return { ok: true, message: `Deleted playlist "${playlist.name}".` };
    }

    case "add_video": {
      if (!options?.videoId) {
        return { ok: false, message: "videoId is required for action=add_video." };
      }
      const playlist = await findPlaylist();
      if (!playlist) return { ok: false, message: `No playlist matching "${playlistName}" found.` };
      const { error } = await tv.client.from("playlist_items").insert({
        playlist_id: playlist.id,
        video_id: options.videoId,
      });
      if (error) return { ok: false, message: `Failed to add video: ${error.message}` };
      return { ok: true, message: `Added video ${options.videoId} to "${playlist.name}".` };
    }

    case "remove_video": {
      if (!options?.videoId) {
        return { ok: false, message: "videoId is required for action=remove_video." };
      }
      const playlist = await findPlaylist();
      if (!playlist) return { ok: false, message: `No playlist matching "${playlistName}" found.` };
      const { error } = await tv.client
        .from("playlist_items")
        .delete()
        .eq("playlist_id", playlist.id)
        .eq("video_id", options.videoId);
      if (error) return { ok: false, message: `Failed to remove video: ${error.message}` };
      return { ok: true, message: `Removed video ${options.videoId} from "${playlist.name}".` };
    }
  }
}

interface SyncableContact {
  id?: string;
  name?: string;
  [key: string]: unknown;
}

interface SyncableJournalEntry {
  id?: string;
  title?: string;
  content?: string;
  tags?: string[];
  [key: string]: unknown;
}

/**
 * Re-apply a (possibly hand-edited) BLXCKBOOK export back to Supabase.
 * Rows with an `id` matching an existing row are updated; rows without an
 * `id` (or whose `id` doesn't match anything) are treated as new and
 * inserted. Never deletes — a row missing from the file is left untouched,
 * since inferring "the user deleted this" from absence is too easy to get
 * wrong (e.g. a truncated/partial export).
 */
export async function syncBlxckbookExport(
  session: AuthenticatedAccountSession,
  payload: { contacts?: SyncableContact[]; journal_entries?: SyncableJournalEntry[] },
): Promise<string> {
  const vault = resolveVaultClient(session, "blxckbook");
  const summary: string[] = [];

  if (payload.contacts?.length) {
    let updated = 0;
    let created = 0;
    let skipped = 0;
    for (const row of payload.contacts) {
      const { fields, rejected } = sanitizeContactUpdates(row);
      delete fields.id;
      if (rejected.length > 0) skipped++;

      if (row.id) {
        const { error } = await vault.client
          .from("contacts")
          .update(fields)
          .eq("id", row.id)
          .eq("user_id", vault.effectiveUserId);
        if (!error) updated++;
        else skipped++;
      } else if (row.name) {
        const { error } = await vault.client
          .from("contacts")
          .insert({ ...fields, user_id: vault.effectiveUserId });
        if (!error) created++;
        else skipped++;
      } else {
        skipped++;
      }
    }
    summary.push(`contacts: ${updated} updated, ${created} created, ${skipped} skipped`);
  }

  if (payload.journal_entries?.length) {
    let updated = 0;
    let created = 0;
    let skipped = 0;
    for (const row of payload.journal_entries) {
      const fields: Record<string, unknown> = {};
      if (row.title !== undefined) fields.title = row.title;
      if (row.content !== undefined) fields.content = row.content;
      if (row.tags !== undefined) fields.tags = row.tags;

      if (row.id) {
        const { error } = await vault.client
          .from("journal_entries")
          .update(fields)
          .eq("id", row.id)
          .eq("user_id", vault.effectiveUserId);
        if (!error) updated++;
        else skipped++;
      } else if (row.title || row.content) {
        const { error } = await vault.client
          .from("journal_entries")
          .insert({ ...fields, user_id: vault.effectiveUserId });
        if (!error) created++;
        else skipped++;
      } else {
        skipped++;
      }
    }
    summary.push(`journal_entries: ${updated} updated, ${created} created, ${skipped} skipped`);
  }

  return summary.length > 0 ? summary.join("; ") : "Nothing to sync — no contacts or journal_entries in file.";
}

export interface GenerateCallSummaryOptions {
  transcriptId?: string;
  contactName?: string;
  limit?: number;
  regenerate?: boolean;
}

const DEFAULT_CALL_SUMMARY_URL = "https://blxckchat.jexxx.us/api/mini/call-summary";

/**
 * Generate and persist AI summaries for BLXCKBOOK / NXT call transcripts
 * (`public.contact_call_transcripts.ai_summary`) via BLXCKCHAT's call-summary
 * endpoint using the signed-in user's Clerk JWT.
 */
export async function generateCallSummary(
  session: AuthenticatedAccountSession,
  options: GenerateCallSummaryOptions = {},
): Promise<string> {
  const nxtVault = resolveVaultClient(session, "nxt");
  const bbVault = resolveVaultClient(session, "blxckbook");
  const userId = nxtVault.effectiveUserId;

  const limit = Math.min(Math.max(1, Math.floor(options.limit ?? 5)), 10);
  const regenerate = options.regenerate === true;
  const transcriptId = options.transcriptId?.trim() || undefined;
  const contactName = options.contactName?.trim() || undefined;

  let contactIdFilter: string | undefined;
  if (!transcriptId && contactName) {
    const { data: contacts } = await bbVault.client
      .from("contacts")
      .select("id, name")
      .eq("user_id", userId)
      .limit(200);
    const matched = fuzzyMatchContact(
      (contacts ?? []) as Array<{ id: string; name: string }>,
      contactName,
    );
    if (matched) {
      contactIdFilter = matched.id;
    }
  }

  let q = nxtVault.client
    .from("contact_call_transcripts")
    .select("*")
    .eq("user_id", userId)
    .order("started_at", { ascending: false })
    .limit(transcriptId ? 1 : 25);

  if (transcriptId) {
    q = q.eq("id", transcriptId);
  } else if (contactIdFilter) {
    q = q.eq("contact_id", contactIdFilter);
  } else if (contactName) {
    q = q.ilike("contact_name", `%${contactName}%`);
  }

  const { data: rows, error } = await q;
  if (error) {
    return `Error: could not load call transcripts: ${error.message}`;
  }
  if (!rows || rows.length === 0) {
    return transcriptId
      ? `No call transcript found with id "${transcriptId}".`
      : contactName
        ? `No saved call transcripts found for "${contactName}".`
        : "No saved call transcripts found in your vault.";
  }

  const targets = rows
    .filter((r: Record<string, unknown>) => {
      if (regenerate) return true;
      const existing = typeof r.ai_summary === "string" ? r.ai_summary.trim() : "";
      return !existing;
    })
    .slice(0, limit);

  if (targets.length === 0) {
    return "All matching call transcripts already have AI summaries. Pass regenerate: true to regenerate them.";
  }

  const token =
    (await session.resolveAccessToken?.().catch(() => null)) ||
    session.creds.accessToken?.trim() ||
    "";
  if (!token) {
    return "Error: Clerk access token unavailable. Run `jexxxus auth login` or sign in to BLXCKCHAT.";
  }

  const rawEndpoint =
    process.env.BLXCKCHAT_CALL_SUMMARY_URL?.trim() || DEFAULT_CALL_SUMMARY_URL;
  const endpoint = validateJexxxusServiceUrl(rawEndpoint, "BLXCKCHAT_CALL_SUMMARY_URL");

  const results: string[] = [];
  for (const row of targets as Array<Record<string, unknown>>) {
    const id = String(row.id ?? "");
    const who = String(row.contact_name ?? "Contact");
    const when =
      typeof row.started_at === "string"
        ? row.started_at.slice(0, 16).replace("T", " ")
        : "?";
    const callType = row.call_type === "audio" ? "audio" : "video";
    const durationSec = typeof row.duration_sec === "number" ? row.duration_sec : 0;
    const participants =
      Array.isArray(row.participants) && row.participants.length > 0
        ? row.participants.map((p) => String(p)).filter(Boolean)
        : [who];
    const transcript = String(row.transcript ?? "").trim();

    if (!transcript) {
      results.push(`- **${who}** (${when}, id: \`${id}\`): skipped — empty transcript.`);
      continue;
    }

    let summary = "";
    let modelMeta = "";
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          transcript: transcript.slice(0, 24000),
          contactNames: participants,
          durationSec,
          callType,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        summary?: string;
        provider?: string;
        model?: string;
        message?: string;
        error?: string;
      };
      if (!res.ok) {
        results.push(
          `- **${who}** (${when}, id: \`${id}\`): failed (${res.status}) — ${data.message || data.error || "summary endpoint error"}.`,
        );
        continue;
      }
      summary = (data.summary ?? "").trim();
      if (!summary) {
        results.push(`- **${who}** (${when}, id: \`${id}\`): failed — empty summary returned.`);
        continue;
      }
      if (data.provider || data.model) {
        modelMeta = ` [${[data.provider, data.model].filter(Boolean).join("/")}]`;
      }
    } catch (err) {
      results.push(
        `- **${who}** (${when}, id: \`${id}\`): request failed — ${err instanceof Error ? err.message : String(err)}.`,
      );
      continue;
    }

    const { error: updateErr } = await nxtVault.client
      .from("contact_call_transcripts")
      .update({ ai_summary: summary, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId);

    if (updateErr) {
      results.push(
        `- **${who}** (${when}, id: \`${id}\`): generated summary but failed to save: ${updateErr.message}`,
      );
      continue;
    }

    results.push(
      `### ${who} — ${callType === "audio" ? "Audio" : "Video"} Call (${when}, ${row.word_count ?? 0} words, id: \`${id}\`)${modelMeta}\n${summary}`,
    );
  }

  return `Generated AI call summaries (${targets.length} processed, synced to BLXCKBOOK & NXT):\n\n${results.join("\n\n---\n\n")}`;
}

export type { SupabaseClient };
export type { ContactUpdatableField };
