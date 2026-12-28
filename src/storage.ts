import type { GuildInteraction } from "./discord";

export interface Storage {
  DB: D1Database;
  REPLY_SECRET: string;
}

export interface ReplyContext {
  original: string;
  translation: string;
}

// The UUID in a button is useless in a different guild, channel or user account.
async function scopedId(secret: string, i: GuildInteraction, uuid: string) {
  if (!secret) throw new Error("Reply secret missing");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const scope = [uuid, i.guild_id, i.channel_id, i.member.user.id];
  const mac = await crypto.subtle.sign("HMAC", key, encoder.encode(JSON.stringify(scope)));
  return btoa(String.fromCharCode(...new Uint8Array(mac)));
}

export async function saveReply(env: Storage, i: GuildInteraction, value: ReplyContext) {
  const uuid = crypto.randomUUID();
  const id = await scopedId(env.REPLY_SECRET, i, uuid);
  const result = await env.DB.prepare(
    "INSERT INTO reply_context (id, original, translation, expires_at) VALUES (?, ?, ?, unixepoch() + 3600)",
  )
    .bind(id, value.original, value.translation)
    .run();
  if (!result.success) throw new Error("Reply not saved");
  return uuid;
}

export async function readReply(env: Storage, i: GuildInteraction, uuid: string) {
  const id = await scopedId(env.REPLY_SECRET, i, uuid);
  return env.DB.prepare(
    "SELECT original, translation FROM reply_context WHERE id = ? AND expires_at > unixepoch()",
  )
    .bind(id)
    .first<ReplyContext>();
}

export async function reserveTranslation(db: D1Database, guild: string, limit: number) {
  // Check and increment in the same statement so concurrent interactions cannot overrun the cap.
  const row = await db
    .prepare(
      `
    INSERT INTO guild_usage (guild, day, used) VALUES (?, unixepoch()/86400, 1)
    ON CONFLICT(guild) DO UPDATE SET
      day = excluded.day, used = CASE WHEN day = excluded.day THEN used + 1 ELSE 1 END
    WHERE day <> excluded.day OR used < ?
    RETURNING used
  `,
    )
    .bind(guild, limit)
    .first<{ used: number }>();
  return row !== null;
}

export async function readUserLang(db: D1Database, userId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT primary_lang FROM user_prefs WHERE user_id = ?")
    .bind(userId)
    .first<{ primary_lang: string }>();
  const lang = row?.primary_lang?.trim();
  return lang || null;
}

export async function saveUserLang(db: D1Database, userId: string, primaryLang: string) {
  const clean = primaryLang.trim().slice(0, 30);
  if (!clean) throw new Error("Invalid language");
  const result = await db
    .prepare(
      `
    INSERT INTO user_prefs (user_id, primary_lang, updated_at) VALUES (?, ?, unixepoch())
    ON CONFLICT(user_id) DO UPDATE SET
      primary_lang = excluded.primary_lang,
      updated_at = excluded.updated_at
  `,
    )
    .bind(userId, clean)
    .run();
  if (!result.success) throw new Error("Language preference not saved");
}

export interface StickyChannel {
  channel_id: string;
  guild_id: string;
  message_id: string | null;
  updated_at: number;
}

export async function readStickyChannel(
  db: D1Database,
  channelId: string,
): Promise<StickyChannel | null> {
  return db
    .prepare(
      "SELECT channel_id, guild_id, message_id, updated_at FROM sticky_channels WHERE channel_id = ?",
    )
    .bind(channelId)
    .first<StickyChannel>();
}

export async function listStickyChannels(db: D1Database, limit = 20): Promise<StickyChannel[]> {
  const { results } = await db
    .prepare(
      "SELECT channel_id, guild_id, message_id, updated_at FROM sticky_channels ORDER BY updated_at ASC LIMIT ?",
    )
    .bind(limit)
    .all<StickyChannel>();
  return results ?? [];
}

export async function countGuildStickyChannels(db: D1Database, guildId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM sticky_channels WHERE guild_id = ?")
    .bind(guildId)
    .first<{ cnt: number }>();
  return Number(row?.cnt ?? 0);
}

export async function saveStickyChannel(
  db: D1Database,
  guildId: string,
  channelId: string,
  messageId: string | null,
) {
  const result = await db
    .prepare(
      `
    INSERT INTO sticky_channels (channel_id, guild_id, message_id, updated_at)
    VALUES (?, ?, ?, unixepoch())
    ON CONFLICT(channel_id) DO UPDATE SET
      guild_id = excluded.guild_id,
      message_id = excluded.message_id,
      updated_at = excluded.updated_at
  `,
    )
    .bind(channelId, guildId, messageId)
    .run();
  if (!result.success) throw new Error("Sticky channel not saved");
}

export async function deleteStickyChannel(db: D1Database, channelId: string) {
  await db.prepare("DELETE FROM sticky_channels WHERE channel_id = ?").bind(channelId).run();
}

export async function cleanup(db: D1Database) {
  await db.batch([
    db.prepare("DELETE FROM reply_context WHERE expires_at <= unixepoch()"),
    db.prepare("DELETE FROM guild_usage WHERE day < unixepoch()/86400"),
  ]);
}
