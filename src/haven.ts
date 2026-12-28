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
  protectText,
  redactReferences,
  selectedContext,
  type Candidate,
  type Conversation,
} from "./context";
import {
  classifyDifficulty,
  decide,
  needsDifficultyRouting,
  type DifficultyInput,
} from "./decision";
import { bounded, remaining } from "./runtime";
import { readUserLang, saveUserLang, reserveTranslation } from "./storage";
import type { Env } from "./index";

const MAX_INPUT = 4000;
const MAX_CONTEXT_ITEMS = 6;
const MAX_CONTEXT_CHARS = 240;
const VALID_USER_ID = /^[\w:.-]{1,80}$/;
const VALID_GUILD_ID = /^[\w:.-]{1,80}$/;
const VALID_SPEAKER = /^[A-Z]$/;

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function sha256Bytes(value: string): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return new Uint8Array(buf);
}

async function constantTimeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  if (ha.byteLength !== hb.byteLength) return false;
  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (x: BufferSource, y: BufferSource) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(ha, hb);
  }
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

async function verifyHavenAuth(request: Request, env: Env): Promise<Response | null> {
  const secret = env.HAVEN_BRIDGE_SECRET?.trim();
  if (!secret) return json({ error: "Haven bridge not configured" }, 503);
  const auth = request.headers.get("Authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  if (!match || !(await constantTimeEqual(match[1], secret))) {
    return json({ error: "Unauthorized" }, 401);
  }
  return null;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  try {
    const data = await request.json();
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}

function validUserId(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  return VALID_USER_ID.test(s) ? s : null;
}

function validGuildId(raw: unknown): string {
  if (typeof raw === "string") {
    const s = raw.trim();
    if (VALID_GUILD_ID.test(s)) return s;
  }
  return "haven";
}

function clipText(raw: unknown, max = MAX_INPUT): string {
  if (typeof raw !== "string") return "";
  return Array.from(raw).slice(0, max).join("");
}

function sanitizeContextCandidates(raw: unknown): Candidate[] {
  if (!Array.isArray(raw)) return [];
  const out: Candidate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (out.length >= MAX_CONTEXT_ITEMS) break;
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const rawText = typeof obj.text === "string" ? redactReferences(obj.text.trim()) : "";
    if (!rawText) continue;
    const chars = Array.from(rawText);
    const text =
      chars.length <= MAX_CONTEXT_CHARS ? rawText : chars.slice(0, MAX_CONTEXT_CHARS).join("");
    const id = `m${out.length + 1}`;
    const rawId = typeof obj.id === "string" && /^m[1-6]$/.test(obj.id) ? obj.id : id;
    if (seen.has(rawId)) continue;
    seen.add(rawId);
    const speaker =
      typeof obj.speaker === "string" && VALID_SPEAKER.test(obj.speaker) ? obj.speaker : "A";
    const replyTo =
      typeof obj.reply_to === "string" && /^m[1-6]$/.test(obj.reply_to) ? obj.reply_to : undefined;
    out.push({ id: rawId, speaker, text, ...(replyTo && { reply_to: replyTo }) });
  }
  return out;
}

async function checkQuota(env: Env, userId: string, guildId: string): Promise<Response | null> {
  try {
    const { success } = await bounded(env.USER_LIMIT.limit({ key: userId }), 500);
    if (!success) {
      return json({ error: "Please wait a few seconds before translating again." }, 429);
    }
  } catch {
    console.warn("Haven quota check unavailable (user limit)");
    return json({ error: "Unable to check translation limits. Please try again later." }, 503);
  }

  try {
    const limit = Number(env.GUILD_DAILY_LIMIT);
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error("Invalid limit");
    if (limit && !(await bounded(reserveTranslation(env.DB, guildId, limit), 1000))) {
      return json({ error: "This server has reached its daily translation limit." }, 429);
    }
  } catch {
    console.warn("Haven quota check unavailable (daily limit)");
    return json({ error: "Unable to check translation limits. Please try again later." }, 503);
  }
  return null;
}

async function routeDifficulty(item: DifficultyInput, cfg: LlmConfig): Promise<RouteDecision> {
  if (!needsDifficultyRouting(cfg)) return { hard: false };
  try {
    const ms = remaining(cfg.deadline ?? Date.now() + 1500, 1500);
    const result = await classifyDifficulty(item, cfg, AbortSignal.timeout(ms));
    console.log({
      stage: "decision",
      source: "haven",
      mode: "difficulty-only",
      tier: result.hard ? "hard" : "standard",
      ...(result.hardScore !== undefined && { hardScore: result.hardScore }),
    });
    return result;
  } catch {
    console.warn({ stage: "decision", source: "haven", fallback: "standard-tier" });
    return { hard: false };
  }
}

export async function handleHavenRequest(request: Request, env: Env): Promise<Response> {
  const authErr = await verifyHavenAuth(request, env);
  if (authErr) return authErr;

  const url = new URL(request.url);
  const path = url.pathname;
  const started = Date.now();
  const end = started + 22_000;

  if (path === "/haven/language" && request.method === "GET") {
    const userId = validUserId(url.searchParams.get("userId"));
    if (!userId) return json({ error: "Invalid userId" }, 400);
    try {
      const lang = await bounded(readUserLang(env.DB, userId), 1500);
      const defaults = resolveLangConfig(env);
      const resolved = lang ? resolveUserLangConfig(lang, env) : null;
      return json({ lang, resolved, defaults, options: LANGUAGE_OPTIONS });
    } catch {
      console.warn("Haven readUserLang failed");
      return json({ error: "Language preference unavailable" }, 503);
    }
  }

  if (request.method !== "POST") {
    return json({ error: "Method not allowed" }, 405);
  }

  const body = await readJsonBody(request);
  if (!body) return json({ error: "Invalid JSON body" }, 400);

  const userId = validUserId(body.userId);
  if (!userId) return json({ error: "Invalid userId" }, 400);

  if (path === "/haven/language") {
    const clean = typeof body.lang === "string" ? sanitizeLanguage(body.lang) : null;
    if (!clean) {
      return json(
        { error: "Please enter a valid language name (letters, spaces, parentheses, max 30 chars)." },
        400,
      );
    }
    try {
      await bounded(saveUserLang(env.DB, userId, clean), 1500);
      const resolved = resolveUserLangConfig(clean, env);
      return json({ ok: true, lang: clean, resolved, options: LANGUAGE_OPTIONS });
    } catch {
      console.warn("Haven saveUserLang failed");
      return json({ error: "Could not save language preference" }, 503);
    }
  }

  const guildId = validGuildId(body.guildId);
  const rawText = clipText(body.text, MAX_INPUT);
  if (!rawText.trim()) return json({ error: "No text to translate." }, 400);

  const cfg: LlmConfig = { ...resolveLlmConfig(env), deadline: end - 2000 };

  if (path === "/haven/translate") {
    const explicitTargetRaw = typeof body.target === "string" ? body.target.trim() : "";
    let explicitTarget: string | null = null;
    if (explicitTargetRaw) {
      explicitTarget = sanitizeLanguage(explicitTargetRaw);
      if (!explicitTarget) return json({ error: "Invalid target language." }, 400);
    }

    let userPrimary: string | null = null;
    try {
      userPrimary = await bounded(readUserLang(env.DB, userId), 1000);
    } catch {
      console.warn("Haven readUserLang failed during translate");
    }

    if (!explicitTarget && !userPrimary) {
      return json({
        needsOnboarding: true,
        defaults: resolveLangConfig(env),
        options: LANGUAGE_OPTIONS,
      });
    }

    const quotaErr = await checkQuota(env, userId, guildId);
    if (quotaErr) return quotaErr;

    const langs: LangConfig = userPrimary
      ? resolveUserLangConfig(userPrimary, env)
      : resolveLangConfig(env);
    const { text, restore } = protectText(rawText);

    try {
      if (explicitTarget) {
        const route = await routeDifficulty(
          { text, direction: `Translate current.text into ${explicitTarget}.` },
          cfg,
        );
        const translated = restore(await translateTo(text, explicitTarget, cfg, route));
        console.log({ stage: "delivery", source: "haven", kind: "message-explicit", ms: Date.now() - started });
        return json({
          translation: translated,
          target: explicitTarget,
          primary: langs.primary,
          secondary: langs.secondary,
          tier: route.hard ? "hard" : "standard",
        });
      }

      const candidates = sanitizeContextCandidates(body.context);
      let context: ReturnType<typeof selectedContext> | undefined;
      let route: RouteDecision = { hard: false };
      let decisionAttempted = false;

      if (candidates.length) {
        const currentSpeaker =
          typeof body.speaker === "string" && VALID_SPEAKER.test(body.speaker) ? body.speaker : "Z";
        const currentReply =
          typeof body.replyTo === "string" && /^m[1-6]$/.test(body.replyTo)
            ? body.replyTo
            : undefined;
        const conversation: Conversation = {
          current: {
            speaker: currentSpeaker,
            text,
            ...(currentReply && { reply_to: currentReply }),
          },
          candidates,
        };
        try {
          decisionAttempted = true;
          const outcome = await decide(conversation, langs, cfg, AbortSignal.timeout(1500));
          route = { hard: outcome.hard, hardScore: outcome.hardScore };
          context = selectedContext(conversation.current, outcome.evidence);
          console.log({
            stage: "decision",
            source: "haven",
            candidates: candidates.length,
            kept: outcome.evidence.length,
            ...(needsDifficultyRouting(cfg) && {
              tier: route.hard ? "hard" : "standard",
              ...(route.hardScore !== undefined && { hardScore: route.hardScore }),
            }),
          });
        } catch {
          console.warn({ stage: "decision", source: "haven", fallback: "text-only" });
        }
      }

      if (!decisionAttempted) {
        route = await routeDifficulty(
          { text, direction: `Translate current.text into ${langs.primary}.` },
          cfg,
        );
      }

      const translated = restore(await translateAuto(text, langs, cfg, context, route));
      console.log({ stage: "delivery", source: "haven", kind: "message", ms: Date.now() - started });
      return json({
        translation: translated,
        target: langs.primary,
        primary: langs.primary,
        secondary: langs.secondary,
        tier: route.hard ? "hard" : "standard",
        contextKept: context?.context.length ?? 0,
      });
    } catch {
      console.error("Haven translation unavailable");
      return json({ error: "Translation failed, please try again." }, 502);
    }
  }

  if (path === "/haven/reply") {
    const rawContext = clipText(body.context, MAX_INPUT);
    const rawLang = typeof body.lang === "string" ? body.lang.trim() : "";
    let cleanLang = "";
    if (rawLang) {
      const parsed = sanitizeLanguage(rawLang);
      if (!parsed) return json({ error: "Invalid target language." }, 400);
      cleanLang = parsed;
    }
    if (!rawContext.trim() && !cleanLang) {
      return json({ error: "Please enter a target language or provide the original message." }, 400);
    }

    const quotaErr = await checkQuota(env, userId, guildId);
    if (quotaErr) return quotaErr;

    const { text, restore } = protectText(rawText);
    const safeContext = redactReferences(rawContext);

    try {
      const route = await routeDifficulty(
        {
          text,
          context: safeContext,
          direction: cleanLang
            ? `Translate the user's reply current.text into ${cleanLang}.`
            : "Translate the user's reply current.text into the same language as context.",
        },
        cfg,
      );
      const translated = restore(await translateReply(text, safeContext, cleanLang, cfg, route));
      console.log({ stage: "delivery", source: "haven", kind: "reply", ms: Date.now() - started });
      return json({
        translation: translated,
        target: cleanLang || "auto",
        tier: route.hard ? "hard" : "standard",
      });
    } catch {
      console.error("Haven reply translation unavailable");
      return json({ error: "Translation failed, please try again." }, 502);
    }
  }

  if (path === "/haven/draft") {
    const rawTarget = typeof body.target === "string" ? body.target.trim() : "";
    let explicitTarget: string | null = null;
    if (rawTarget) {
      explicitTarget = sanitizeLanguage(rawTarget);
      if (!explicitTarget) return json({ error: "Invalid target language." }, 400);
    }

    let userPrimary: string | null = null;
    try {
      userPrimary = await bounded(readUserLang(env.DB, userId), 1000);
    } catch {
      console.warn("Haven readUserLang failed during draft");
    }

    if (!explicitTarget && !userPrimary) {
      return json({
        needsOnboarding: true,
        defaults: resolveLangConfig(env),
        options: LANGUAGE_OPTIONS,
      });
    }

    const quotaErr = await checkQuota(env, userId, guildId);
    if (quotaErr) return quotaErr;

    const langs: LangConfig = userPrimary
      ? resolveUserLangConfig(userPrimary, env)
      : resolveLangConfig(env);
    const target = explicitTarget || langs.secondary;
    const { text, restore } = protectText(rawText);

    try {
      const route = await routeDifficulty(
        { text, direction: `Translate current.text into ${target}.` },
        cfg,
      );
      const translated = restore(await translateTo(text, target, cfg, route));
      console.log({ stage: "delivery", source: "haven", kind: "draft", ms: Date.now() - started });
      return json({
        translation: translated,
        target,
        primary: langs.primary,
        secondary: langs.secondary,
        tier: route.hard ? "hard" : "standard",
      });
    } catch {
      console.error("Haven draft translation unavailable");
      return json({ error: "Translation failed, please try again." }, 502);
    }
  }

  return json({ error: "Not found" }, 404);
}
