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
  resolveLlmConfig,
  resolveLangConfig,
  resolveUserLangConfig,
  sanitizeLanguage,
  LANGUAGE_OPTIONS,
  type LangConfig,
  type LlmConfig,
  type RouteDecision,
} from "./translate";

import {
  collectHistory,
  isGuildInteraction,
  type GuildInteraction,
  type HistoryConfig,
} from "./discord";
import { selectedContext, protectText, redactReferences, type Message } from "./context";
import {
  classifyDifficulty,
  decide,
  needsDifficultyRouting,
  type DifficultyInput,
} from "./decision";
import { bounded, remaining } from "./runtime";
import {
  cleanup,
  readReply,
  saveReply,
  readUserLang,
  saveUserLang,
  reserveTranslation,
  type Storage,
} from "./storage";

export interface Env extends Storage, HistoryConfig {
  DISCORD_PUBLIC_KEY: string;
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
const LANG_BUTTON = "open_lang";
const LANG_SELECT = "pick_lang";
const LANG_MODAL = "langmodal";
const CUSTOM_LANG = "__custom__";
const MAX_INPUT = 4000;
const NO_TEXT = "⚠️ No text to translate.";
const FAILED = "⚠️ Translation failed, try again.";
const ONBOARDING_PROMPT =
  "🌐 **首次使用请先选择你的偏好语言**\n" +
  "设置后，右键 **Translate** 会把别人发的任何语言自动翻译成你的偏好语言；**`/translate`** 未指定目标语言时默认翻译为 **English**（英语用户默认翻为中文）。";

interface MessageBody {
  content: string;
  components?: unknown[];
}

type Job =
  | { kind: "message"; text: string; message: Message }
  | { kind: "draft"; text: string; lang: string }
  | { kind: "reply"; text: string; context: string; lang: string }
  | { kind: "show_lang" }
  | { kind: "set_lang"; lang: string };

export default {
  async scheduled(_event: ScheduledController, env: Env) {
    await cleanup(env.DB);
  },

  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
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
        (data.type === CMD_CHAT_INPUT && (data.name === "translate" || data.name === "language"))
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
    if (type === InteractionType.MESSAGE_COMPONENT && id === LANG_BUTTON) {
      ctx.waitUntil(deliver(env, interaction, { kind: "show_lang" }, started + 25_000));
      return deferredEphemeral();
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
      job = { kind: "message", text: (msg.content ?? "").slice(0, MAX_INPUT), message: msg };
    } else if (
      type === InteractionType.APPLICATION_COMMAND &&
      data.type === CMD_CHAT_INPUT &&
      data.name === "language"
    ) {
      const options: { name: string; value: string }[] = data.options ?? [];
      const lang = (options.find((o) => o.name === "lang")?.value ?? "").trim();
      job = lang ? { kind: "set_lang", lang } : { kind: "show_lang" };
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
        `• 右键 **Translate**：其他语言自动翻译为 **${langs.primary}**（${langs.primary} 消息翻为 **${langs.secondary}**）\n` +
        `• **\`/translate\`**：未指定目标语言时默认翻译为 **${langs.secondary}**\n\n` +
        `现在可以重新发起翻译；随时可点击译文下方的 **🌐 Language** 按钮或使用 **\`/language\`** 修改。`,
      components: [],
    };
  }

  if (!job.text.trim()) return { content: NO_TEXT };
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
  if (job.kind === "message" || job.kind === "draft") {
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

  try {
    const limit = Number(env.GUILD_DAILY_LIMIT);
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid limit");
    if (limit && !(await bounded(reserveTranslation(env.DB, i.guild_id, limit), 1000))) {
      return { content: "This server has reached its daily translation limit." };
    }
  } catch {
    console.warn("Quota check unavailable");
    return { content: "Unable to check translation limits. Please try again later." };
  }

  const cfg = { ...resolveLlmConfig(env), deadline: end - 4000 };
  const { text, restore } = protectText(job.text);
  if (job.kind === "draft") {
    const target = job.lang || langs.secondary;
    const route = await routeDifficulty(
      { text, direction: `Translate current.text into ${target}.` },
      cfg,
    );
    return { content: restore(await translateTo(text, target, cfg, route)) };
  }
  if (job.kind === "reply") {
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

  let context: ReturnType<typeof selectedContext> | undefined;
  let route: RouteDecision = { hard: false };
  let decisionAttempted = false;
  let stage = "history";
  try {
    const conversation = await collectHistory(i, env, job.message, text, AbortSignal.timeout(1500));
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
        direction: `If current.text is in ${langs.primary}, translate into ${langs.secondary}, otherwise into ${langs.primary}.`,
      },
      cfg,
    );
  }
  const content = restore(await translateAuto(text, langs, cfg, context, route));
  try {
    const ms = remaining(end - 3000, 1000);
    const uuid = await bounded(saveReply(env, i, { original: job.text, translation: content }), ms);
    return { content, components: [replyButtonRow(uuid)] };
  } catch {
    console.warn("Could not save reply context");
    return { content };
  }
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

function replyButtonRow(key: string) {
  return {
    type: C_ACTION_ROW,
    components: [
      {
        type: C_BUTTON,
        style: 2,
        label: "✍️ Translate a reply",
        custom_id: `${REPLY_BUTTON}:${key}`,
      },
      {
        type: C_BUTTON,
        style: 2,
        label: "🌐 Language",
        custom_id: LANG_BUTTON,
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
