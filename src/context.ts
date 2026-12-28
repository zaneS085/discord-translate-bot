export interface Attachment {
  id?: string;
  url?: string;
  proxy_url?: string;
  content_type?: string;
  size?: number;
  filename?: string;
}

export interface Embed {
  title?: string;
  description?: string;
}

export interface MessageSnapshot {
  message?: {
    content?: string;
    attachments?: Attachment[];
    embeds?: Embed[];
  };
}

export interface Message {
  id: string;
  channel_id: string;
  guild_id?: string;
  type: number;
  content?: string;
  timestamp: string;
  edited_timestamp?: string | null;
  author: {
    id: string;
    username?: string;
    global_name?: string | null;
    bot?: boolean;
    system?: boolean;
  };
  member?: { nick?: string | null };
  webhook_id?: string;
  attachments?: Attachment[];
  embeds?: Embed[];
  message_snapshots?: MessageSnapshot[];
  message_reference?: {
    message_id?: string;
    channel_id?: string;
    guild_id?: string;
    type?: number;
  };
  referenced_message?: Message | null;
}

export interface ImageAttachment {
  url: string;
  mimeType: string;
  size?: number;
}

export interface ExtractedPayload {
  text: string;
  images: ImageAttachment[];
}

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
]);
const DISCORD_CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
export const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = 2;

function normalizeImageMime(raw?: string, filename?: string): string | undefined {
  const base = raw?.split(";")[0].trim().toLowerCase();
  if (base === "image/jpg") return "image/jpeg";
  if (base && IMAGE_MIME_TYPES.has(base)) return base;
  const ext = filename?.split(".").pop()?.toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  return undefined;
}

export function isAllowedImageUrl(raw?: string): raw is string {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && DISCORD_CDN_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function collectImages(list?: Attachment[]): ImageAttachment[] {
  const out: ImageAttachment[] = [];
  for (const item of list ?? []) {
    if (out.length >= MAX_IMAGES_PER_MESSAGE) break;
    const url = isAllowedImageUrl(item.url)
      ? item.url
      : isAllowedImageUrl(item.proxy_url)
        ? item.proxy_url
        : undefined;
    const mimeType = normalizeImageMime(item.content_type, item.filename);
    if (!url || !mimeType) continue;
    if (typeof item.size === "number" && item.size > MAX_IMAGE_BYTES) continue;
    out.push({ url, mimeType, size: item.size });
  }
  return out;
}

function extractEmbedText(embeds?: Embed[]): string[] {
  const lines: string[] = [];
  for (const embed of embeds ?? []) {
    const parts = [embed.title?.trim(), embed.description?.trim()].filter(Boolean);
    if (parts.length) lines.push(parts.join("\n"));
  }
  return lines;
}

/**
 * Extract translatable text and valid Discord CDN images from a message,
 * including forwarded `message_snapshots` and text-only `embeds` fallback.
 */
export function extractMessagePayload(msg: Message, maxChars = 4000): ExtractedPayload {
  const textParts: string[] = [];
  if (msg.content?.trim()) textParts.push(msg.content.trim());
  const images = collectImages(msg.attachments);

  for (const snap of msg.message_snapshots ?? []) {
    const inner = snap.message;
    if (!inner) continue;
    if (inner.content?.trim()) textParts.push(inner.content.trim());
    if (images.length < MAX_IMAGES_PER_MESSAGE) {
      for (const img of collectImages(inner.attachments)) {
        if (images.length >= MAX_IMAGES_PER_MESSAGE) break;
        images.push(img);
      }
    }
  }

  if (!textParts.length && !images.length) {
    textParts.push(...extractEmbedText(msg.embeds));
    for (const snap of msg.message_snapshots ?? []) {
      textParts.push(...extractEmbedText(snap.message?.embeds));
    }
  }

  const text = textParts.join("\n\n").slice(0, maxChars);
  return { text, images };
}

/** Whether text contains meaningful letters/ideographs beyond pure links, mentions, emoji or digits. */
export function isTranslatableText(text: string): boolean {
  const stripped = text
    .replace(REFERENCES, "")
    .replace(/<a?:\w+:\d+>/g, "")
    .trim();
  return /\p{L}/u.test(stripped);
}

/** Display name for local Discord rendering only (never sent to LLM). */
export function displayAuthor(msg: Message): string {
  const raw = msg.member?.nick || msg.author.global_name || msg.author.username || "User";
  return raw.replace(/[*_`~|>\\]/g, "").trim().slice(0, 32) || "User";
}

export interface Line {
  text: string;
  speaker: string;
  reply_to?: string;
}
export interface Candidate extends Line {
  id: string;
}
export interface Conversation {
  current: Line;
  candidates: Candidate[];
}

export function localReply(msg: Message, guild: string): string | undefined {
  const ref = msg.message_reference;
  if (
    msg.type !== 19 ||
    !ref ||
    (ref.type ?? 0) !== 0 ||
    (ref.channel_id && ref.channel_id !== msg.channel_id) ||
    (ref.guild_id && ref.guild_id !== guild) ||
    msg.referenced_message === null
  )
    return;
  if (ref.message_id && /^\d+$/.test(ref.message_id) && BigInt(ref.message_id) < BigInt(msg.id)) {
    return ref.message_id;
  }
}

const REFERENCES = /<(?:@[!&]?|#)\d+>|https?:\/\/[^\s<>()，。！？、；：]+/gi;

export function redactReferences(text: string) {
  return text.replace(REFERENCES, (value) => (value.startsWith("<") ? "[mention]" : "[link]"));
}

// Keep complete sentences only. Never send long fragments of code or broken links.
function excerpt(text: string): string {
  if (Array.from(text).length > 240 && /https?:\/\//i.test(text)) return "";
  const clean = redactReferences(text.trim());
  const chars = Array.from(clean);
  if (chars.length <= 240) return clean;
  if (clean.includes("`")) return "";
  const prefix = chars.slice(0, 240).join("");
  return prefix.match(/^.*(?:[。！？]|\n|[.!?](?=\s))/s)?.[0].trim() ?? "";
}

export function buildConversation(
  guild: string,
  target: Message,
  text: string,
  messages: Message[],
): Conversation {
  const time = Date.parse(target.timestamp);
  const direct = localReply(target, guild);
  const valid = new Map<string, { msg: Message; text: string }>();
  for (const msg of messages) {
    if (
      !msg ||
      msg.channel_id !== target.channel_id ||
      (msg.guild_id && msg.guild_id !== guild) ||
      ![0, 19].includes(msg.type) ||
      !msg.author?.id ||
      msg.author.bot ||
      msg.author.system ||
      msg.webhook_id ||
      !/^\d+$/.test(msg.id) ||
      BigInt(msg.id) >= BigInt(target.id) ||
      valid.has(msg.id) ||
      !msg.content
    )
      continue;
    const age = time - Date.parse(msg.timestamp);
    if (!Number.isFinite(age) || age < 0 || (msg.id !== direct && age > 600_000)) continue;
    if (msg.edited_timestamp && !(Date.parse(msg.edited_timestamp) <= time)) continue;
    const clipped = excerpt(msg.content);
    if (clipped) valid.set(msg.id, { msg, text: clipped });
  }

  const sorted = [...valid.values()].sort((a, b) => (BigInt(a.msg.id) < BigInt(b.msg.id) ? -1 : 1));
  const rows = sorted.slice(-6);
  // An older direct parent takes one of the six slots.
  const parent = direct && valid.get(direct);
  if (parent && !rows.includes(parent)) rows.splice(0, 1, parent);
  const ids = new Map(rows.map(({ msg }, i) => [msg.id, `m${i + 1}`]));
  const speakers = new Map<string, string>();
  function line(msg: Message, text: string): Line {
    const author = msg.author.id;
    if (!speakers.has(author)) speakers.set(author, String.fromCharCode(65 + speakers.size));
    const reply = ids.get(localReply(msg, guild) ?? "");
    return { speaker: speakers.get(author)!, text, ...(reply && { reply_to: reply }) };
  }
  const candidates = rows.map(({ msg, text }) => ({ id: ids.get(msg.id)!, ...line(msg, text) }));
  return { candidates, current: line(target, text) };
}

// Rebuild the translator's input from our own text, including only surviving links.
export function selectedContext(current: Line, chosen: Candidate[]) {
  const ids = new Set(chosen.map((c) => c.id));
  function prune<T extends Line>({ reply_to, ...line }: T) {
    return reply_to && ids.has(reply_to) ? { ...line, reply_to } : line;
  }
  return { current: prune(current), context: chosen.map(prune) };
}

// Mask Discord IDs and link destinations before either model sees the message.
// Only restore tokens created for this input. Avoid collisions with literal text.
export function protectText(input: string) {
  const values = new Map<string, string>();
  let prefix = "ref";
  while (input.includes("[" + prefix)) prefix += "_";
  const text = input.replace(REFERENCES, (value) => {
    const key = `[${prefix}${values.size + 1}]`;
    values.set(key, value);
    return key;
  });
  return {
    text,
    restore: (out: string) => out.replace(/\[ref_*\d+\]/g, (key) => values.get(key) ?? key),
  };
}
