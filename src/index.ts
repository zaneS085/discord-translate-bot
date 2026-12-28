import {
  InteractionType,
  InteractionResponseType,
  InteractionResponseFlags,
  verifyKey,
} from "discord-interactions";
import {
  translateAuto,
  translateTo,
  translateReply,
  translateBatch,
  explainMessage,
  resolveLlmConfig,
  resolveLangConfig,
  resolveUserLangConfig,
  sanitizeLanguage,
  LANGUAGE_OPTIONS,
  type BatchEntry,
  type LangConfig,
  type LlmConfig,
  type RouteDecision,
} from "./translate";

import {
  canManagePanel,
  canReadHistory,
  canSendMessages,
  collectHistory,
  deleteChannelMessage,
  downloadImages,
  fetchBatchMessages,
  fetchLatestChannelMessage,
  isGuildInteraction,
  postChannelMessage,
  type ChannelBatchMessage,
  type GuildInteraction,
  type HistoryConfig,
} from "./discord";
import {
  displayAuthor,
  extractMessagePayload,
  selectedContext,
  protectText,
  redactReferences,
  type ImageAttachment,
  type Message,
} from "./context";
import {
  classifyDifficulty,
  decide,
  needsDifficultyRouting,
  type DifficultyInput,
} from "./decision";
import { bounded, remaining } from "./runtime";
import {
  cleanup,
  countGuildStickyChannels,
  deleteStickyChannel,
  listStickyChannels,
  readReply,
  readStickyChannel,
  saveReply,
  saveStickyChannel,
  readUserLang,
  saveUserLang,
  reserveTranslation,
  type Storage,
} from "./storage";
import { handleHavenRequest } from "./haven";

export interface Env extends Storage, HistoryConfig {
  DISCORD_PUBLIC_KEY: string;
  BOT_OWNER_IDS?: string;
  HAVEN_BRIDGE_SECRET?: string;
  GEMINI_DECISION_API_KEY?: string;
  GEMINI_API_KEY?: string;
  GEMINI_API_KEYS?: string;
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  LLM_HARD_MODEL?: string;
  DECISION_HARD_THRESHOLD?: string;
  PRIMARY_LANG?: string;
  SECONDARY_LANG?: string;
  USER_LIMIT: RateLimit;
  GUILD_DAILY_LIMIT: string;
}

const CMD_CHAT_INPUT = 1;
const CMD_MESSAGE = 3;
const C_ACTION_ROW = 1;
const C_BUTTON = 2;
const C_STRING_SELECT = 3;
const C_TEXT_INPUT = 4;
const C_TEXT_DISPLAY = 10;
const C_LABEL = 18;
const REPLY_BUTTON = "open_reply";
const REPLY_MODAL = "replymodal";
const EXPLAIN_BUTTON = "explain";
const NEXT_BUTTON = "next_msgs";
const RECENT_MORE_BUTTON = "recent_before";
const PICK_SELECT = "pick_msgs";
const LANG_BUTTON = "open_lang";
const LANG_SELECT = "pick_lang";
const LANG_MODAL = "langmodal";
const PANEL_RECENT_BUTTON = "panel_recent";
const PANEL_PICK_BUTTON = "panel_pick";
const PANEL_DRAFT_BUTTON = "panel_draft";
const DRAFT_MODAL = "draftmodal";
const CUSTOM_LANG = "__custom__";
const MAX_INPUT = 4000;
const DEFAULT_RECENT_COUNT = 10;
const DEFAULT_NEXT_COUNT = 5;
const MAX_BATCH_COUNT = 20;
const MAX_PICK_VALUES = 10;
const MAX_STICKY_PER_GUILD = 10;
const MAX_STICKY_SUBREQUESTS = 42;
const NO_TEXT = "⚠️ No text to translate.";
const NO_HISTORY_PERM =
  "⚠️ This bot needs View Channel and Read Message History permissions in this channel.";
const FAILED = "⚠️ Translation failed, try again.";
const ONBOARDING_PROMPT =
  "🌐 **首次使用请先选择你的偏好语言**\n" +
  "设置后，右键 **Translate**（支持图片与转发消息）会直接翻译成你的偏好语言；**`/recent`** 与 **`/pick`** 可一次批量/多选翻译多条短句；点击 **✍️ Translate a reply** 默认回复为原消息对应的语言；**`/translate`** 未指定目标语言时默认翻译为 **English**（英语用户默认翻为中文）。";

interface MessageBody {
  content: string;
  components?: unknown[];
}

type StickyAction = "on" | "off" | "status";

type Job =
  | { kind: "message"; text: string; images: ImageAttachment[]; message: Message }
  | { kind: "draft"; text: string; lang: string }
  | { kind: "reply"; text: string; context: string; lang: string }
  | { kind: "explain"; uuid: string }
  | { kind: "recent"; count: number; before?: string }
  | { kind: "next"; after: string; count: number }
  | { kind: "pick_menu" }
  | { kind: "pick_run"; ids: string[] }
  | { kind: "show_lang" }
  | { kind: "set_lang"; lang: string }
  | { kind: "panel_post" }
  | { kind: "sticky"; action: StickyAction };

export default {
  async scheduled(event: ScheduledController, env: Env) {
    const shouldCleanup =
      !event?.scheduledTime || Math.floor(event.scheduledTime / 60_000) % 15 === 0;
    if (shouldCleanup) {
      try {
        await cleanup(env.DB);
      } catch {
        console.warn({ stage: "cleanup", status: "failed" });
      }
    }
    try {
      await syncStickyChannels(env);
    } catch {
      console.warn({ stage: "sticky", status: "failed" });
    }
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (pathname.startsWith("/haven/")) {
      return handleHavenRequest(request, env);
    }
    if (request.method !== "POST") return new Response("discord-translate-bot");
    const started = Date.now();
    const signature = request.headers.get("X-Signature-Ed25519");
    const timestamp = request.headers.get("X-Signature-Timestamp");
    const body = await request.arrayBuffer();
    if (
      !signature ||
      !timestamp ||
      !/^\d+$/.test(timestamp) ||
      Math.abs(started / 1000 - Number(timestamp)) > 300 ||
      !(await verifyKey(body, signature, timestamp, env.DISCORD_PUBLIC_KEY).catch(() => false))
    ) {
      return new Response("invalid request signature", { status: 401 });
    }

    const interaction = JSON.parse(new TextDecoder().decode(body));
    if (interaction.type === InteractionType.PING) {
      return jsonResponse({ type: InteractionResponseType.PONG });
    }
    const { type, data } = interaction;
    if (
      type === InteractionType.APPLICATION_COMMAND &&
      data.name &&
      !(
        (data.type === CMD_MESSAGE && data.name === "Translate") ||
        (data.type === CMD_CHAT_INPUT &&
          ["translate", "language", "recent", "pick", "panel", "sticky"].includes(data.name))
      )
    ) {
      return notice("Unknown command.");
    }
    if (!isGuildInteraction(interaction)) return notice("Use this bot in an installed server.");
    const id: string = data?.custom_id ?? "";
    if (type === InteractionType.MESSAGE_COMPONENT && id.startsWith(REPLY_BUTTON + ":")) {
      // A modal must be the initial response, even if D1 is unavailable.
      try {
        const uuid = id.slice(REPLY_BUTTON.length + 1);
        const ms = remaining(started + 2400, 1000);
        const stored = await bounded(readReply(env, interaction, uuid), ms);
        if (stored) return jsonResponse(buildReplyModal(stored.original, stored.translation));
      } catch {
        console.warn("Reply context unavailable");
      }
      return jsonResponse(buildReplyModal("", ""));
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id.startsWith(EXPLAIN_BUTTON + ":")) {
      const uuid = id.slice(EXPLAIN_BUTTON.length + 1);
      if (!uuid) return notice("⚠️ Context expired.");
      ctx.waitUntil(deliver(env, interaction, { kind: "explain", uuid }, started + 25_000));
      return deferredEphemeral();
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id.startsWith(NEXT_BUTTON + ":")) {
      const after = id.slice(NEXT_BUTTON.length + 1);
      if (!/^\d+$/.test(after)) return notice("⚠️ Invalid message reference.");
      ctx.waitUntil(
        deliver(
          env,
          interaction,
          { kind: "next", after, count: DEFAULT_NEXT_COUNT },
          started + 25_000,
        ),
      );
      return deferredEphemeral();
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id.startsWith(RECENT_MORE_BUTTON + ":")) {
      const [, before = "", rawCount = ""] = id.split(":");
      if (!/^\d+$/.test(before)) return notice("⚠️ Invalid message reference.");
      const count = clampBatchCount(Number(rawCount) || DEFAULT_RECENT_COUNT);
      ctx.waitUntil(
        deliver(env, interaction, { kind: "recent", count, before }, started + 25_000),
      );
      return deferredEphemeral();
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id === PICK_SELECT) {
      const rawValues: unknown[] = Array.isArray(data?.values) ? data.values : [];
      const ids = [...new Set(rawValues.filter((v): v is string => typeof v === "string" && /^\d+$/.test(v)))]
        .sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1))
        .slice(0, MAX_PICK_VALUES);
      if (!ids.length) return notice("⚠️ Please select at least one message.");
      ctx.waitUntil(deliver(env, interaction, { kind: "pick_run", ids }, started + 25_000));
      return deferredUpdate();
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id === LANG_BUTTON) {
      ctx.waitUntil(deliver(env, interaction, { kind: "show_lang" }, started + 25_000));
      return deferredEphemeral();
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id.startsWith(PANEL_RECENT_BUTTON + ":")) {
      const count = clampBatchCount(
        Number(id.slice(PANEL_RECENT_BUTTON.length + 1)) || DEFAULT_NEXT_COUNT,
      );
      ctx.waitUntil(deliver(env, interaction, { kind: "recent", count }, started + 25_000));
      return deferredEphemeral();
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id === PANEL_PICK_BUTTON) {
      ctx.waitUntil(deliver(env, interaction, { kind: "pick_menu" }, started + 25_000));
      return deferredEphemeral();
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id === PANEL_DRAFT_BUTTON) {
      return jsonResponse(buildDraftModal());
    }
    if (type === InteractionType.MESSAGE_COMPONENT && id === LANG_SELECT) {
      const selected: string = data?.values?.[0] ?? "";
      if (selected === CUSTOM_LANG) return jsonResponse(buildLangModal());
      if (!LANGUAGE_OPTIONS.some((o) => o.value === selected)) {
        return notice("⚠️ Please select a valid language.");
      }
      ctx.waitUntil(
        deliver(env, interaction, { kind: "set_lang", lang: selected }, started + 25_000),
      );
      return deferredUpdate();
    }

    let job: Job;
    if (type === InteractionType.APPLICATION_COMMAND && data.type === CMD_MESSAGE) {
      const msg: Message | undefined = data.resolved?.messages?.[data.target_id];
      if (
        !msg ||
        msg.id !== data.target_id ||
        msg.channel_id !== interaction.channel_id ||
        (msg.guild_id && msg.guild_id !== interaction.guild_id)
      )
        return notice(NO_TEXT);
      const { text, images } = extractMessagePayload(msg, MAX_INPUT);
      job = { kind: "message", text, images, message: msg };
    } else if (
      type === InteractionType.APPLICATION_COMMAND &&
      data.type === CMD_CHAT_INPUT &&
      data.name === "language"
    ) {
      const options: { name: string; value: string }[] = data.options ?? [];
      const lang = (options.find((o) => o.name === "lang")?.value ?? "").trim();
      job = lang ? { kind: "set_lang", lang } : { kind: "show_lang" };
    } else if (
      type === InteractionType.APPLICATION_COMMAND &&
      data.type === CMD_CHAT_INPUT &&
      data.name === "recent"
    ) {
      const options: { name: string; value: number }[] = data.options ?? [];
      const rawCount = Number(options.find((o) => o.name === "count")?.value);
      job = {
        kind: "recent",
        count: Number.isFinite(rawCount) ? clampBatchCount(rawCount) : DEFAULT_RECENT_COUNT,
      };
    } else if (
      type === InteractionType.APPLICATION_COMMAND &&
      data.type === CMD_CHAT_INPUT &&
      data.name === "pick"
    ) {
      job = { kind: "pick_menu" };
    } else if (
      type === InteractionType.APPLICATION_COMMAND &&
      data.type === CMD_CHAT_INPUT &&
      data.name === "panel"
    ) {
      if (!canManagePanel(interaction, env.BOT_OWNER_IDS)) {
        return notice("⚠️ 只有服务器管理员或 Bot 维护者可以发送快捷翻译面板。");
      }
      if (!canSendMessages(interaction, env)) {
        return jsonResponse({
          type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            ...panelMessageBody(),
            flags: 1 << 12, // SUPPRESS_NOTIFICATIONS (silent message)
            allowed_mentions: { parse: [] },
          },
        });
      }
      job = { kind: "panel_post" };
    } else if (
      type === InteractionType.APPLICATION_COMMAND &&
      data.type === CMD_CHAT_INPUT &&
      data.name === "sticky"
    ) {
      if (!canManagePanel(interaction, env.BOT_OWNER_IDS)) {
        return notice("⚠️ 只有服务器管理员或 Bot 维护者可以开关底部快捷翻译条。");
      }
      const options: { name: string; value: string }[] = data.options ?? [];
      const raw = (options.find((o) => o.name === "action")?.value ?? "status").toLowerCase();
      const action: StickyAction = raw === "on" || raw === "off" ? raw : "status";
      job = { kind: "sticky", action };
    } else if (type === InteractionType.APPLICATION_COMMAND && data.type === CMD_CHAT_INPUT) {
      const options: { name: string; value: string }[] = data.options ?? [];
      const opt = (key: string) => options.find((o) => o.name === key)?.value ?? "";
      job = {
        kind: "draft",
        text: opt("text").slice(0, MAX_INPUT),
        lang: opt("target").trim().slice(0, 30),
      };
    } else if (type === InteractionType.MODAL_SUBMIT && id === REPLY_MODAL) {
      const v = extractModalValues(data.components);
      job = {
        kind: "reply",
        text: (v.reply ?? "").slice(0, MAX_INPUT),
        context: (v.ctx ?? "").slice(0, MAX_INPUT),
        lang: (v.lang ?? "").trim().slice(0, 30),
      };
    } else if (type === InteractionType.MODAL_SUBMIT && id === DRAFT_MODAL) {
      const v = extractModalValues(data.components);
      job = {
        kind: "draft",
        text: (v.text ?? "").slice(0, MAX_INPUT),
        lang: (v.lang ?? "").trim().slice(0, 30),
      };
    } else if (type === InteractionType.MODAL_SUBMIT && id === LANG_MODAL) {
      const v = extractModalValues(data.components);
      const clean = sanitizeLanguage(v.lang ?? "");
      if (!clean) {
        return notice("⚠️ 请输入有效的语言名称（仅限字母/文字、空格和括号，最多 30 字）。");
      }
      job = { kind: "set_lang", lang: clean };
    } else {
      return notice("Unknown command.");
    }

    ctx.waitUntil(deliver(env, interaction, job, started + 25_000));
    return deferredEphemeral();
  },
};

async function deliver(env: Env, i: GuildInteraction, job: Job, end: number) {
  const started = Date.now();
  let body: MessageBody;
  try {
    body = await produce(env, i, job, end);
  } catch {
    console.error("Translation unavailable");
    body = { content: FAILED };
  }
  try {
    await editOriginalResponse(
      env.DISCORD_APP_ID,
      i.token,
      body,
      AbortSignal.timeout(remaining(end, 4000)),
    );
  } catch {
    console.error("Discord response failed");
  }
  console.log({ stage: "delivery", kind: job.kind, ms: Date.now() - started });
}

async function produce(env: Env, i: GuildInteraction, job: Job, end: number): Promise<MessageBody> {
  if (job.kind === "panel_post") {
    const posted = await postChannelMessage(
      i.channel_id,
      env.DISCORD_BOT_TOKEN!,
      panelMessageBody(),
      AbortSignal.timeout(remaining(end - 2000, 4000)),
    );
    if (!posted.id) {
      return {
        content: `⚠️ 无法在本频道发送快捷翻译面板（HTTP ${posted.status}），请检查 Bot 的发送消息权限。`,
      };
    }
    return {
      content: "✅ 已在本频道发送快捷翻译面板！建议右键该消息并**置顶**，方便新成员随时点击。",
    };
  }
  if (job.kind === "sticky") {
    return handleStickyCommand(env, i, job.action, end);
  }
  if (job.kind === "show_lang") {
    let current: string | null = null;
    try {
      current = await bounded(readUserLang(env.DB, i.member.user.id), 1000);
    } catch {
      console.warn("User language preference unavailable");
    }
    const content = current
      ? `🌐 当前偏好语言：**${languageLabel(current)}**\n请在下方选择新的偏好语言：`
      : ONBOARDING_PROMPT;
    return { content, components: [languageSelectRow(current ?? undefined)] };
  }
  if (job.kind === "set_lang") {
    const clean = sanitizeLanguage(job.lang);
    if (!clean) {
      return {
        content: "⚠️ 请输入有效的语言名称（如 Chinese、English、Japanese，最多 30 字）。",
        components: [],
      };
    }
    try {
      await bounded(saveUserLang(env.DB, i.member.user.id, clean), 1500);
    } catch {
      console.warn("Could not save user language preference");
      return { content: "⚠️ 保存偏好语言失败，请稍后重试。" };
    }
    const langs = resolveUserLangConfig(clean, env);
    return {
      content:
        `✅ 已设置偏好语言：**${languageLabel(clean)}**\n` +
        `• 右键 **Translate**：直接翻译为 **${langs.primary}**（支持文字、图片/梗图与转发消息）\n` +
        `• **\`/recent\`** / **\`/pick\`**：一键或勾选多条短句一起翻译为 **${langs.primary}**\n` +
        `• **✍️ Translate a reply**：默认翻译为原消息对应的语言\n` +
        `• **\`/translate\`**：未指定目标语言时默认翻译为 **${langs.secondary}**\n\n` +
        `现在可以重新发起翻译；随时可点击译文下方的 **🌐 Language** 按钮或使用 **\`/language\`** 修改。`,
      components: [],
    };
  }

  if (job.kind === "message" && !job.text.trim() && !job.images.length) {
    return { content: NO_TEXT };
  }
  if ((job.kind === "draft" || job.kind === "reply") && !job.text.trim()) {
    return { content: NO_TEXT };
  }
  if (job.kind === "reply" && !job.context.trim() && !job.lang) {
    return { content: "Please enter a target language or provide the original message." };
  }

  try {
    const { success } = await bounded(env.USER_LIMIT.limit({ key: i.member.user.id }), 500);
    if (!success) return { content: "Please wait a few seconds before translating again." };
  } catch {
    console.warn("Quota check unavailable");
    return { content: "Unable to check translation limits. Please try again later." };
  }

  let langs: LangConfig = resolveLangConfig(env);
  if (job.kind !== "reply") {
    try {
      const userPrimary = await bounded(readUserLang(env.DB, i.member.user.id), 1000);
      if (!userPrimary) {
        return { content: ONBOARDING_PROMPT, components: [languageSelectRow()] };
      }
      langs = resolveUserLangConfig(userPrimary, env);
    } catch {
      console.warn("User language preference unavailable");
    }
  }

  if (job.kind === "pick_menu") {
    const messages = await fetchBatchMessages(
      i,
      env,
      { limit: MAX_BATCH_COUNT },
      AbortSignal.timeout(remaining(end - 2000, 3000)),
    );
    if (messages === null) return { content: NO_HISTORY_PERM };
    if (!messages.length) return { content: "⚠️ No recent translatable messages found." };
    const maxValues = Math.min(MAX_PICK_VALUES, messages.length);
    return {
      content: `☑️ **选择要一起翻译的消息（可多选 1～${maxValues} 条，译为 ${langs.primary}）**`,
      components: [pickMessagesRow(messages, maxValues)],
    };
  }

  if (job.kind === "explain") {
    let stored: { original: string; translation: string } | null = null;
    try {
      stored = await bounded(readReply(env, i, job.uuid), 1000);
    } catch {
      console.warn("Explain context unavailable");
    }
    if (!stored) {
      return { content: "⚠️ Context expired (older than 1 hour). Please re-translate the message." };
    }
    const quota = await checkGuildQuota(env, i.guild_id);
    if (quota) return quota;
    const cfg = { ...resolveLlmConfig(env), deadline: end - 4000 };
    const { text: safeOrig, restore: restoreOrig } = protectText(stored.original);
    const explanation = await explainMessage(
      safeOrig,
      redactReferences(stored.translation),
      langs.primary,
      cfg,
    );
    return { content: `💡 ${restoreOrig(explanation)}` };
  }

  if (job.kind === "recent" || job.kind === "next" || job.kind === "pick_run") {
    if (!canReadHistory(i, env)) return { content: NO_HISTORY_PERM };
    const quota = await checkGuildQuota(env, i.guild_id);
    if (quota) return quota;
    const cfg = { ...resolveLlmConfig(env), deadline: end - 4000 };
    const fetchOpts =
      job.kind === "recent"
        ? { before: job.before, limit: job.count }
        : job.kind === "next"
          ? { after: job.after, limit: job.count }
          : {
              before: String(BigInt(job.ids[job.ids.length - 1]) + 1n),
              limit: job.ids.length,
              selectedIds: new Set(job.ids),
            };
    const messages = await fetchBatchMessages(
      i,
      env,
      fetchOpts,
      AbortSignal.timeout(remaining(cfg.deadline, 3000)),
    );
    if (messages === null) return { content: NO_HISTORY_PERM };
    if (!messages.length) {
      const empty =
        job.kind === "next"
          ? "⚠️ No newer translatable messages after that message."
          : job.kind === "pick_run"
            ? "⚠️ Selected messages are no longer available."
            : job.before
              ? "⚠️ No earlier translatable messages found."
              : "⚠️ No recent translatable messages found.";
      return { content: empty, ...(job.kind === "pick_run" && { components: [] }) };
    }
    const content = await runBatchTranslation(messages, langs.primary, cfg);
    const originalBatch = messages
      .map((m) => `${displayAuthor(m.msg)}: ${m.text}`)
      .join("\n")
      .slice(0, MAX_INPUT);
    let uuid: string | undefined;
    try {
      const ms = remaining(end - 3000, 1000);
      uuid = await bounded(
        saveReply(env, i, { original: originalBatch, translation: content }),
        ms,
      );
    } catch {
      console.warn("Could not save batch reply/explain context");
    }
    const footer =
      job.kind === "recent"
        ? recentFooterRow(messages[0].id, job.count, uuid)
        : job.kind === "next"
          ? nextFooterRow(messages[messages.length - 1].id, job.count, uuid)
          : batchFooterRow(uuid);
    return { content, components: [footer] };
  }

  const quota = await checkGuildQuota(env, i.guild_id);
  if (quota) return quota;

  const cfg = { ...resolveLlmConfig(env), deadline: end - 4000 };
  if (job.kind === "draft") {
    const { text, restore } = protectText(job.text);
    const target = job.lang || langs.secondary;
    const route = await routeDifficulty(
      { text, direction: `Translate current.text into ${target}.` },
      cfg,
    );
    return { content: restore(await translateTo(text, target, cfg, route)) };
  }
  if (job.kind === "reply") {
    const { text, restore } = protectText(job.text);
    const safeContext = redactReferences(job.context);
    const route = await routeDifficulty(
      {
        text,
        context: safeContext,
        direction: job.lang
          ? `Translate the user's reply current.text into ${job.lang}.`
          : "Translate the user's reply current.text into the same language as context.",
      },
      cfg,
    );
    return {
      content: restore(await translateReply(text, safeContext, job.lang, cfg, route)),
    };
  }

  const loadedImages = job.images.length
    ? await downloadImages(job.images, AbortSignal.timeout(remaining(cfg.deadline, 4500)))
    : [];
  if (!job.text.trim() && !loadedImages.length) {
    return { content: "⚠️ Could not load image attachment (unsupported format or > 4 MB)." };
  }

  const { text, restore } = protectText(job.text);
  let context: ReturnType<typeof selectedContext> | undefined;
  let route: RouteDecision = { hard: false };
  if (text.trim()) {
    let decisionAttempted = false;
    let stage = "history";
    try {
      const conversation = await collectHistory(
        i,
        env,
        job.message,
        text,
        AbortSignal.timeout(1500),
      );
      if (conversation?.candidates.length) {
        stage = "decision";
        decisionAttempted = true;
        const outcome = await decide(conversation, langs, cfg, AbortSignal.timeout(1500));
        route = { hard: outcome.hard, hardScore: outcome.hardScore };
        context = selectedContext(conversation.current, outcome.evidence);
        console.log({
          stage,
          candidates: conversation.candidates.length,
          kept: outcome.evidence.length,
          candidateChars: conversation.candidates.reduce((n, c) => n + Array.from(c.text).length, 0),
          keptChars: outcome.evidence.reduce((n, c) => n + Array.from(c.text).length, 0),
          ...(needsDifficultyRouting(cfg) && {
            tier: route.hard ? "hard" : "standard",
            ...(route.hardScore !== undefined && { hardScore: route.hardScore }),
          }),
        });
      }
    } catch {
      console.warn({ stage, fallback: "text-only" });
    }
    if (!decisionAttempted) {
      route = await routeDifficulty(
        {
          text,
          direction: `Translate current.text into ${langs.primary}.`,
        },
        cfg,
      );
    }
  }
  const content = restore(await translateAuto(text, langs, cfg, context, route, loadedImages));
  try {
    const ms = remaining(end - 3000, 1000);
    const uuid = await bounded(
      saveReply(env, i, { original: job.text || "[Image]", translation: content }),
      ms,
    );
    const nextId =
      canReadHistory(i, env) && /^\d+$/.test(job.message.id) ? job.message.id : undefined;
    return { content, components: [replyButtonRow(uuid, nextId)] };
  } catch {
    console.warn("Could not save reply context");
    return { content };
  }
}

async function checkGuildQuota(env: Env, guildId: string): Promise<MessageBody | undefined> {
  try {
    const limit = Number(env.GUILD_DAILY_LIMIT);
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid limit");
    if (limit && !(await bounded(reserveTranslation(env.DB, guildId, limit), 1000))) {
      return { content: "This server has reached its daily translation limit." };
    }
  } catch {
    console.warn("Quota check unavailable");
    return { content: "Unable to check translation limits. Please try again later." };
  }
}

function clampBatchCount(n: number): number {
  return Math.max(2, Math.min(MAX_BATCH_COUNT, Math.floor(n)));
}

function clipText(text: string, maxUnits: number): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  if (oneLine.length <= maxUnits) return oneLine;
  let out = "";
  for (const ch of oneLine) {
    if (out.length + ch.length >= maxUnits) return out + "…";
    out += ch;
  }
  return out;
}

async function runBatchTranslation(
  messages: ChannelBatchMessage[],
  targetLang: string,
  cfg: LlmConfig,
): Promise<string> {
  const speakers = new Map<string, string>();
  const idToNum = new Map(messages.map((m, idx) => [m.id, String(idx + 1)]));
  const idToAuthor = new Map(messages.map((m) => [m.id, displayAuthor(m.msg)]));
  const restorers = new Map<string, (s: string) => string>();
  const entries: BatchEntry[] = messages.map((m, idx) => {
    const num = String(idx + 1);
    const authorId = m.msg.author.id;
    if (!speakers.has(authorId)) {
      speakers.set(authorId, String.fromCharCode(65 + (speakers.size % 26)));
    }
    const { text, restore } = protectText(m.text);
    restorers.set(num, restore);
    const replyNum = m.replyToId ? idToNum.get(m.replyToId) : undefined;
    return {
      id: num,
      speaker: speakers.get(authorId)!,
      text,
      ...(replyNum && { reply_to: replyNum }),
    };
  });

  const translated = await translateBatch(entries, targetLang, cfg);
  if (!translated) throw new Error("Batch translation malformed");

  const lines: string[] = [];
  for (let idx = 0; idx < messages.length; idx++) {
    const m = messages[idx];
    const num = String(idx + 1);
    const restore = restorers.get(num)!;
    const body = restore(translated.get(num) ?? m.text);
    const author = displayAuthor(m.msg);
    const replyAuthor = m.replyToId ? idToAuthor.get(m.replyToId) : undefined;
    const prefix = replyAuthor ? `**${author}** *(↩ ${replyAuthor})*` : `**${author}**`;
    lines.push(body.includes("\n") ? `${prefix}:\n${body}` : `${prefix}: ${body}`);
  }
  return lines.join("\n");
}

async function routeDifficulty(item: DifficultyInput, cfg: LlmConfig): Promise<RouteDecision> {
  if (!needsDifficultyRouting(cfg)) return { hard: false };
  try {
    const ms = remaining(cfg.deadline ?? Date.now() + 1500, 1500);
    const result = await classifyDifficulty(item, cfg, AbortSignal.timeout(ms));
    console.log({
      stage: "decision",
      mode: "difficulty-only",
      tier: result.hard ? "hard" : "standard",
      ...(result.hardScore !== undefined && { hardScore: result.hardScore }),
    });
    return result;
  } catch {
    console.warn({ stage: "decision", fallback: "standard-tier" });
    return { hard: false };
  }
}

function notice(content: string): Response {
  return jsonResponse({
    type: InteractionResponseType.CHANNEL_MESSAGE_WITH_SOURCE,
    data: { flags: InteractionResponseFlags.EPHEMERAL, content, allowed_mentions: { parse: [] } },
  });
}

function replyButtonRow(key: string, nextMessageId?: string) {
  const components: Record<string, unknown>[] = [
    {
      type: C_BUTTON,
      style: 2,
      label: "✍️ Translate a reply",
      custom_id: `${REPLY_BUTTON}:${key}`,
    },
    {
      type: C_BUTTON,
      style: 2,
      label: "💡 Explain",
      custom_id: `${EXPLAIN_BUTTON}:${key}`,
    },
  ];
  if (nextMessageId) {
    components.push({
      type: C_BUTTON,
      style: 2,
      label: `⬇️ Next ${DEFAULT_NEXT_COUNT}`,
      custom_id: `${NEXT_BUTTON}:${nextMessageId}`,
    });
  }
  components.push({
    type: C_BUTTON,
    style: 2,
    label: "🌐 Language",
    custom_id: LANG_BUTTON,
  });
  return { type: C_ACTION_ROW, components };
}

function batchActionButtons(uuid?: string) {
  if (!uuid) return [];
  return [
    {
      type: C_BUTTON,
      style: 2,
      label: "💡 Explain",
      custom_id: `${EXPLAIN_BUTTON}:${uuid}`,
    },
    {
      type: C_BUTTON,
      style: 2,
      label: "✍️ Reply",
      custom_id: `${REPLY_BUTTON}:${uuid}`,
    },
  ];
}

function recentFooterRow(oldestId: string, count: number, uuid?: string) {
  return {
    type: C_ACTION_ROW,
    components: [
      {
        type: C_BUTTON,
        style: 2,
        label: `⬆️ Earlier ${count}`,
        custom_id: `${RECENT_MORE_BUTTON}:${oldestId}:${count}`,
      },
      ...batchActionButtons(uuid),
      {
        type: C_BUTTON,
        style: 2,
        label: "🌐 Language",
        custom_id: LANG_BUTTON,
      },
    ],
  };
}

function nextFooterRow(newestId: string, count: number, uuid?: string) {
  return {
    type: C_ACTION_ROW,
    components: [
      {
        type: C_BUTTON,
        style: 2,
        label: `⬇️ Next ${count}`,
        custom_id: `${NEXT_BUTTON}:${newestId}`,
      },
      ...batchActionButtons(uuid),
      {
        type: C_BUTTON,
        style: 2,
        label: "🌐 Language",
        custom_id: LANG_BUTTON,
      },
    ],
  };
}

function batchFooterRow(uuid?: string) {
  return {
    type: C_ACTION_ROW,
    components: [
      ...batchActionButtons(uuid),
      {
        type: C_BUTTON,
        style: 2,
        label: "🌐 Language",
        custom_id: LANG_BUTTON,
      },
    ],
  };
}

function pickMessagesRow(messages: ChannelBatchMessage[], maxValues: number) {
  const options = messages.map((m, idx) => {
    const author = displayAuthor(m.msg);
    const label = clipText(`${idx + 1}. ${author}: ${m.text}`, 95);
    const desc = m.replyToId ? `↩️ Reply · ${clipText(m.text, 80)}` : clipText(m.text, 95);
    return {
      label,
      value: m.id,
      ...(desc !== label && { description: desc }),
    };
  });
  return {
    type: C_ACTION_ROW,
    components: [
      {
        type: C_STRING_SELECT,
        custom_id: PICK_SELECT,
        placeholder: `勾选 1～${maxValues} 条消息一起翻译 / Select messages`,
        min_values: 1,
        max_values: maxValues,
        options,
      },
    ],
  };
}

function languageLabel(value: string): string {
  return LANGUAGE_OPTIONS.find((o) => o.value.toLowerCase() === value.toLowerCase())?.label ?? value;
}

function languageSelectRow(current?: string) {
  const options = [
    ...LANGUAGE_OPTIONS.map((o) => ({
      label: o.label,
      value: o.value,
      ...(current && o.value.toLowerCase() === current.toLowerCase() && { default: true }),
    })),
    {
      label: "其他语言 / Other language...",
      value: CUSTOM_LANG,
      description: "输入自定义语言名称 / Type any language name",
    },
  ];
  return {
    type: C_ACTION_ROW,
    components: [
      {
        type: C_STRING_SELECT,
        custom_id: LANG_SELECT,
        placeholder: "选择你的偏好语言 / Select your preferred language",
        options,
      },
    ],
  };
}

function buildLangModal() {
  return {
    type: InteractionResponseType.MODAL,
    data: {
      custom_id: LANG_MODAL,
      title: "Preferred language",
      components: [
        {
          type: C_LABEL,
          label: "Preferred language",
          description: "Incoming messages will translate into this language",
          component: {
            type: C_TEXT_INPUT,
            custom_id: "lang",
            style: 1,
            required: true,
            max_length: 30,
            placeholder: "e.g. Chinese, English, Japanese, Cantonese",
          },
        },
      ],
    },
  };
}

function buildDraftModal() {
  return {
    type: InteractionResponseType.MODAL,
    data: {
      custom_id: DRAFT_MODAL,
      title: "Translate your message",
      components: [
        {
          type: C_LABEL,
          label: "要翻译的内容 / Text to translate",
          component: {
            type: C_TEXT_INPUT,
            custom_id: "text",
            style: 2,
            required: true,
            max_length: 2000,
            placeholder: "输入你想说的话，Bot 会帮你翻译好",
          },
        },
        {
          type: C_LABEL,
          label: "目标语言 / Target language",
          description: "留空默认英语（英语用户默认中文）/ Blank = default",
          component: {
            type: C_TEXT_INPUT,
            custom_id: "lang",
            style: 1,
            required: false,
            max_length: 30,
            placeholder: "e.g. English, Chinese, Japanese",
          },
        },
      ],
    },
  };
}

function quickActionRow(recentCount: number, compact: boolean) {
  return {
    type: C_ACTION_ROW,
    components: [
      {
        type: C_BUTTON,
        style: 1,
        label: compact
          ? `🌐 最近 ${recentCount} 条 / Recent ${recentCount}`
          : `🌐 翻译最近 ${recentCount} 条 / Recent ${recentCount}`,
        custom_id: `${PANEL_RECENT_BUTTON}:${recentCount}`,
      },
      {
        type: C_BUTTON,
        style: 2,
        label: compact ? "☑️ 自选 / Pick" : "☑️ 自选消息 / Pick",
        custom_id: PANEL_PICK_BUTTON,
      },
      {
        type: C_BUTTON,
        style: 2,
        label: compact ? "✍️ 草稿 / Draft" : "✍️ 翻译我要发的话 / Draft",
        custom_id: PANEL_DRAFT_BUTTON,
      },
      {
        type: C_BUTTON,
        style: 2,
        label: compact ? "⚙️ 语言 / Lang" : "⚙️ 语言 / Language",
        custom_id: LANG_BUTTON,
      },
    ],
  };
}

function panelMessageBody(): MessageBody {
  return {
    content:
      "🌐 **翻译 / Translate**\n" +
      `• **翻译最近 ${DEFAULT_RECENT_COUNT} 条** — 一键看懂频道最新对话\n` +
      "• **自选消息** — 勾选 1～10 条想看的消息一起翻\n" +
      "• **翻译我要发的话** — 输入母语，快速翻成外语发出去\n" +
      "• **语言** — 随时切换你的偏好翻译语言\n" +
      "💡 *也可以直接右键 / 长按任意单条消息 → Apps → Translate（支持图片、梗图与转发消息）。*",
    components: [quickActionRow(DEFAULT_RECENT_COUNT, false)],
  };
}

function stickyMessageBody(): MessageBody {
  return {
    content: "翻译 / Translate",
    components: [quickActionRow(DEFAULT_NEXT_COUNT, true)],
  };
}

async function handleStickyCommand(
  env: Env,
  i: GuildInteraction,
  action: StickyAction,
  end: number,
): Promise<MessageBody> {
  if (action === "status") {
    const [existing, count] = await Promise.all([
      bounded(readStickyChannel(env.DB, i.channel_id), 1000),
      bounded(countGuildStickyChannels(env.DB, i.guild_id), 1000),
    ]);
    return {
      content: existing
        ? `📌 本频道已**开启**底部快捷翻译条（本服务器已开启 **${count}/${MAX_STICKY_PER_GUILD}** 个频道）。\n使用 \`/sticky action:off\` 可随时关闭。`
        : `ℹ️ 本频道当前**未开启**底部快捷翻译条（本服务器已开启 **${count}/${MAX_STICKY_PER_GUILD}** 个频道）。\n使用 \`/sticky action:on\` 可开启。`,
    };
  }

  if (action === "off") {
    const existing = await bounded(readStickyChannel(env.DB, i.channel_id), 1000);
    if (!existing) {
      return { content: "ℹ️ 本频道当前未开启底部快捷翻译条。" };
    }
    await bounded(deleteStickyChannel(env.DB, i.channel_id), 1000);
    if (existing.message_id && env.DISCORD_BOT_TOKEN) {
      await deleteChannelMessage(
        i.channel_id,
        existing.message_id,
        env.DISCORD_BOT_TOKEN,
        AbortSignal.timeout(remaining(end - 1500, 3000)),
      ).catch(() => {});
    }
    return { content: "✅ 已关闭本频道的底部快捷翻译条，并清理旧提示条。" };
  }

  if (!canReadHistory(i, env) || !canSendMessages(i, env)) {
    return {
      content:
        "⚠️ 开启底部快捷翻译条需要 Bot 在本频道拥有 **查看频道（View Channel）**、**查看消息历史（Read Message History）** 和 **发送消息（Send Messages / Send Messages in Threads）** 权限。\n" +
        "请在本频道权限设置中为 Bot 勾选发送消息（或使用最新邀请链接重新授权）后再执行 `/sticky action:on`。",
    };
  }

  const [existing, count] = await Promise.all([
    bounded(readStickyChannel(env.DB, i.channel_id), 1000),
    bounded(countGuildStickyChannels(env.DB, i.guild_id), 1000),
  ]);
  if (!existing && count >= MAX_STICKY_PER_GUILD) {
    return {
      content: `⚠️ 每个服务器最多开启 ${MAX_STICKY_PER_GUILD} 个底部快捷翻译条频道，请先在其他频道执行 \`/sticky action:off\`。`,
    };
  }
  const token = env.DISCORD_BOT_TOKEN!;
  if (existing?.message_id) {
    await deleteChannelMessage(
      i.channel_id,
      existing.message_id,
      token,
      AbortSignal.timeout(remaining(end - 4000, 2500)),
    ).catch(() => {});
  }
  const posted = await postChannelMessage(
    i.channel_id,
    token,
    stickyMessageBody(),
    AbortSignal.timeout(remaining(end - 2000, 4000)),
  );
  if (!posted.id) {
    return {
      content: `⚠️ 无法在本频道发送底部快捷翻译条（HTTP ${posted.status}），请检查 Bot 的发送消息权限。`,
    };
  }
  await bounded(saveStickyChannel(env.DB, i.guild_id, i.channel_id, posted.id), 1000);
  return {
    content:
      "✅ 已开启本频道的底部快捷翻译条！\n" +
      "有新聊天消息时，每分钟会自动删旧发新、保持在聊天最底部唯一 1 条（不刷屏，译文仅点击者可见）。随时可用 `/sticky action:off` 关闭。",
  };
}

/**
 * Keep sticky translate bars pinned to the bottom of opted-in channels.
 * Runs inside the 1-minute Cron trigger, bounded strictly below Workers Free
 * plan's 50 external subrequests/invocation limit, and auto-removes channels
 * that return 403/404 to prevent invalid-request loops.
 */
export async function syncStickyChannels(env: Env) {
  const token = env.DISCORD_BOT_TOKEN;
  if (!token) return { checked: 0, bumped: 0, removed: 0 };
  const channels = await listStickyChannels(env.DB, 20);
  if (!channels.length) return { checked: 0, bumped: 0, removed: 0 };

  let subrequests = 0;
  let checked = 0;
  let bumped = 0;
  let removed = 0;

  for (const row of channels) {
    if (subrequests + 3 > MAX_STICKY_SUBREQUESTS) break;
    checked++;
    subrequests++;
    let latest;
    try {
      latest = await fetchLatestChannelMessage(row.channel_id, token, AbortSignal.timeout(4000));
    } catch {
      console.warn({ stage: "sticky", op: "latest", status: "network" });
      continue;
    }
    if (latest.status === 403 || latest.status === 404) {
      await deleteStickyChannel(env.DB, row.channel_id);
      removed++;
      console.warn({ stage: "sticky", op: "auto-remove", status: latest.status });
      continue;
    }
    if (latest.status !== 200 || !latest.message) {
      if (latest.status !== 200) {
        console.warn({ stage: "sticky", op: "latest", status: latest.status });
      }
      continue;
    }
    const isExistingSticky =
      latest.message.id === row.message_id ||
      (latest.message.authorId === env.DISCORD_APP_ID && latest.message.isSticky);
    const isPermanentPanel =
      latest.message.authorId === env.DISCORD_APP_ID &&
      latest.message.isBotCard &&
      !latest.message.isSticky;
    if (isExistingSticky) {
      if (latest.message.id !== row.message_id) {
        await saveStickyChannel(env.DB, row.guild_id, row.channel_id, latest.message.id);
      }
      continue;
    }
    if (isPermanentPanel) {
      // Never overwrite row.message_id with a /panel card or stack a sticky right beneath it.
      continue;
    }

    if (row.message_id) {
      subrequests++;
      await deleteChannelMessage(
        row.channel_id,
        row.message_id,
        token,
        AbortSignal.timeout(4000),
      ).catch(() => {});
    }
    subrequests++;
    let posted;
    try {
      posted = await postChannelMessage(
        row.channel_id,
        token,
        stickyMessageBody(),
        AbortSignal.timeout(4000),
      );
    } catch {
      console.warn({ stage: "sticky", op: "post", status: "network" });
      continue;
    }
    if (posted.status === 403 || posted.status === 404) {
      await deleteStickyChannel(env.DB, row.channel_id);
      removed++;
      console.warn({ stage: "sticky", op: "auto-remove", status: posted.status });
      continue;
    }
    if (posted.id) {
      await saveStickyChannel(env.DB, row.guild_id, row.channel_id, posted.id);
      bumped++;
    } else {
      console.warn({ stage: "sticky", op: "post", status: posted.status });
    }
  }

  if (bumped || removed) {
    console.log({ stage: "sticky", checked, bumped, removed });
  }
  return { checked, bumped, removed };
}

/** Build the reply modal: editable context + reply draft + target language. */
function buildReplyModal(original: string, translation: string) {
  return {
    type: InteractionResponseType.MODAL,
    data: {
      custom_id: REPLY_MODAL,
      title: "Translate a reply",
      components: [
        {
          type: C_TEXT_DISPLAY,
          content: `**${translation.slice(0, 1900) || "(Context unavailable. Specify a target language or paste the original.)"}**`,
        },
        {
          type: C_LABEL,
          label: "Your reply",
          component: {
            type: C_TEXT_INPUT,
            custom_id: "reply",
            style: 2,
            required: true,
            max_length: 2000,
            placeholder: "Type your reply; the bot will translate it.",
          },
        },
        {
          type: C_LABEL,
          label: "Target language",
          description: "Blank = the same language as the original message",
          component: {
            type: C_TEXT_INPUT,
            custom_id: "lang",
            style: 1,
            required: false,
            max_length: 30,
            placeholder: "e.g. English, Chinese, Spanish",
          },
        },
        {
          type: C_LABEL,
          label: "Original message (context)",
          description: "Used as context for the AI — edit or clear if needed",
          component: {
            type: C_TEXT_INPUT,
            custom_id: "ctx",
            style: 2,
            required: false,
            max_length: MAX_INPUT,
            value: original.slice(0, MAX_INPUT),
          },
        },
      ],
    },
  };
}

/** Read submitted text-input values from a MODAL_SUBMIT payload (Label or Action Row). */
function extractModalValues(
  components: {
    component?: { custom_id?: string; value?: string };
    components?: { custom_id?: string; value?: string }[];
  }[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const c of components ?? []) {
    if (c.component?.custom_id) {
      out[c.component.custom_id] = c.component.value ?? "";
    } else if (Array.isArray(c.components)) {
      for (const cc of c.components) {
        if (cc.custom_id) out[cc.custom_id] = cc.value ?? "";
      }
    }
  }
  return out;
}

/**
 * Edit the deferred placeholder with the result. The translation is sent inline;
 * if Discord rejects it for exceeding the per-message content limit, it is resent
 * as a `.txt` attachment instead (rather than guessing the limit up front, we let
 * Discord decide — this stays correct whatever the actual cap is). The interaction
 * token is the auth.
 */
async function editOriginalResponse(
  appId: string,
  token: string,
  body: MessageBody,
  signal: AbortSignal,
): Promise<void> {
  const url = `https://discord.com/api/v10/webhooks/${appId}/${token}/messages/@original`;

  const payload: Record<string, unknown> = {
    content: body.content,
    allowed_mentions: { parse: [] },
  };
  if (body.components) payload.components = body.components;
  const res = await fetch(url, {
    method: "PATCH",
    signal,
    redirect: "manual",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (res.ok) return;

  const errText = await res.text();
  if (isContentTooLong(res.status, errText)) {
    await editWithFile(url, body, signal);
    return;
  }
  console.error("editOriginalResponse failed", res.status);
}

/** Discord rejects over-length content with error code 50035 (Invalid Form Body). */
function isContentTooLong(status: number, errText: string): boolean {
  return status === 400 && errText.includes("50035");
}

/** Resend the result as a text-file attachment (multipart), keeping any components. */
async function editWithFile(url: string, body: MessageBody, signal: AbortSignal): Promise<void> {
  const payload: Record<string, unknown> = {
    allowed_mentions: { parse: [] },
    attachments: [{ id: 0, filename: "translation.txt" }],
  };
  if (body.components) payload.components = body.components;

  const form = new FormData();
  form.append("payload_json", JSON.stringify(payload));
  form.append("files[0]", new Blob([body.content], { type: "text/plain" }), "translation.txt");

  // No explicit Content-Type — the runtime sets multipart/form-data + boundary.
  const res = await fetch(url, { method: "PATCH", body: form, signal, redirect: "manual" });
  if (!res.ok) {
    console.error("editWithFile failed", res.status);
  }
}

function deferredEphemeral(): Response {
  return jsonResponse({
    type: InteractionResponseType.DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE,
    data: { flags: InteractionResponseFlags.EPHEMERAL },
  });
}

function deferredUpdate(): Response {
  return jsonResponse({
    type: InteractionResponseType.DEFERRED_UPDATE_MESSAGE,
  });
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json" },
  });
}
