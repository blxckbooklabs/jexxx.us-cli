import * as crypto from "crypto";
import type { BlxckchatTool } from "./types.js";
import {
  resolveAuthenticatedAccountSession,
  type AuthenticatedAccountSession,
} from "../../account-data/session.js";

function extractClient(session: AuthenticatedAccountSession) {
  if (!session.blxckbook) return null;
  return { blxckbook: session.blxckbook, userId: session.creds.userId };
}

function missingColumn(message: string | undefined): boolean {
  return /column .* does not exist|schema cache/i.test(message || "");
}

const VISIBILITIES = new Set(["public", "connections", "exclusive"]);
const MEDIA_KINDS = new Set(["photo", "video"]);
/** Decoded upload cap. shortcut: 4MB inline base64, larger files use an existing storage path. */
export const MAX_VAULT_UPLOAD_BYTES = 4_000_000;

export function clipText(value: unknown, max: number): string | undefined {
  if (value == null) return undefined;
  const text = String(value).trim();
  if (!text) return undefined;
  return text.slice(0, max);
}

export function parseVisibility(value: unknown, fallback: string): string | { error: string } {
  if (value == null || String(value).trim() === "") return fallback;
  const visibility = String(value).trim();
  if (!VISIBILITIES.has(visibility)) {
    return { error: "visibility must be public, connections, or exclusive." };
  }
  return visibility;
}

export function ownedStoragePath(userId: string, raw: unknown): string | { error: string } {
  const storagePath = String(raw || "").trim().replace(/^\/+/, "");
  if (!storagePath || storagePath.includes("..") || storagePath.includes("\\")) {
    return { error: "storagePath must stay inside the signed-in user's vault-media folder." };
  }
  const prefix = `${userId}/`;
  if (!storagePath.startsWith(prefix) || storagePath.length <= prefix.length) {
    return { error: `storagePath must start with ${prefix}` };
  }
  return storagePath;
}

export function safeVaultFilename(raw: unknown): string | { error: string } {
  const name = String(raw || "upload.bin").trim().split(/[/\\]/).pop() || "upload.bin";
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") return { error: "filename is required." };
  return cleaned.slice(0, 120);
}

/** Per-kind MIME allowlist for vault-media uploads — active-content types are never allowed. */
const VAULT_MIME_ALLOWLIST: Record<string, string[]> = {
  photo: ["image/jpeg", "image/png", "image/webp", "image/gif"],
  video: ["video/mp4", "video/webm", "video/quicktime"],
};

const VAULT_MIME_MAGIC: Array<{ mime: string; test: (b: Buffer) => boolean }> = [
  { mime: "image/jpeg", test: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
  { mime: "image/png", test: (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])) },
  { mime: "image/gif", test: (b) => b.subarray(0, 6).toString("ascii").startsWith("GIF8") },
  {
    mime: "image/webp",
    test: (b) => b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP",
  },
  { mime: "video/webm", test: (b) => b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3])) },
  {
    mime: "video/mp4",
    test: (b) => b.length >= 8 && b.subarray(4, 8).toString("ascii") === "ftyp",
  },
  {
    mime: "video/quicktime",
    test: (b) => b.length >= 8 && b.subarray(4, 8).toString("ascii") === "ftyp" && b.subarray(8, 12).toString("ascii").includes("qt"),
  },
];

/**
 * Validate a vault-media upload against the allowlist: MIME must be allowed for
 * the asset kind, the filename extension must match, and the magic bytes must
 * agree — rejects active content (HTML, SVG, scripts) at every layer.
 */
export function validateVaultMedia(
  bytes: Buffer,
  contentType: string,
  kind: string,
  filename: string,
): string | { error: string } {
  const mime = (contentType.toLowerCase().split(";")[0] ?? "").trim();
  const allowed = VAULT_MIME_ALLOWLIST[kind];
  if (!allowed) return { error: `Unknown media kind "${kind}".` };
  if (!allowed.includes(mime)) {
    return { error: `contentType "${mime}" is not allowed for ${kind} uploads (allowed: ${allowed.join(", ")}).` };
  }
  const ext = (filename.match(/\.[A-Za-z0-9]+$/) ?? [""])[0].toLowerCase();
  const extMatches: Record<string, string[]> = {
    "image/jpeg": [".jpg", ".jpeg"],
    "image/png": [".png"],
    "image/webp": [".webp"],
    "image/gif": [".gif"],
    "video/mp4": [".mp4"],
    "video/webm": [".webm"],
    "video/quicktime": [".mov", ".qt"],
  };
  if (!extMatches[mime]?.includes(ext)) {
    return { error: `File extension "${ext || "(none)"}" does not match contentType "${mime}".` };
  }
  const magicOk = VAULT_MIME_MAGIC.some((m) => m.mime === mime && m.test(bytes));
  if (!magicOk) {
    return { error: `File contents do not match contentType "${mime}".` };
  }
  return mime;
}

function decodeMediaBase64(raw: unknown): Buffer | { error: string } {
  const text = String(raw || "").trim();
  if (!text) return { error: "mediaBase64 is empty." };
  const payload = text.includes(",") ? text.slice(text.indexOf(",") + 1) : text;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(payload, "base64");
  } catch {
    return { error: "mediaBase64 is not valid base64." };
  }
  if (bytes.length === 0) return { error: "mediaBase64 decoded to an empty file." };
  if (bytes.length > MAX_VAULT_UPLOAD_BYTES) {
    return { error: `Upload is ${bytes.length} bytes. The limit is ${MAX_VAULT_UPLOAD_BYTES}.` };
  }
  return bytes;
}

export const getContactMessageHistoryTool: BlxckchatTool = {
  name: "get_contact_message_history",
  description:
    "Pull message history with any BLXCKBOOK contact — both official Clerk-linked users (chat_messages) and simulated / AI persona conversations (simulated_chat_messages).",
  parameters: {
    type: "object",
    properties: {
      contactName: { type: "string", description: "Contact or persona display name." },
      contactId: { type: "string", description: "Optional contact UUID." },
      roomId: { type: "string", description: "Optional chat_rooms UUID." },
      limit: { type: "number", description: "Max messages per thread (default 40)." },
    },
  },
  requiresConfirmation: false,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    const ctx = extractClient(resolved.session);
    if (!ctx) {
      return (
        "Error: Vault client unavailable. Sign in with /auth login — end users need no Supabase keys. " +
        "If you just upgraded the CLI, run `jexxxus update` then retry."
      );
    }
    const { blxckbook, userId } = ctx;
    const limit = Math.min(80, Math.max(1, Number(args.limit) || 40));
    const contactNameQ = String(args.contactName || "").trim();
    const contactIdQ = String(args.contactId || "").trim();
    const roomIdQ = String(args.roomId || "").trim();

    const { data: contactsData } = await blxckbook
      .from("contacts")
      .select("id, name, linked_ecosystem_id")
      .eq("user_id", userId);
    const allContacts = (contactsData ?? []) as Array<{
      id: string;
      name: string;
      linked_ecosystem_id: string | null;
    }>;
    const matchedContacts = allContacts.filter((c) => {
      if (contactIdQ && c.id === contactIdQ) return true;
      if (contactNameQ && c.name.toLowerCase().includes(contactNameQ.toLowerCase())) return true;
      return !contactIdQ && !contactNameQ;
    });

    const { data: myMemberships } = await blxckbook
      .from("chat_room_members")
      .select("room_id")
      .eq("user_id", userId);
    const myRoomIds = ((myMemberships ?? []) as Array<{ room_id: string }>).map(
      (m) => m.room_id,
    );
    let targetRoomIds = roomIdQ ? [roomIdQ] : myRoomIds;

    if (!roomIdQ && myRoomIds.length > 0 && (contactNameQ || contactIdQ)) {
      const ecoIds = new Set(
        matchedContacts
          .map((c) => c.linked_ecosystem_id)
          .filter((x): x is string => Boolean(x)),
      );
      const { data: peerMembers } = await blxckbook
        .from("chat_room_members")
        .select("room_id, user_id, display_name")
        .in("room_id", myRoomIds)
        .neq("user_id", userId);
      targetRoomIds = Array.from(
        new Set(
          ((peerMembers ?? []) as Array<{ room_id: string; user_id: string; display_name: string | null }>)
            .filter(
              (m) =>
                ecoIds.has(m.user_id) ||
                (contactNameQ &&
                  (m.display_name || "")
                    .toLowerCase()
                    .includes(contactNameQ.toLowerCase())),
            )
            .map((m) => m.room_id),
        ),
      );
    }

    let realMessages: Array<Record<string, unknown>> = [];
    if (targetRoomIds.length > 0) {
      const { data: msgs } = await blxckbook
        .from("chat_messages")
        .select("id, room_id, sender_id, sender_name, body, created_at")
        .in("room_id", targetRoomIds.slice(0, 10))
        .order("created_at", { ascending: false })
        .limit(limit);
      realMessages = ((msgs ?? []) as Array<Record<string, unknown>>).reverse();
    }

    let simQuery = blxckbook
      .from("simulated_chat_messages")
      .select("id, contact_id, contact_name, role, content, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (contactIdQ) simQuery = simQuery.eq("contact_id", contactIdQ);
    else if (contactNameQ) simQuery = simQuery.ilike("contact_name", `%${contactNameQ}%`);
    const { data: simRows } = await simQuery;

    return JSON.stringify({
      matchedContacts,
      realMessages,
      simulatedMessages: ((simRows ?? []) as Array<Record<string, unknown>>).reverse(),
    });
  },
};

export const sendContactMessageTool: BlxckchatTool = {
  name: "send_contact_message",
  description:
    "Send a message to any BLXCKBOOK contact on the user's behalf, automatically prefixed with `[BLXCKCHAT]`.",
  parameters: {
    type: "object",
    properties: {
      contactName: { type: "string", description: "Contact or persona display name." },
      contactId: { type: "string", description: "Optional contact UUID." },
      roomId: { type: "string", description: "Optional chat_rooms UUID." },
      message: { type: "string", description: "Message body to send." },
    },
    required: ["message"],
  },
  requiresConfirmation: true,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    const ctx = extractClient(resolved.session);
    if (!ctx) {
      return (
        "Error: Vault client unavailable. Sign in with /auth login — end users need no Supabase keys. " +
        "If you just upgraded the CLI, run `jexxxus update` then retry."
      );
    }
    const { blxckbook, userId } = ctx;
    const rawMsg = String(args.message || "").trim();
    if (!rawMsg) return "Error: message is required.";
    const finalBody = rawMsg.startsWith("[BLXCKCHAT]")
      ? rawMsg
      : `[BLXCKCHAT] ${rawMsg}`;

    const contactIdQ = String(args.contactId || "").trim();
    const contactNameQ = String(args.contactName || "").trim();
    let targetRoomId = String(args.roomId || "").trim() || null;

    let matchedContact: {
      id: string;
      name: string;
      linked_ecosystem_id: string | null;
    } | null = null;

    if (!targetRoomId && (contactIdQ || contactNameQ)) {
      const { data: contactsData } = await blxckbook
        .from("contacts")
        .select("id, name, linked_ecosystem_id")
        .eq("user_id", userId);
      const list = (contactsData ?? []) as Array<{
        id: string;
        name: string;
        linked_ecosystem_id: string | null;
      }>;
      matchedContact =
        list.find((c) =>
          contactIdQ
            ? c.id === contactIdQ
            : c.name.toLowerCase() === contactNameQ.toLowerCase(),
        ) ??
        list.find((c) =>
          contactNameQ
            ? c.name.toLowerCase().includes(contactNameQ.toLowerCase())
            : false,
        ) ??
        null;
      if (!matchedContact) {
        return `Error: No contact found matching "${contactNameQ || contactIdQ}".`;
      }
    }

    if (targetRoomId || matchedContact?.linked_ecosystem_id) {
      if (!targetRoomId && matchedContact?.linked_ecosystem_id) {
        const peerId = matchedContact.linked_ecosystem_id;
        const { data: myMems } = await blxckbook
          .from("chat_room_members")
          .select("room_id")
          .eq("user_id", userId);
        const myRoomIds = ((myMems ?? []) as Array<{ room_id: string }>).map(
          (m) => m.room_id,
        );
        if (myRoomIds.length > 0) {
          const { data: shared } = await blxckbook
            .from("chat_room_members")
            .select("room_id")
            .in("room_id", myRoomIds)
            .eq("user_id", peerId);
          if (shared && shared.length > 0) {
            targetRoomId = (shared[0] as { room_id: string }).room_id;
          }
        }
        if (!targetRoomId) {
          const { data: created, error: roomErr } = await blxckbook
            .from("chat_rooms")
            .insert({ kind: "direct", created_by: userId })
            .select("id")
            .single();
          if (roomErr || !created) {
            return `Error creating chat room: ${roomErr?.message || "unknown"}`;
          }
          targetRoomId = (created as { id: string }).id;
          await blxckbook.from("chat_room_members").insert([
            { room_id: targetRoomId, user_id: userId, display_name: "You", role: "owner" },
            { room_id: targetRoomId, user_id: peerId, display_name: matchedContact.name, role: "member" },
          ]);
        }
      }
      if (targetRoomId) {
        const { data: sent, error: msgErr } = await blxckbook
          .from("chat_messages")
          .insert({ room_id: targetRoomId, sender_id: userId, sender_name: "You", body: finalBody })
          .select("id, room_id, body, created_at")
          .single();
        if (msgErr) return `Error sending message: ${msgErr.message}`;
        return JSON.stringify({ ok: true, channel: "real", message: sent });
      }
    }

    if (matchedContact) {
      const id = `sim-u-${crypto.randomUUID()}`;
      const nowIso = new Date().toISOString();
      const { error: simErr } = await blxckbook
        .from("simulated_chat_messages")
        .insert({
          id,
          user_id: userId,
          contact_id: matchedContact.id,
          contact_name: matchedContact.name,
          role: "user",
          content: finalBody,
          created_at: nowIso,
        });
      if (simErr) return `Error sending simulated message: ${simErr.message}`;
      return JSON.stringify({ ok: true, channel: "simulated", message: { id, content: finalBody, created_at: nowIso } });
    }

    return "Error: Provide contactName, contactId, or roomId.";
  },
};

export const getVaultAssetDetailsTool: BlxckchatTool = {
  name: "get_vault_asset_details",
  description:
    "Search BLXCKBOOK Vault assets by title or ID, returning metadata/context and whether/where they were shared on the Feed or in messages.",
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "Asset title to search for." },
      assetId: { type: "string", description: "Optional vault_assets UUID." },
    },
  },
  requiresConfirmation: false,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    const ctx = extractClient(resolved.session);
    if (!ctx) {
      return (
        "Error: Vault client unavailable. Sign in with /auth login — end users need no Supabase keys. " +
        "If you just upgraded the CLI, run `jexxxus update` then retry."
      );
    }
    const { blxckbook, userId } = ctx;
    const titleQ = String(args.title || "").trim();
    const assetIdQ = String(args.assetId || "").trim();

    const base = () =>
      blxckbook
        .from("vault_assets")
        .select("id, kind, title, caption, alt_text, storage_path, visibility, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(20);
    let query = base();
    if (assetIdQ) query = query.eq("id", assetIdQ);
    else if (titleQ) query = query.ilike("title", `%${titleQ}%`);
    let { data: assets, error } = await query;
    if (error && missingColumn(error.message)) {
      let legacy = blxckbook
        .from("vault_assets")
        .select("id, kind, title, caption, storage_path, visibility, created_at")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(20);
      if (assetIdQ) legacy = legacy.eq("id", assetIdQ);
      else if (titleQ) legacy = legacy.ilike("title", `%${titleQ}%`);
      const retry = await legacy;
      assets = retry.data as typeof assets;
      error = retry.error;
    }
    if (error) return `Error querying vault_assets: ${error.message}`;

    const enriched = await Promise.all(
      ((assets ?? []) as Array<{ id: string; storage_path: string }>).map(async (asset) => {
        const [postsRes, simMsgRes] = await Promise.all([
          blxckbook
            .from("profile_posts")
            .select("id, body, visibility, archived_at, created_at")
            .eq("user_id", userId)
            .eq("media_storage_path", asset.storage_path),
          blxckbook
            .from("simulated_chat_messages")
            .select("id, contact_id, contact_name, created_at")
            .eq("user_id", userId)
            .ilike("content", `%${asset.storage_path}%`),
        ]);
        return {
          ...asset,
          sharedOnFeed: postsRes.data ?? [],
          sharedInSimulatedMessages: simMsgRes.data ?? [],
        };
      }),
    );

    return JSON.stringify({ assets: enriched });
  },
};

export const listFeedPostsCliTool: BlxckchatTool = {
  name: "list_feed_posts",
  description:
    "List BLXCKBOOK Feed posts with likeCount, saveCount, viewCount, and optional archived posts.",
  parameters: {
    type: "object",
    properties: {
      includeArchived: { type: "boolean" },
      limit: { type: "number" },
    },
  },
  requiresConfirmation: false,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    const ctx = extractClient(resolved.session);
    if (!ctx) {
      return (
        "Error: Vault client unavailable. Sign in with /auth login — end users need no Supabase keys. " +
        "If you just upgraded the CLI, run `jexxxus update` then retry."
      );
    }
    const { blxckbook, userId } = ctx;
    const includeArchived = Boolean(args.includeArchived);
    const limit = Math.min(25, Math.max(1, Number(args.limit) || 10));
    let { data: posts, error } = await blxckbook
      .from("profile_posts")
      .select(
        "id, user_id, body, caption, alt_text, visibility, media_storage_path, media_kind, tagged_user_ids, archived_at, created_at",
      )
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error && missingColumn(error.message)) {
      const retry = await blxckbook
        .from("profile_posts")
        .select("id, user_id, body, visibility, media_kind, archived_at, created_at")
        .order("created_at", { ascending: false })
        .limit(limit);
      posts = retry.data as typeof posts;
      error = retry.error;
    }
    if (error) return `Error listing feed posts: ${error.message}`;
    const filtered = ((posts ?? []) as Array<{ id: string; user_id: string; archived_at?: string | null }>).filter(
      (p) => (!p.archived_at ? true : includeArchived && p.user_id === userId),
    );
    return JSON.stringify({ posts: filtered });
  },
};

export const manageOwnFeedPostCliTool: BlxckchatTool = {
  name: "manage_own_feed_post",
  description: "Archive, restore, or permanently delete one of the user's own Feed posts.",
  parameters: {
    type: "object",
    properties: {
      postId: { type: "string" },
      action: { type: "string", enum: ["archive", "restore", "permanent_delete"] },
    },
    required: ["postId", "action"],
  },
  requiresConfirmation: true,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    const ctx = extractClient(resolved.session);
    if (!ctx) {
      return (
        "Error: Vault client unavailable. Sign in with /auth login — end users need no Supabase keys. " +
        "If you just upgraded the CLI, run `jexxxus update` then retry."
      );
    }
    const { blxckbook, userId } = ctx;
    const postId = String(args.postId || "").trim();
    const action = String(args.action || "").trim();
    if (!postId) return "Error: postId is required.";
    if (action === "archive") {
      const nowIso = new Date().toISOString();
      const { error } = await blxckbook
        .from("profile_posts")
        .update({ archived_at: nowIso })
        .eq("id", postId)
        .eq("user_id", userId);
      return error ? `Error: ${error.message}` : JSON.stringify({ ok: true, postId, action, archived_at: nowIso });
    }
    if (action === "restore") {
      const { error } = await blxckbook
        .from("profile_posts")
        .update({ archived_at: null })
        .eq("id", postId)
        .eq("user_id", userId);
      return error ? `Error: ${error.message}` : JSON.stringify({ ok: true, postId, action, archived_at: null });
    }
    if (action === "permanent_delete") {
      const { error } = await blxckbook
        .from("profile_posts")
        .delete()
        .eq("id", postId)
        .eq("user_id", userId);
      return error ? `Error: ${error.message}` : JSON.stringify({ ok: true, postId, action });
    }
    return "Error: Unsupported action.";
  },
};

const POST_SELECT =
  "id, user_id, body, caption, alt_text, visibility, media_storage_path, media_kind, tagged_user_ids, archived_at, created_at";

export const createFeedPostCliTool: BlxckchatTool = {
  name: "create_feed_post",
  description:
    "Create a BLXCKBOOK Feed post for the signed-in user. body is the post text. caption and altText are optional metadata for agents and screen readers. Media must already live in vault-media (mediaStoragePath) or be created first with manage_vault_asset.",
  parameters: {
    type: "object",
    properties: {
      body: { type: "string", description: "Post text. Required unless mediaStoragePath is set." },
      caption: { type: "string" },
      altText: { type: "string", description: "Describe the media for screen readers." },
      visibility: { type: "string", enum: ["public", "connections", "exclusive"] },
      mediaStoragePath: { type: "string" },
      mediaKind: { type: "string", enum: ["photo", "video"] },
      taggedUserIds: { type: "array", items: { type: "string" } },
    },
  },
  requiresConfirmation: true,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    const ctx = extractClient(resolved.session);
    if (!ctx) return "Error: Vault client unavailable. Sign in with /auth login.";
    const { blxckbook, userId } = ctx;
    const body = clipText(args.body, 8000) ?? "";
    const mediaStoragePath = args.mediaStoragePath
      ? ownedStoragePath(userId, args.mediaStoragePath)
      : undefined;
    if (mediaStoragePath && typeof mediaStoragePath !== "string") return `Error: ${mediaStoragePath.error}`;
    if (!body && !mediaStoragePath) return "Error: body or mediaStoragePath is required.";
    const visibility = parseVisibility(args.visibility, "connections");
    if (typeof visibility !== "string") return `Error: ${visibility.error}`;
    const mediaKind = args.mediaKind == null || String(args.mediaKind).trim() === ""
      ? null
      : String(args.mediaKind).trim();
    if (mediaKind && !MEDIA_KINDS.has(mediaKind)) return "Error: mediaKind must be photo or video.";
    if (mediaStoragePath && !mediaKind) return "Error: mediaKind is required when mediaStoragePath is set.";
    const tagged = Array.isArray(args.taggedUserIds)
      ? args.taggedUserIds.map((id) => String(id).trim()).filter(Boolean).slice(0, 20)
      : [];
    const { data, error } = await blxckbook
      .from("profile_posts")
      .insert({
        user_id: userId,
        body,
        caption: clipText(args.caption, 500) ?? null,
        alt_text: clipText(args.altText, 500) ?? null,
        visibility,
        media_storage_path: mediaStoragePath ?? null,
        media_kind: mediaKind,
        tagged_user_ids: tagged,
      })
      .select(POST_SELECT)
      .single();
    if (error) return `Error creating feed post: ${error.message}`;
    return JSON.stringify({ ok: true, post: data });
  },
};

export const updateOwnFeedPostCliTool: BlxckchatTool = {
  name: "update_own_feed_post",
  description:
    "Update the signed-in user's Feed post text, caption, alt text, visibility, media, or tags. Does not archive or delete; use manage_own_feed_post for that.",
  parameters: {
    type: "object",
    properties: {
      postId: { type: "string" },
      body: { type: "string" },
      caption: { type: "string" },
      altText: { type: "string" },
      visibility: { type: "string", enum: ["public", "connections", "exclusive"] },
      mediaStoragePath: { type: "string" },
      mediaKind: { type: "string", enum: ["photo", "video"] },
      taggedUserIds: { type: "array", items: { type: "string" } },
      clearMedia: { type: "boolean" },
    },
    required: ["postId"],
  },
  requiresConfirmation: true,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    const ctx = extractClient(resolved.session);
    if (!ctx) return "Error: Vault client unavailable. Sign in with /auth login.";
    const { blxckbook, userId } = ctx;
    const postId = String(args.postId || "").trim();
    if (!postId) return "Error: postId is required.";
    const patch: Record<string, unknown> = {};
    if (args.body != null) patch.body = clipText(args.body, 8000) ?? "";
    if (args.caption != null) patch.caption = clipText(args.caption, 500) ?? null;
    if (args.altText != null) patch.alt_text = clipText(args.altText, 500) ?? null;
    if (args.visibility != null) {
      const visibility = parseVisibility(args.visibility, "");
      if (typeof visibility !== "string") return `Error: ${visibility.error}`;
      patch.visibility = visibility;
    }
    if (args.clearMedia === true) {
      patch.media_storage_path = null;
      patch.media_kind = null;
    } else if (args.mediaStoragePath != null) {
      const storagePath = ownedStoragePath(userId, args.mediaStoragePath);
      if (typeof storagePath !== "string") return `Error: ${storagePath.error}`;
      const mediaKind = String(args.mediaKind || "").trim();
      if (!MEDIA_KINDS.has(mediaKind)) return "Error: mediaKind is required when mediaStoragePath is set.";
      patch.media_storage_path = storagePath;
      patch.media_kind = mediaKind;
    }
    if (Array.isArray(args.taggedUserIds)) {
      patch.tagged_user_ids = args.taggedUserIds.map((id) => String(id).trim()).filter(Boolean).slice(0, 20);
    }
    if (Object.keys(patch).length === 0) return "Error: Provide at least one field to update.";
    const { data, error } = await blxckbook
      .from("profile_posts")
      .update(patch)
      .eq("id", postId)
      .eq("user_id", userId)
      .select(POST_SELECT)
      .maybeSingle();
    if (error) return `Error updating feed post: ${error.message}`;
    if (!data) return "Error: Post not found for this account.";
    return JSON.stringify({ ok: true, post: data });
  },
};

const ASSET_SELECT = "id, kind, title, caption, alt_text, storage_path, visibility, created_at";

export const manageVaultAssetCliTool: BlxckchatTool = {
  name: "manage_vault_asset",
  description:
    "Create, update, or delete a BLXCKBOOK vault asset owned by the signed-in user. Create accepts an existing vault-media storagePath or a mediaBase64 upload (max 4MB). Writes stay on the owner's row.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["create", "update", "delete"] },
      assetId: { type: "string" },
      kind: { type: "string", enum: ["photo", "video"] },
      title: { type: "string" },
      caption: { type: "string" },
      altText: { type: "string" },
      visibility: { type: "string", enum: ["public", "connections", "exclusive"] },
      storagePath: { type: "string" },
      filename: { type: "string" },
      contentType: {
        type: "string",
        description:
          "MIME type — photos: image/jpeg, image/png, image/webp, image/gif; videos: video/mp4, video/webm, video/quicktime. HTML/SVG and other active types are rejected.",
      },
      mediaBase64: { type: "string", description: "Raw or data-URL base64. Max 4MB decoded." },
    },
    required: ["action"],
  },
  requiresConfirmation: true,
  async execute(args: Record<string, unknown>): Promise<string> {
    const resolved = await resolveAuthenticatedAccountSession();
    if (!resolved.ok) return `Error: ${resolved.message}`;
    const ctx = extractClient(resolved.session);
    if (!ctx) return "Error: Vault client unavailable. Sign in with /auth login.";
    const { blxckbook, userId } = ctx;
    const action = String(args.action || "").trim();

    if (action === "delete") {
      const assetId = String(args.assetId || "").trim();
      if (!assetId) return "Error: assetId is required.";
      // Delete and capture storage_path atomically to avoid TOCTOU races.
      const { data: deleted, error } = await blxckbook
        .from("vault_assets")
        .delete()
        .eq("id", assetId)
        .eq("user_id", userId)
        .select("id, storage_path")
        .maybeSingle();
      if (error) return `Error deleting vault asset: ${error.message}`;
      if (!deleted) return "Error: Asset not found for this account.";
      const storagePath = String((deleted as { storage_path?: string }).storage_path || "");
      if (storagePath.startsWith(`${userId}/`)) {
        // Only remove storage object if no other vault_assets row still references it.
        const { data: refs } = await blxckbook
          .from("vault_assets")
          .select("id")
          .eq("user_id", userId)
          .eq("storage_path", storagePath)
          .limit(1);
        if (!refs || refs.length === 0) {
          await blxckbook.storage.from("vault-media").remove([storagePath]);
        }
      }
      return JSON.stringify({ ok: true, assetId, action });
    }

    if (action === "update") {
      const assetId = String(args.assetId || "").trim();
      if (!assetId) return "Error: assetId is required.";
      const patch: Record<string, unknown> = {};
      if (args.title != null) patch.title = clipText(args.title, 200) ?? "";
      if (args.caption != null) patch.caption = clipText(args.caption, 2000) ?? "";
      if (args.altText != null) patch.alt_text = clipText(args.altText, 500) ?? null;
      if (args.kind != null) {
        const kind = String(args.kind).trim();
        if (!MEDIA_KINDS.has(kind)) return "Error: kind must be photo or video.";
        patch.kind = kind;
      }
      if (args.visibility != null) {
        const visibility = parseVisibility(args.visibility, "");
        if (typeof visibility !== "string") return `Error: ${visibility.error}`;
        patch.visibility = visibility;
      }
      if (Object.keys(patch).length === 0) return "Error: Provide at least one field to update.";
      const { data, error } = await blxckbook
        .from("vault_assets")
        .update(patch)
        .eq("id", assetId)
        .eq("user_id", userId)
        .select(ASSET_SELECT)
        .maybeSingle();
      if (error) return `Error updating vault asset: ${error.message}`;
      if (!data) return "Error: Asset not found for this account.";
      return JSON.stringify({ ok: true, asset: data });
    }

    if (action === "create") {
      const kind = String(args.kind || "").trim();
      if (!MEDIA_KINDS.has(kind)) return "Error: kind must be photo or video.";
      const visibility = parseVisibility(args.visibility, "exclusive");
      if (typeof visibility !== "string") return `Error: ${visibility.error}`;
      let storagePath: string;
      if (args.mediaBase64) {
        const bytes = decodeMediaBase64(args.mediaBase64);
        if (!Buffer.isBuffer(bytes)) return `Error: ${bytes.error}`;
        const filename = safeVaultFilename(args.filename);
        if (typeof filename !== "string") return `Error: ${filename.error}`;
        const declaredMime = clipText(args.contentType, 80) || (kind === "video" ? "video/mp4" : "image/jpeg");
        const mime = validateVaultMedia(bytes, declaredMime, kind, filename);
        if (typeof mime !== "string") return `Error: ${mime.error}`;
        storagePath = `${userId}/${Date.now()}-${filename}`;
        const { error: upErr } = await blxckbook.storage.from("vault-media").upload(storagePath, bytes, {
          contentType: mime,
          upsert: false,
        });
        if (upErr) return `Error uploading vault media: ${upErr.message}`;
      } else {
        const owned = ownedStoragePath(userId, args.storagePath);
        if (typeof owned !== "string") return `Error: ${owned.error}`;
        storagePath = owned;
      }
      const { data, error } = await blxckbook
        .from("vault_assets")
        .insert({
          user_id: userId,
          kind,
          storage_path: storagePath,
          title: clipText(args.title, 200) ?? "",
          caption: clipText(args.caption, 2000) ?? "",
          alt_text: clipText(args.altText, 500) ?? null,
          visibility,
        })
        .select(ASSET_SELECT)
        .single();
      if (error) return `Error creating vault asset: ${error.message}`;
      return JSON.stringify({ ok: true, asset: data });
    }

    return "Error: action must be create, update, or delete.";
  },
};
