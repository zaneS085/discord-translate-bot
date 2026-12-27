import { buildConversation, localReply, type Message } from "./context";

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

function canRead(bits?: string) {
  return !!bits && /^\d+$/.test(bits) && (BigInt(bits) & REQUIRED) === REQUIRED;
}

export async function collectHistory(
  i: GuildInteraction,
  env: HistoryConfig,
  target: Message,
  text: string,
  signal: AbortSignal,
) {
  const channel = i.channel;
  const enabled = env.CONTEXT_CHANNELS?.split(",").some(
    (pair) => pair.trim() === `${i.guild_id}:${i.channel_id}`,
  );
  if (
    !enabled ||
    !env.DISCORD_BOT_TOKEN ||
    !channel ||
    channel.id !== i.channel_id ||
    ![0, 5, 10, 11, 12].includes(channel.type) ||
    target.channel_id !== i.channel_id ||
    (target.guild_id && target.guild_id !== i.guild_id) ||
    !/^\d+$/.test(target.id) ||
    !canRead(i.member.permissions) ||
    !canRead(i.app_permissions)
  )
    return;

  async function get<T>(path: string): Promise<T | undefined> {
    const res = await fetch(`https://discord.com/api/v10/channels/${i.channel_id}/${path}`, {
      headers: { Authorization: `Bot ${env.DISCORD_BOT_TOKEN}` },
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

  if (channel.type === 12) {
    // Even a moderator who can see all private threads must be a member here.
    const members = await Promise.all(
      [i.member.user.id, env.DISCORD_APP_ID].map(async (id) => {
        const row = await get<{ id: string; user_id: string }>(`thread-members/${id}`);
        return row?.id === channel.id && row.user_id === id;
      }),
    );
    if (!members.every(Boolean)) return;
  }
  const history = await get<Message[]>(`messages?before=${target.id}&limit=8`);
  if (!Array.isArray(history)) return;
  const messages = history.slice(0, 8);
  const parentId = localReply(target, i.guild_id);
  if (parentId && !messages.some((m) => m.id === parentId)) {
    const parent = target.referenced_message ?? (await get<Message>(`messages/${parentId}`));
    if (parent?.id === parentId) messages.push(parent);
  }
  return buildConversation(i.guild_id, target, text, messages);
}
