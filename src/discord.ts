import {
  buildConversation,
  extractMessagePayload,
  isTranslatableText,
  localReply,
  MAX_IMAGE_BYTES,
  type ImageAttachment,
  type Message,
} from "./context";

export interface GuildInteraction {
  guild_id: string;
  channel_id: string;
  member: { user: { id: string }; permissions?: string };
  channel?: { id: string; type: number };
  app_permissions?: string;
  authorizing_integration_owners?: Record<string, string>;
  token: string;
}

export function isGuildInteraction(i: Partial<GuildInteraction>): i is GuildInteraction {
  return (
    !!i.guild_id &&
    /^\d+$/.test(i.guild_id) &&
    i.authorizing_integration_owners?.["0"] === i.guild_id &&
    /^\d+$/.test(i.channel_id ?? "") &&
    /^\d+$/.test(i.member?.user?.id ?? "") &&
    !!i.token
  );
}

export interface HistoryConfig {
  CONTEXT_CHANNELS?: string; // Exact guild:channel pairs, including each opted-in thread
  DISCORD_BOT_TOKEN?: string;
  DISCORD_APP_ID: string;
}

const REQUIRED = (1n << 10n) | (1n << 16n); // VIEW_CHANNEL and READ_MESSAGE_HISTORY
const VIEW_CHANNEL = 1n << 10n;
const SEND_MESSAGES = 1n << 11n;
const SEND_MESSAGES_IN_THREADS = 1n << 38n;
const MANAGE_PANEL_MASK = (1n << 3n) | (1n << 4n) | (1n << 5n) | (1n << 13n); // ADMIN | MANAGE_CHANNELS | MANAGE_GUILD | MANAGE_MESSAGES
const READABLE_CHANNELS = new Set([0, 5, 10, 11, 12]);
const THREAD_CHANNELS = new Set([10, 11, 12]);

function canRead(bits?: string) {
  return !!bits && /^\d+$/.test(bits) && (BigInt(bits) & REQUIRED) === REQUIRED;
}

/** Whether the caller is a configured bot maintainer or a server moderator/admin. */
export function canManagePanel(i: GuildInteraction, ownerIds?: string): boolean {
  if (ownerIds) {
    const allowed = ownerIds
      .split(/[\s,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (allowed.includes(i.member.user.id)) return true;
  }
  const bits = i.member.permissions;
  return !!bits && /^\d+$/.test(bits) && (BigInt(bits) & MANAGE_PANEL_MASK) !== 0n;
}

/** Whether the bot can send messages in this guild channel or thread. */
export function canSendMessages(i: GuildInteraction, env: HistoryConfig): boolean {
  const channel = i.channel;
  const bits = i.app_permissions;
  if (!env.DISCORD_BOT_TOKEN || !channel || channel.id !== i.channel_id) return false;
  if (!READABLE_CHANNELS.has(channel.type) || !bits || !/^\d+$/.test(bits)) return false;
  const needed =
    VIEW_CHANNEL | (THREAD_CHANNELS.has(channel.type) ? SEND_MESSAGES_IN_THREADS : SEND_MESSAGES);
  return (BigInt(bits) & needed) === needed;
}

/** Whether both the caller and the bot can read message history in this guild channel/thread. */
export function canReadHistory(i: GuildInteraction, env: HistoryConfig): boolean {
  const channel = i.channel;
  return Boolean(
    env.DISCORD_BOT_TOKEN &&
      channel &&
      channel.id === i.channel_id &&
      READABLE_CHANNELS.has(channel.type) &&
      canRead(i.member.permissions) &&
      canRead(i.app_permissions),
  );
}

async function discordGet<T>(
  channelId: string,
  path: string,
  token: string,
  signal: AbortSignal,
): Promise<T | undefined> {
  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/${path}`, {
    headers: { Authorization: `Bot ${token}` },
    redirect: "manual",
    signal,
  });
  if (res.status === 404) return;
  if (!res.ok) {
    console.warn({ stage: "history", status: res.status });
    throw new Error("Cannot access history");
  }
  return res.json<T>();
}

async function verifyPrivateThreadAccess(
  i: GuildInteraction,
  env: HistoryConfig,
  signal: AbortSignal,
): Promise<boolean> {
  if (i.channel?.type !== 12) return true;
  if (!env.DISCORD_BOT_TOKEN) return false;
  // Even a moderator who can see all private threads must be a member here.
  const members = await Promise.all(
    [i.member.user.id, env.DISCORD_APP_ID].map(async (id) => {
      const row = await discordGet<{ id: string; user_id: string }>(
        i.channel_id,
        `thread-members/${id}`,
        env.DISCORD_BOT_TOKEN!,
        signal,
      );
      return row?.id === i.channel_id && row.user_id === id;
    }),
  );
  return members.every(Boolean);
}

export async function collectHistory(
  i: GuildInteraction,
  env: HistoryConfig,
  target: Message,
  text: string,
  signal: AbortSignal,
) {
  const pairs = env.CONTEXT_CHANNELS?.split(",").map((p) => p.trim()) ?? [];
  const enabled = pairs.includes("*") || pairs.includes(`${i.guild_id}:${i.channel_id}`);
  if (
    !enabled ||
    !canReadHistory(i, env) ||
    target.channel_id !== i.channel_id ||
    (target.guild_id && target.guild_id !== i.guild_id) ||
    !/^\d+$/.test(target.id)
  )
    return;

  if (!(await verifyPrivateThreadAccess(i, env, signal))) return;
  const token = env.DISCORD_BOT_TOKEN!;
  const history = await discordGet<Message[]>(
    i.channel_id,
    `messages?before=${target.id}&limit=8`,
    token,
    signal,
  );
  if (!Array.isArray(history)) return;
  const messages = history.slice(0, 8);
  const parentId = localReply(target, i.guild_id);
  if (parentId && !messages.some((m) => m.id === parentId)) {
    const parent =
      target.referenced_message ??
      (await discordGet<Message>(i.channel_id, `messages/${parentId}`, token, signal));
    if (parent?.id === parentId) messages.push(parent);
  }
  return buildConversation(i.guild_id, target, text, messages);
}

export interface ChannelBatchMessage {
  id: string;
  msg: Message;
  text: string;
  replyToId?: string;
}

export interface FetchMessagesOptions {
  before?: string;
  after?: string;
  limit: number;
  selectedIds?: Set<string>;
}

/**
 * Fetch human-authored, translatable messages in chronological order for explicit
 * user-triggered batch tools (/recent, /pick, Next 5). Enforces caller + bot permissions
 * and private thread membership.
 */
export async function fetchBatchMessages(
  i: GuildInteraction,
  env: HistoryConfig,
  opts: FetchMessagesOptions,
  signal: AbortSignal,
): Promise<ChannelBatchMessage[] | null> {
  if (!canReadHistory(i, env)) return null;
  if (!(await verifyPrivateThreadAccess(i, env, signal))) return null;

  const params = new URLSearchParams();
  const fetchLimit = opts.selectedIds
    ? Math.min(50, Math.max(opts.limit, 35))
    : Math.min(50, Math.max(opts.limit * 2, 15));
  params.set("limit", String(fetchLimit));
  if (opts.before && /^\d+$/.test(opts.before)) params.set("before", opts.before);
  if (opts.after && /^\d+$/.test(opts.after)) params.set("after", opts.after);

  const raw = await discordGet<Message[]>(
    i.channel_id,
    `messages?${params.toString()}`,
    env.DISCORD_BOT_TOKEN!,
    signal,
  );
  if (!Array.isArray(raw)) return [];

  const valid: ChannelBatchMessage[] = [];
  const seen = new Set<string>();
  for (const msg of raw) {
    if (
      !msg ||
      msg.channel_id !== i.channel_id ||
      (msg.guild_id && msg.guild_id !== i.guild_id) ||
      ![0, 19].includes(msg.type) ||
      !msg.author?.id ||
      msg.author.bot ||
      msg.author.system ||
      msg.webhook_id ||
      !/^\d+$/.test(msg.id) ||
      seen.has(msg.id)
    )
      continue;
    if (opts.selectedIds && !opts.selectedIds.has(msg.id)) continue;
    const { text } = extractMessagePayload(msg, 600);
    if (!text || !isTranslatableText(text)) continue;
    seen.add(msg.id);
    valid.push({
      id: msg.id,
      msg,
      text,
      replyToId: localReply(msg, i.guild_id),
    });
  }

  valid.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  if (opts.selectedIds) return valid.slice(0, opts.limit);
  // For `after`, take the closest messages immediately following the anchor;
  // for `before` or latest, take the most recent `limit` messages.
  return opts.after ? valid.slice(0, opts.limit) : valid.slice(-opts.limit);
}

export interface InlineImageData {
  mimeType: string;
  data: string;
}

function arrayBufferToBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

/** Download validated Discord CDN image attachments into base64 inlineData payloads. */
export async function downloadImages(
  images: ImageAttachment[],
  signal: AbortSignal,
): Promise<InlineImageData[]> {
  const results: InlineImageData[] = [];
  for (const img of images) {
    try {
      const res = await fetch(img.url, { redirect: "manual", signal });
      if (!res.ok) continue;
      const lenHeader = Number(res.headers.get("Content-Length"));
      if (Number.isFinite(lenHeader) && lenHeader > MAX_IMAGE_BYTES) {
        await res.body?.cancel();
        continue;
      }
      const buf = await res.arrayBuffer();
      if (!buf.byteLength || buf.byteLength > MAX_IMAGE_BYTES) continue;
      results.push({ mimeType: img.mimeType, data: arrayBufferToBase64(buf) });
    } catch {
      console.warn({ stage: "image-fetch", fallback: "skip" });
    }
  }
  return results;
}

export interface LatestChannelMessage {
  status: number;
  message?: { id: string; authorId?: string; isSticky: boolean; isBotCard: boolean };
}

/** Fetch the single latest message in a channel for sticky-bar state checks. */
export async function fetchLatestChannelMessage(
  channelId: string,
  token: string,
  signal: AbortSignal,
): Promise<LatestChannelMessage> {
  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages?limit=1`, {
    headers: { Authorization: `Bot ${token}` },
    redirect: "manual",
    signal,
  });
  if (!res.ok) {
    await res.body?.cancel();
    return { status: res.status };
  }
  const rows = await res.json<
    {
      id?: string;
      author?: { id?: string };
      components?: { components?: { custom_id?: string }[] }[];
    }[]
  >();
  const top = Array.isArray(rows) ? rows[0] : undefined;
  if (!top?.id || !/^\d+$/.test(top.id)) return { status: 200 };
  const firstBtn = top.components?.[0]?.components?.[0]?.custom_id ?? "";
  return {
    status: 200,
    message: {
      id: top.id,
      authorId: top.author?.id,
      isSticky: firstBtn === "panel_recent:5",
      isBotCard: firstBtn.startsWith("panel_recent:"),
    },
  };
}

const SUPPRESS_NOTIFICATIONS = 1 << 12; // Discord silent message flag (4096)

/** Post a silent, non-mentioning bot message (e.g. quick panel or sticky bar) to a channel. */
export async function postChannelMessage(
  channelId: string,
  token: string,
  body: { content: string; components?: unknown[] },
  signal: AbortSignal,
): Promise<{ status: number; id?: string }> {
  const payload: Record<string, unknown> = {
    content: body.content,
    flags: SUPPRESS_NOTIFICATIONS,
    allowed_mentions: { parse: [] },
  };
  if (body.components) payload.components = body.components;
  const res = await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "manual",
    signal,
  });
  if (!res.ok) {
    await res.body?.cancel();
    return { status: res.status };
  }
  const data = await res.json<{ id?: string }>();
  return { status: res.status, id: data?.id && /^\d+$/.test(data.id) ? data.id : undefined };
}

/** Delete a previously posted bot message (404 means already deleted). */
export async function deleteChannelMessage(
  channelId: string,
  messageId: string,
  token: string,
  signal: AbortSignal,
): Promise<{ status: number }> {
  const res = await fetch(
    `https://discord.com/api/v10/channels/${channelId}/messages/${messageId}`,
    {
      method: "DELETE",
      headers: { Authorization: `Bot ${token}` },
      redirect: "manual",
      signal,
    },
  );
  await res.body?.cancel();
  return { status: res.status };
}
