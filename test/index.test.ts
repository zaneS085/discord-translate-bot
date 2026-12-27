import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";

// Mock signature verification so we can drive routing without real ed25519 keys.
vi.mock("discord-interactions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("discord-interactions")>();
  return { ...actual, verifyKey: vi.fn() };
});

import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { cleanup, reserveTranslation, saveReply } from "../src/storage";
import { verifyKey } from "discord-interactions";
import worker, { type Env } from "../src/index";
import {
  translateAuto,
  translateTo,
  translateReply,
  resolveLlmConfig,
  resolveLangConfig,
  buildModelChain,
  resetModelCooldowns,
  type LlmConfig,
} from "../src/translate";

const langs = { primary: "Thai", secondary: "English" };

const server = {
  token: "tok",
  guild_id: "11",
  channel_id: "22",
  member: { user: { id: "33" } },
  authorizing_integration_owners: { "0": "11" },
};
let mf: Miniflare;
const env: Env = {
  DISCORD_PUBLIC_KEY: "pub",
  DISCORD_APP_ID: "44",
  GEMINI_API_KEY: "key",
  REPLY_SECRET: "test-secret",
  DB: undefined as unknown as D1Database,
  USER_LIMIT: { limit: async () => ({ success: true }) },
  GUILD_DAILY_LIMIT: "0",
};

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default {}",
    compatibilityDate: "2026-06-12",
    d1Databases: ["DB"],
  });
  env.DB = (await mf.getD1Database("DB")) as unknown as D1Database;
  const migration = readFileSync("migrations/0001_reply_context.sql", "utf8");
  for (const sql of migration.split(";")) if (sql.trim()) await env.DB.prepare(sql).run();
}, 15000);
afterAll(async () => {
  await mf.dispose();
});

const cfg: LlmConfig = {
  baseUrl: "https://llm.example/v1beta",
  model: "test-model",
  apiKey: "key",
};

function geminiBody(text: string, finishReason = "STOP") {
  return JSON.stringify({
    candidates: [{ content: { parts: [{ text }] }, finishReason }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
  });
}

function makeCtx() {
  const promises: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => promises.push(p),
    passThroughOnException: () => {},
    props: {},
  } as unknown as ExecutionContext;
  return { ctx, settle: () => Promise.all(promises) };
}

function post(body: unknown): Request {
  return new Request("https://bot.example/", {
    method: "POST",
    headers: {
      "X-Signature-Ed25519": "sig",
      "X-Signature-Timestamp": String(Math.floor(Date.now() / 1000)),
    },
    body: JSON.stringify({ ...server, ...(body as object) }),
  });
}

describe("interaction routing", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetModelCooldowns();
    vi.mocked(verifyKey).mockResolvedValue(true);
  });

  it("responds PONG to a PING", async () => {
    const { ctx } = makeCtx();
    const res = await worker.fetch(post({ type: 1 }), env, ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ type: 1 });
  });

  it("rejects an invalid signature with 401", async () => {
    vi.mocked(verifyKey).mockResolvedValue(false);
    const { ctx } = makeCtx();
    const res = await worker.fetch(post({ type: 1 }), env, ctx);
    expect(res.status).toBe(401);
  });

  it("defers ephemerally for a context-menu command", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    const { ctx, settle } = makeCtx();
    const res = await worker.fetch(
      post({
        type: 2,
        token: "tok",
        data: {
          type: 3,
          target_id: "m1",
          resolved: { messages: { m1: { id: "m1", channel_id: "22", content: "" } } },
        },
      }),
      env,
      ctx,
    );
    expect(await res.json()).toEqual({ type: 5, data: { flags: 64 } });
    await settle();
    // No text → follow-up PATCH carries the no-text notice, no Gemini API call.
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/webhooks/44/tok/messages/@original");
    expect(JSON.parse((init as RequestInit).body as string).content).toContain(
      "No text to translate",
    );
  });

  it("stores the original in D1; the result is translation-only + a keyed button", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(geminiBody("สวัสดี"), { status: 200 }));
    const { ctx, settle } = makeCtx();
    const res = await worker.fetch(
      post({
        type: 2,
        token: "tok",
        data: {
          type: 3,
          target_id: "m1",
          resolved: { messages: { m1: { id: "m1", channel_id: "22", content: "你好" } } },
        },
      }),
      env,
      ctx,
    );
    expect(await res.json()).toEqual({ type: 5, data: { flags: 64 } });
    await settle();
    const patch = fetchMock.mock.calls.at(-1)!; // last call = followup PATCH
    expect(String(patch[0])).toContain("/messages/@original");
    const sent = JSON.parse((patch[1] as RequestInit).body as string);
    expect(sent.content).toBe("สวัสดี"); // translation only — no quoted original
    const customId: string = sent.components[0].components[0].custom_id;
    expect(customId).toMatch(/^open_reply:/);
    const stored = await env.DB.prepare("SELECT * FROM reply_context").first();
    expect(stored).toMatchObject({ original: "你好", translation: "สวัสดี" });
    expect(stored!.id).not.toBe(customId.slice("open_reply:".length));
    expect(sent.allowed_mentions).toEqual({ parse: [] });
  });

  it("opens the reply modal for the original caller only", async () => {
    const uuid = await saveReply(env, server, { original: "你好", translation: "สวัสดี" });
    const data = { custom_id: "open_reply:" + uuid };
    for (const override of [
      { member: { user: { id: "101" } } },
      { channel_id: "102" },
      { guild_id: "103", authorizing_integration_owners: { "0": "103" } },
    ]) {
      const wrong = await worker.fetch(post({ type: 3, data, ...override }), env, makeCtx().ctx);
      expect(JSON.stringify(await wrong.json())).not.toContain("你好");
    }
    const res = await worker.fetch(post({ type: 3, data }), env, makeCtx().ctx);
    const out = (await res.json()) as any;
    expect(out.type).toBe(9); // MODAL
    expect(out.data.custom_id).toBe("replymodal");
    const ctxInput = out.data.components.find((c: any) => c.component?.custom_id === "ctx");
    expect(ctxInput.component.value).toBe("你好"); // original loaded from D1
    const td = out.data.components.find((c: any) => c.type === 10);
    expect(td.content).toContain("สวัสดี"); // shows the translation
    expect(td.content).not.toContain("你好"); // not the original (it's in the ctx field)
  });

  it("still opens the reply modal (empty context) when the record is gone", async () => {
    const { ctx } = makeCtx();
    const res = await worker.fetch(
      post({ type: 3, data: { custom_id: "open_reply:expired" } }),
      env,
      ctx,
    );
    const out = (await res.json()) as any;
    expect(out.type).toBe(9);
    const ctxInput = out.data.components.find((c: any) => c.component?.custom_id === "ctx");
    expect(ctxInput.component.value).toBe(""); // no context, but still usable
  });

  it("delivers an over-length translation as a .txt attachment", async () => {
    const long = "ก".repeat(4500);
    const discordCalls: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init: any) => {
      const url = String(input);
      if (url.includes(":generateContent")) {
        return new Response(geminiBody(long), { status: 200 });
      }
      discordCalls.push({ url, init });
      // First (inline JSON) attempt is rejected for length; the file retry passes.
      return typeof init.body === "string"
        ? new Response(JSON.stringify({ code: 50035 }), { status: 400 })
        : new Response("{}", { status: 200 });
    });
    const { ctx, settle } = makeCtx();
    await worker.fetch(
      post({
        type: 2,
        token: "tok",
        data: {
          type: 1, // slash command → no button, just the translation
          options: [
            { name: "text", value: "x" },
            { name: "target", value: "Thai" },
          ],
        },
      }),
      env,
      ctx,
    );
    await settle();
    expect(discordCalls).toHaveLength(2);
    // 1) inline JSON PATCH, rejected; 2) multipart PATCH carrying the file.
    expect(typeof discordCalls[0].init.body).toBe("string");
    expect(discordCalls[0].init.method).toBe("PATCH");
    const form = discordCalls[1].init.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const file = form.get("files[0]") as unknown as Blob;
    expect(await file.text()).toBe(long); // nothing lost
    const payload = JSON.parse(form.get("payload_json") as string);
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.attachments[0].filename).toBe("translation.txt");
  });

  it("translates a reply from the modal submit using context + blank language", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(geminiBody("你好呀"), { status: 200 }));
    const { ctx, settle } = makeCtx();
    const res = await worker.fetch(
      post({
        type: 5, // MODAL_SUBMIT
        token: "tok",
        data: {
          custom_id: "replymodal",
          components: [
            { type: 18, component: { type: 4, custom_id: "reply", value: "สวัสดีครับ" } },
            { type: 18, component: { type: 4, custom_id: "lang", value: "" } },
            { type: 18, component: { type: 4, custom_id: "ctx", value: "你好" } },
          ],
        },
      }),
      env,
      ctx,
    );
    expect(await res.json()).toEqual({ type: 5, data: { flags: 64 } });
    await settle();
    const llm = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(llm.systemInstruction.parts[0].text).not.toContain("你好");
    expect(llm.systemInstruction.parts[0].text).toContain("Detect the CONTEXT language precisely");
    expect(JSON.parse(llm.contents[0].parts[0].text)).toEqual({
      reply: "สวัสดีครับ",
      CONTEXT: "你好",
    });
    const patch = JSON.parse((fetchMock.mock.calls.at(-1)![1] as RequestInit).body as string);
    expect(patch.content).toBe("你好呀"); // non-JSON mock falls back to raw text
  });
});

describe("translate()", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetModelCooldowns();
  });

  function mockGemini(text = "  out  ") {
    return vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(geminiBody(text), { status: 200 }));
  }

  it("translateAuto builds a primary/secondary detect instruction", async () => {
    const m = mockGemini();
    const out = await translateAuto("hello", langs, cfg);
    expect(out).toBe("out");
    const [url, init] = m.mock.calls[0];
    expect(String(url)).toBe("https://llm.example/v1beta/models/test-model:generateContent");
    expect((init as RequestInit).headers).toMatchObject({ "x-goog-api-key": "key" });
    const sent = JSON.parse((init as RequestInit).body as string);
    expect(sent.systemInstruction.parts[0].text).toContain("into Thai");
    expect(sent.systemInstruction.parts[0].text).toContain("source language is Thai");
    expect(sent.contents[0].parts[0].text).toBe("hello");
  });

  it("translateAuto honors a custom language pair", async () => {
    const m = mockGemini();
    await translateAuto("hola", { primary: "Spanish", secondary: "English" }, cfg);
    const sent = JSON.parse((m.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.systemInstruction.parts[0].text).toContain("source language is Spanish");
    expect(sent.systemInstruction.parts[0].text).toContain("into Spanish");
  });

  it("translateTo uses an explicit target instruction", async () => {
    const m = mockGemini();
    await translateTo("สวัสดี", "English", cfg);
    const sent = JSON.parse((m.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.systemInstruction.parts[0].text).toContain("into English");
    expect(sent.systemInstruction.parts[0].text).not.toContain("detect the source language");
  });

  it("filters thought parts and rejects truncated MAX_TOKENS output", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "internal reasoning", thought: true },
                    { text: "你好" },
                  ],
                },
                finishReason: "STOP",
              },
            ],
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response(geminiBody("partial", "MAX_TOKENS"), { status: 200 }));
    expect(await translateTo("hello", "Chinese", cfg)).toBe("你好");
    await expect(translateTo("hello", "Chinese", cfg)).rejects.toThrow("LLM incomplete response");
  });

  it("throws on a non-OK response", async () => {
    const mock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () => new Response("nope", { status: 500, headers: { "Retry-After": "0" } }),
      );
    await expect(translateAuto("x", langs, cfg)).rejects.toThrow("LLM 500");
    expect(mock).toHaveBeenCalledTimes(2);
  });

  it("resolveLangConfig defaults to Thai/English and honors overrides", () => {
    expect(resolveLangConfig({})).toEqual({ primary: "Thai", secondary: "English" });
    expect(resolveLangConfig({ PRIMARY_LANG: "Spanish", SECONDARY_LANG: "French" })).toEqual({
      primary: "Spanish",
      secondary: "French",
    });
  });

  it("translateReply embeds context and honors an explicit language", async () => {
    const m = mockGemini("x");
    await translateReply("ตอบกลับ", "你好", "Chinese", cfg);
    const sent = JSON.parse((m.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.systemInstruction.parts[0].text).toContain('"Chinese"');
    expect(JSON.parse(sent.contents[0].parts[0].text)).toEqual({
      reply: "ตอบกลับ",
      CONTEXT: "你好",
    });
  });

  it("translateReply extracts .text from fenced JSON output", async () => {
    mockGemini('```json\n{"target":"Chinese","text":"你好呀"}\n```');
    expect(await translateReply("ตอบ", "你好", "", cfg)).toBe("你好呀");
  });

  it("sets MINIMAL thinkingLevel and strips leading thought tags for Gemma 4", async () => {
    const gemmaCfg: LlmConfig = { ...cfg, model: "gemma-4-31b-it" };
    const m = mockGemini("<think>analyze tone</think>\n你好");
    expect(await translateTo("hello", "Chinese", gemmaCfg)).toBe("你好");
    const sent = JSON.parse((m.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });
  });

  it("fails over immediately on 429/503 across the chain and cools down rate-limited models", async () => {
    const routedCfg: LlmConfig = {
      baseUrl: "https://llm.example/v1beta",
      model: "gemini-3.1-flash-lite",
      fastModel: "gemma-4-31b-it",
      hardModel: "gemini-3.5-flash-lite",
      apiKey: "key",
    };
    const seen: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      seen.push(path);
      if (path.includes("gemma-4-31b-it")) return new Response("rate limit", { status: 429 });
      if (path.includes("gemini-3.1-flash-lite") && seen.length === 2) {
        return new Response("overloaded", { status: 503 });
      }
      return new Response(geminiBody("ok"), { status: 200 });
    });

    // First short standard call: gemma (429) -> 3.1 (503) -> 3.5 (200)
    expect(await translateTo("hi", "Chinese", routedCfg, { hard: false })).toBe("ok");
    expect(seen).toEqual([
      "/v1beta/models/gemma-4-31b-it:generateContent",
      "/v1beta/models/gemini-3.1-flash-lite:generateContent",
      "/v1beta/models/gemini-3.5-flash-lite:generateContent",
    ]);

    // Second short standard call within cooldown: both gemma and 3.1 are cooling, so 3.5 goes first!
    seen.length = 0;
    expect(await translateTo("hi again", "Chinese", routedCfg, { hard: false })).toBe("ok");
    expect(seen).toEqual(["/v1beta/models/gemini-3.5-flash-lite:generateContent"]);
  });

  it("never fails over on 401 auth errors even in multi-model mode", async () => {
    const routedCfg: LlmConfig = {
      baseUrl: "https://llm.example/v1beta",
      model: "gemini-3.1-flash-lite",
      fastModel: "gemma-4-31b-it",
      hardModel: "gemini-3.5-flash-lite",
      apiKey: "bad-key",
    };
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("unauthorized", { status: 401 }));
    await expect(translateTo("hi", "Chinese", routedCfg, { hard: false })).rejects.toThrow(
      "LLM 401",
    );
    expect(spy).toHaveBeenCalledOnce();
  });

  it("uses selected context length for short/long routing and fails over on empty Gemma output", async () => {
    const routedCfg: LlmConfig = {
      baseUrl: "https://llm.example/v1beta",
      model: "gemini-3.1-flash-lite",
      fastModel: "gemma-4-31b-it",
      hardModel: "gemini-3.5-flash-lite",
      shortMaxChars: 20,
      apiKey: "key",
    };
    const seen: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      seen.push(path);
      if (path.includes("gemma-4-31b-it")) {
        return new Response(geminiBody("<think>only thoughts</think>"), { status: 200 });
      }
      return new Response(geminiBody("译文"), { status: 200 });
    });

    // Short text (10 chars) + long selected context (20 chars) = 30 > 20 -> starts on 3.1 Flash Lite
    expect(
      await translateAuto(
        "1234567890",
        langs,
        routedCfg,
        {
          current: { speaker: "A", text: "1234567890" },
          context: [{ id: "m1", speaker: "B", text: "12345678901234567890" }],
        },
        { hard: false },
      ),
    ).toBe("译文");
    expect(seen).toEqual(["/v1beta/models/gemini-3.1-flash-lite:generateContent"]);

    // Short text (5 chars) -> tries Gemma first, Gemma returns thought-only empty -> fails over to 3.1
    seen.length = 0;
    expect(await translateAuto("hello", langs, routedCfg, undefined, { hard: false })).toBe("译文");
    expect(seen).toEqual([
      "/v1beta/models/gemma-4-31b-it:generateContent",
      "/v1beta/models/gemini-3.1-flash-lite:generateContent",
    ]);
  });
});

describe("buildModelChain()", () => {
  const routed: LlmConfig = {
    baseUrl: "https://llm.example/v1beta",
    model: "gemini-3.1-flash-lite",
    fastModel: "gemma-4-31b-it",
    hardModel: "gemini-3.5-flash-lite",
    shortMaxChars: 450,
    apiKey: "k",
  };

  it("orders all four (tier x length) quadrants correctly", () => {
    expect(buildModelChain(routed, { hard: false, charCount: 450 })).toEqual([
      "gemma-4-31b-it",
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite",
    ]);
    expect(buildModelChain(routed, { hard: false, charCount: 451 })).toEqual([
      "gemini-3.1-flash-lite",
      "gemini-3.5-flash-lite",
      "gemma-4-31b-it",
    ]);
    expect(buildModelChain(routed, { hard: true, charCount: 100 })).toEqual([
      "gemini-3.5-flash-lite",
      "gemma-4-31b-it",
      "gemini-3.1-flash-lite",
    ]);
    expect(buildModelChain(routed, { hard: true, charCount: 600 })).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-3.1-flash-lite",
      "gemma-4-31b-it",
    ]);
  });

  it("handles partial and single-model configs without duplicates", () => {
    expect(
      buildModelChain(
        { baseUrl: routed.baseUrl, model: "gemini-3.1-flash-lite", apiKey: "k" },
        { hard: true, charCount: 50 },
      ),
    ).toEqual(["gemini-3.1-flash-lite"]);
    expect(
      buildModelChain(
        {
          baseUrl: routed.baseUrl,
          model: "gemini-3.1-flash-lite",
          fastModel: "gemini-3.1-flash-lite",
          hardModel: "gemini-3.5-flash-lite",
          apiKey: "k",
        },
        { hard: false, charCount: 50 },
      ),
    ).toEqual(["gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]);
  });
});

describe("resolveLlmConfig()", () => {
  it("defaults to official Gemini API + Flash Lite and supports GEMINI_API_KEY or LLM_API_KEY", () => {
    expect(resolveLlmConfig({ GEMINI_API_KEY: "k" })).toEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-3.1-flash-lite",
      apiKey: "k",
    });
    expect(resolveLlmConfig({ LLM_API_KEY: "legacy" })).toEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-3.1-flash-lite",
      apiKey: "legacy",
    });
  });

  it("honors overrides, strips trailing slashes and normalizes models/ prefix", () => {
    expect(
      resolveLlmConfig({
        GEMINI_API_KEY: "k",
        LLM_BASE_URL: "https://generativelanguage.googleapis.com/v1beta/",
        LLM_MODEL: "models/gemini-2.5-flash",
        LLM_FAST_MODEL: "models/gemma-4-31b-it",
        LLM_HARD_MODEL: "models/gemini-3.5-flash-lite",
        LLM_SHORT_MAX_CHARS: "450",
        DECISION_HARD_THRESHOLD: "0.7",
      }),
    ).toEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-2.5-flash",
      fastModel: "gemma-4-31b-it",
      hardModel: "gemini-3.5-flash-lite",
      shortMaxChars: 450,
      hardThreshold: 0.7,
      apiKey: "k",
    });
    expect(
      resolveLlmConfig({
        GEMINI_API_KEY: "k",
        LLM_SHORT_MAX_CHARS: "",
        DECISION_HARD_THRESHOLD: "invalid",
      }),
    ).toEqual({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      model: "gemini-3.1-flash-lite",
      apiKey: "k",
    });
  });
});

describe("D1 lifetimes and quotas", () => {
  it("rejects expired rows before cron and purges them idempotently", async () => {
    vi.mocked(verifyKey).mockResolvedValue(true);
    const uuid = await saveReply(env, server, { original: "gone", translation: "old" });
    await env.DB.prepare(
      "UPDATE reply_context SET expires_at = unixepoch() WHERE original='gone'",
    ).run();
    await saveReply(env, server, { original: "valid", translation: "new" });
    const response = await worker.fetch(
      post({
        type: 3,
        data: { custom_id: "open_reply:" + uuid },
      }),
      env,
      makeCtx().ctx,
    );
    expect(await response.text()).not.toContain("gone");
    await cleanup(env.DB);
    await cleanup(env.DB);
    expect(
      await env.DB.prepare("SELECT id FROM reply_context WHERE original='gone'").first(),
    ).toBeNull();
    expect(
      await env.DB.prepare("SELECT id FROM reply_context WHERE original='valid'").first(),
    ).toBeTruthy();
  });

  it("reserves atomically per guild, resetting at UTC midnight", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => reserveTranslation(env.DB, "11", 3)),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await reserveTranslation(env.DB, "22", 1)).toBe(true);
    await env.DB.prepare("UPDATE guild_usage SET day = day - 1 WHERE guild='11'").run();
    expect(await reserveTranslation(env.DB, "11", 1)).toBe(true);
    expect(await reserveTranslation(env.DB, "11", 1)).toBe(false);
  });
});

describe("delivery safeguards", () => {
  const cmd = {
    type: 2,
    member: { ...server.member, permissions: "66560" },
    app_permissions: "66560",
    channel: { id: "22", type: 0 },
    data: {
      type: 3,
      target_id: "100",
      resolved: {
        messages: {
          "100": {
            id: "100",
            channel_id: "22",
            content: "What?",
            type: 0,
            author: { id: "88" },
            timestamp: "2026-01-01T10:00:00Z",
          },
        },
      },
    },
  };
  const enabled = { ...env, CONTEXT_CHANNELS: "11:22", DISCORD_BOT_TOKEN: "bot-secret" };
  const broken = {
    prepare() {
      throw new Error("Offline");
    },
  } as unknown as D1Database;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetModelCooldowns();
    vi.mocked(verifyKey).mockResolvedValue(true);
    enabled.DB = env.DB;
  });

  async function deliver(body: unknown, override: Partial<Env>, failure = "") {
    const calls: string[] = [];
    let sent: any, translation: any;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      if (path.includes("/channels/")) {
        if (failure === "denied") return new Response(null, { status: 403 });
        return Response.json([
          { ...cmd.data.resolved.messages["100"], id: "99", content: "private history" },
        ]);
      }
      if (path.endsWith("/decisions")) {
        if (failure === "timeout") throw new DOMException("request timed out", "TimeoutError");
        return new Response("invalid JSON");
      }
      if (path.endsWith(":generateContent")) {
        translation = JSON.parse(String(init?.body));
        if (failure === "translation") return new Response(null, { status: 401 });
        return new Response(geminiBody("translated"), { status: 200 });
      }
      sent = JSON.parse(String(init?.body));
      return Response.json({});
    });
    const ctx = makeCtx();
    const res = await worker.fetch(post(body), { ...enabled, ...override }, ctx.ctx);
    expect(await res.json()).toMatchObject({ type: 5, data: { flags: 64 } });
    await ctx.settle();
    return { calls, sent, translation };
  }

  it.each(["denied", "timeout", "malformed"])(
    "falls back to the original alone on %s",
    async (failure) => {
      const { sent, translation, calls } = await deliver(cmd, {}, failure);
      expect(sent.content).toBe("translated");
      expect(translation.contents[0].parts[0].text).toBe("What?");
      expect(JSON.stringify(translation)).not.toContain("private history");
      expect(calls.filter((p) => p.endsWith("/decisions"))).toHaveLength(
        failure === "denied" ? 0 : 1,
      );
    },
  );

  it("still sends the translation without a broken button when reply storage fails", async () => {
    const { sent } = await deliver(cmd, { DB: broken, CONTEXT_CHANNELS: "" });
    expect(sent).toEqual({ content: "translated", allowed_mentions: { parse: [] } });
  });

  it("opens a blank modal when reading D1 fails", async () => {
    const res = await worker.fetch(
      post({ type: 3, data: { custom_id: "open_reply:key" } }),
      { ...env, DB: broken },
      makeCtx().ctx,
    );
    expect(await res.json()).toMatchObject({ type: 9, data: { custom_id: "replymodal" } });
  });

  it("stops before history or model calls on cooldown or unavailable strict quota", async () => {
    for (const overrides of [
      { USER_LIMIT: { limit: async () => ({ success: false }) } },
      { DB: broken, GUILD_DAILY_LIMIT: "5" },
    ]) {
      const { calls } = await deliver(cmd, overrides);
      expect(calls).toEqual(["/api/v10/webhooks/44/tok/messages/@original"]);
    }
  });

  it("never persists failed translations or retries authentication errors", async () => {
    const spy = vi.spyOn(env.DB, "prepare");
    const { calls, sent } = await deliver(cmd, { CONTEXT_CHANNELS: "" }, "translation");
    expect(sent.content).toContain("Translation failed");
    expect(calls.filter((path) => path.includes(":generateContent"))).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
  });

  it("respects a cleared context and never fetches history for modal submissions", async () => {
    const { calls, translation } = await deliver(
      {
        type: 5,
        data: {
          custom_id: "replymodal",
          components: [
            { component: { custom_id: "reply", value: "Thanks!" } },
            { component: { custom_id: "lang", value: "Chinese" } },
            { component: { custom_id: "ctx", value: "" } },
          ],
        },
      },
      { DB: broken },
    );
    expect(JSON.parse(translation.contents[0].parts[0].text).CONTEXT).toBe("");
    expect(calls).toEqual([
      "/v1beta/models/gemini-3.1-flash-lite:generateContent",
      "/api/v10/webhooks/44/tok/messages/@original",
    ]);
  });

  it("routes /translate, reply modal, and no-context messages via difficulty Decision and falls back on Decision failure", async () => {
    const routingEnv: Partial<Env> = {
      CONTEXT_CHANNELS: "",
      LLM_MODEL: "gemini-3.1-flash-lite",
      LLM_FAST_MODEL: "gemma-4-31b-it",
      LLM_HARD_MODEL: "gemini-3.5-flash-lite",
      DB: broken,
    };

    // 1) /translate with hard=true routes to gemini-3.5-flash-lite
    const calls1: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      calls1.push(path);
      if (path.endsWith("/decisions")) {
        return Response.json({ answers: { hard: { type: "noul", noul: 0.9 } } });
      }
      if (path.endsWith(":generateContent")) {
        return new Response(geminiBody("反讽译文"), { status: 200 });
      }
      return Response.json({});
    });
    const ctx1 = makeCtx();
    await worker.fetch(
      post({
        type: 2,
        data: {
          type: 1,
          options: [
            { name: "text", value: "Yeah, sure, totally great." },
            { name: "target", value: "Chinese" },
          ],
        },
      }),
      { ...enabled, ...routingEnv },
      ctx1.ctx,
    );
    await ctx1.settle();
    expect(calls1).toEqual([
      "/v1beta/decisions",
      "/v1beta/models/gemini-3.5-flash-lite:generateContent",
      "/api/v10/webhooks/44/tok/messages/@original",
    ]);

    // 2) Reply modal falls back cleanly to standard short (gemma-4-31b-it) when Decision fails, and never fetches Discord history
    const calls2: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      calls2.push(path);
      if (path.endsWith("/decisions")) return new Response("err", { status: 503 });
      if (path.endsWith(":generateContent")) {
        return new Response(geminiBody('{"target":"Chinese","text":"谢谢"}'), { status: 200 });
      }
      return Response.json({});
    });
    const ctx2 = makeCtx();
    await worker.fetch(
      post({
        type: 5,
        data: {
          custom_id: "replymodal",
          components: [
            { component: { custom_id: "reply", value: "Thanks!" } },
            { component: { custom_id: "lang", value: "Chinese" } },
            { component: { custom_id: "ctx", value: "Hi" } },
          ],
        },
      }),
      { ...enabled, ...routingEnv },
      ctx2.ctx,
    );
    await ctx2.settle();
    expect(calls2).toEqual([
      "/v1beta/decisions",
      "/v1beta/models/gemma-4-31b-it:generateContent",
      "/api/v10/webhooks/44/tok/messages/@original",
    ]);

    // 3) No-context right-click message uses difficulty-only Decision and routes hard to 3.5 Flash Lite
    const calls3: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      calls3.push(path);
      if (path.endsWith("/decisions")) {
        return Response.json({ answers: { hard: { type: "noul", noul: 0.82 } } });
      }
      if (path.endsWith(":generateContent")) {
        return new Response(geminiBody("精译结果"), { status: 200 });
      }
      return Response.json({});
    });
    const ctx3 = makeCtx();
    await worker.fetch(post(cmd), { ...enabled, ...routingEnv }, ctx3.ctx);
    await ctx3.settle();
    expect(calls3).toEqual([
      "/v1beta/decisions",
      "/v1beta/models/gemini-3.5-flash-lite:generateContent",
      "/api/v10/webhooks/44/tok/messages/@original",
    ]);

    // 4) When combined context Decision times out, do NOT call /decisions a second time; fall back to text-only + standard short
    const calls4: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      const path = new URL(String(url)).pathname;
      calls4.push(path);
      if (path.includes("/channels/")) {
        return Response.json([{ ...cmd.data.resolved.messages["100"], id: "99", content: "prev" }]);
      }
      if (path.endsWith("/decisions")) throw new DOMException("timed out", "TimeoutError");
      if (path.endsWith(":generateContent")) {
        return new Response(geminiBody("什么？"), { status: 200 });
      }
      return Response.json({});
    });
    const ctx4 = makeCtx();
    await worker.fetch(post(cmd), { ...enabled, ...routingEnv, CONTEXT_CHANNELS: "11:22" }, ctx4.ctx);
    await ctx4.settle();
    expect(calls4).toEqual([
      "/api/v10/channels/22/messages",
      "/v1beta/decisions",
      "/v1beta/models/gemma-4-31b-it:generateContent",
      "/api/v10/webhooks/44/tok/messages/@original",
    ]);
  });
});
