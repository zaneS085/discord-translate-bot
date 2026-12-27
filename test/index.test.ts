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
  LLM_API_KEY: "key",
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
  baseUrl: "https://llm.example/v1",
  model: "test-model",
  apiKey: "key",
};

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
    // No text → follow-up PATCH carries the no-text notice, no OpenRouter call.
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain("/webhooks/44/tok/messages/@original");
    expect(JSON.parse((init as RequestInit).body as string).content).toContain(
      "No text to translate",
    );
  });

  it("stores the original in D1; the result is translation-only + a keyed button", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: "สวัสดี" } }] }), {
        status: 200,
      }),
    );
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
      if (url.includes("/chat/completions")) {
        return new Response(JSON.stringify({ choices: [{ message: { content: long } }] }), {
          status: 200,
        });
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
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: "你好呀" } }] }), {
        status: 200,
      }),
    );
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
    expect(llm.messages[0].content).not.toContain("你好");
    expect(llm.messages[0].content).toContain("Detect the CONTEXT language precisely");
    expect(JSON.parse(llm.messages[1].content)).toEqual({ reply: "สวัสดีครับ", CONTEXT: "你好" });
    const patch = JSON.parse((fetchMock.mock.calls.at(-1)![1] as RequestInit).body as string);
    expect(patch.content).toBe("你好呀"); // non-JSON mock falls back to raw text
  });
});

describe("translate()", () => {
  beforeEach(() => vi.restoreAllMocks());

  function mockOpenRouter() {
    return vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        new Response(JSON.stringify({ choices: [{ message: { content: "  out  " } }] }), {
          status: 200,
        }),
      );
  }

  it("translateAuto builds a primary/secondary detect instruction", async () => {
    const m = mockOpenRouter();
    const out = await translateAuto("hello", langs, cfg);
    expect(out).toBe("out");
    const [url, init] = m.mock.calls[0];
    expect(String(url)).toBe("https://llm.example/v1/chat/completions");
    const sent = JSON.parse((init as RequestInit).body as string);
    expect(sent.model).toBe("test-model");
    expect(sent.messages[0].content).toContain("into Thai");
    expect(sent.messages[0].content).toContain("source language is Thai");
    expect(sent.messages[1].content).toBe("hello");
  });

  it("translateAuto honors a custom language pair", async () => {
    const m = mockOpenRouter();
    await translateAuto("hola", { primary: "Spanish", secondary: "English" }, cfg);
    const sent = JSON.parse((m.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.messages[0].content).toContain("source language is Spanish");
    expect(sent.messages[0].content).toContain("into Spanish");
  });

  it("translateTo uses an explicit target instruction", async () => {
    const m = mockOpenRouter();
    await translateTo("สวัสดี", "English", cfg);
    const sent = JSON.parse((m.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.messages[0].content).toContain("into English");
    expect(sent.messages[0].content).not.toContain("detect the source language");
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
    const m = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ choices: [{ message: { content: "x" } }] }), {
        status: 200,
      }),
    );
    await translateReply("ตอบกลับ", "你好", "Chinese", cfg);
    const sent = JSON.parse((m.mock.calls[0][1] as RequestInit).body as string);
    expect(sent.messages[0].content).toContain('"Chinese"');
    expect(JSON.parse(sent.messages[1].content)).toEqual({ reply: "ตอบกลับ", CONTEXT: "你好" });
  });

  it("translateReply extracts .text from fenced JSON output", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: '```json\n{"target":"Chinese","text":"你好呀"}\n```' } }],
        }),
        { status: 200 },
      ),
    );
    expect(await translateReply("ตอบ", "你好", "", cfg)).toBe("你好呀");
  });
});

describe("resolveLlmConfig()", () => {
  it("defaults to OpenRouter + Gemini Flash Lite", () => {
    expect(resolveLlmConfig({ LLM_API_KEY: "k" })).toEqual({
      baseUrl: "https://openrouter.ai/api/v1",
      model: "google/gemini-3.1-flash-lite",
      provider: { data_collection: "deny" },
      apiKey: "k",
    });
  });

  it("honors overrides and strips a trailing slash from the base URL", () => {
    expect(
      resolveLlmConfig({
        LLM_API_KEY: "k",
        LLM_BASE_URL: "https://api.groq.com/openai/v1/",
        LLM_MODEL: "llama-3.3-70b",
      }),
    ).toEqual({
      baseUrl: "https://api.groq.com/openai/v1",
      model: "llama-3.3-70b",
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
      if (path.endsWith("/chat/completions")) {
        translation = JSON.parse(String(init?.body));
        if (failure === "translation") return new Response(null, { status: 401 });
        return Response.json({ choices: [{ message: { content: "translated" } }] });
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
      expect(translation.messages[1].content).toBe("What?");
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
    expect(calls.filter((path) => path.includes("completions"))).toHaveLength(1);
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
    expect(JSON.parse(translation.messages[1].content).CONTEXT).toBe("");
    expect(calls).toEqual([
      "/api/v1/chat/completions",
      "/api/v10/webhooks/44/tok/messages/@original",
    ]);
  });
});
