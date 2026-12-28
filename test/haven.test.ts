import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import worker, { type Env } from "../src/index";
import { resetModelCooldowns } from "../src/translate";

let mf: Miniflare;
const SECRET = "test-haven-bridge-secret-123456";
let env: Env;
const ctx = {
  waitUntil: () => {},
  passThroughOnException: () => {},
} as unknown as ExecutionContext;

function makeReq(path: string, opts: { method?: string; token?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {};
  if (opts.token !== undefined) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`https://worker.example${path}`, {
    method: opts.method ?? (opts.body !== undefined ? "POST" : "GET"),
    headers,
    ...(opts.body !== undefined && { body: JSON.stringify(opts.body) }),
  });
}

function geminiOk(text: string) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 },
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

beforeAll(async () => {
  mf = new Miniflare({
    modules: true,
    script: "export default {}",
    compatibilityDate: "2026-06-12",
    d1Databases: ["DB"],
  });
  const db = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const file of ["migrations/0001_reply_context.sql", "migrations/0002_user_prefs.sql"]) {
    const migration = readFileSync(file, "utf8");
    for (const sql of migration.split(";")) if (sql.trim()) await db.prepare(sql).run();
  }
  env = {
    DISCORD_PUBLIC_KEY: "pub",
    DISCORD_APP_ID: "44",
    GEMINI_API_KEY: "test-gemini-key",
    REPLY_SECRET: "reply-sec",
    HAVEN_BRIDGE_SECRET: SECRET,
    PRIMARY_LANG: "Chinese",
    SECONDARY_LANG: "English",
    DB: db,
    USER_LIMIT: { limit: async () => ({ success: true }) },
    GUILD_DAILY_LIMIT: "100",
  };
});

afterAll(async () => {
  await mf.dispose();
});

beforeEach(async () => {
  resetModelCooldowns();
  vi.restoreAllMocks();
  await env.DB.prepare("DELETE FROM user_prefs").run();
  await env.DB.prepare("DELETE FROM guild_usage").run();
});

describe("Haven /haven/* bridge API", () => {
  it("fails closed with 503 when HAVEN_BRIDGE_SECRET is unset and 401 on wrong token", async () => {
    const res503 = await worker.fetch(
      makeReq("/haven/language?userId=123", { token: SECRET }),
      { ...env, HAVEN_BRIDGE_SECRET: "" },
      ctx,
    );
    expect(res503.status).toBe(503);

    const res401 = await worker.fetch(
      makeReq("/haven/language?userId=123", { token: "wrong-secret" }),
      env,
      ctx,
    );
    expect(res401.status).toBe(401);
  });

  it("supports onboarding, saving preferred language in shared D1, and reading it back", async () => {
    const onboardRes = await worker.fetch(
      makeReq("/haven/translate", {
        token: SECRET,
        body: { userId: "1137845934106099793", text: "Hello pond!" },
      }),
      env,
      ctx,
    );
    expect(onboardRes.status).toBe(200);
    const onboardJson = (await onboardRes.json()) as { needsOnboarding?: boolean; options?: unknown[] };
    expect(onboardJson.needsOnboarding).toBe(true);
    expect(Array.isArray(onboardJson.options)).toBe(true);

    const saveRes = await worker.fetch(
      makeReq("/haven/language", {
        token: SECRET,
        body: { userId: "1137845934106099793", lang: "Chinese" },
      }),
      env,
      ctx,
    );
    expect(saveRes.status).toBe(200);
    const saveJson = (await saveRes.json()) as { ok: boolean; lang: string; resolved: { primary: string; secondary: string } };
    expect(saveJson.ok).toBe(true);
    expect(saveJson.lang).toBe("Chinese");
    expect(saveJson.resolved).toEqual({ primary: "Chinese", secondary: "English" });

    const getRes = await worker.fetch(
      makeReq("/haven/language?userId=1137845934106099793", { token: SECRET }),
      env,
      ctx,
    );
    expect(getRes.status).toBe(200);
    const getJson = (await getRes.json()) as { lang: string };
    expect(getJson.lang).toBe("Chinese");
  });

  it("translates messages with context decision routing and preserves links", async () => {
    await worker.fetch(
      makeReq("/haven/language", {
        token: SECRET,
        body: { userId: "1137845934106099793", lang: "Chinese" },
      }),
      env,
      ctx,
    );

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith("/decisions")) {
        return new Response(
          JSON.stringify({
            answers: {
              useful: { type: "noul", noul: 0.9 },
              evidence: { type: "choice", choice: "m1", confidence: 0.9 },
              hard: { type: "noul", noul: 0.2 },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return geminiOk("看看这个 [ref1] 太棒了");
    });

    const res = await worker.fetch(
      makeReq("/haven/translate", {
        token: SECRET,
        body: {
          userId: "1137845934106099793",
          guildId: "1577637153989460028",
          text: "Check this out https://example.com/cat it slaps",
          speaker: "B",
          context: [{ id: "m1", speaker: "A", text: "Any cute cat pics?" }],
        },
      }),
      { ...env, LLM_HARD_MODEL: "gemini-3.5-flash-lite" },
      ctx,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { translation: string; target: string; contextKept: number };
    expect(data.translation).toBe("看看这个 https://example.com/cat 太棒了");
    expect(data.target).toBe("Chinese");
    expect(data.contextKept).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("translates reply and composer draft using user's secondary language by default", async () => {
    await worker.fetch(
      makeReq("/haven/language", {
        token: SECRET,
        body: { userId: "u2", lang: "Chinese" },
      }),
      env,
      ctx,
    );

    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("CONTEXT")) {
        return geminiOk(JSON.stringify({ target: "English", text: "Sounds good, see you tonight!" }));
      }
      return geminiOk("Good morning everyone!");
    });

    const replyRes = await worker.fetch(
      makeReq("/haven/reply", {
        token: SECRET,
        body: { userId: "u2", text: "好呀，今晚见！", context: "Wanna play tonight?" },
      }),
      env,
      ctx,
    );
    expect(replyRes.status).toBe(200);
    expect(((await replyRes.json()) as { translation: string }).translation).toBe(
      "Sounds good, see you tonight!",
    );

    const draftRes = await worker.fetch(
      makeReq("/haven/draft", {
        token: SECRET,
        body: { userId: "u2", text: "大家早安！" },
      }),
      env,
      ctx,
    );
    expect(draftRes.status).toBe(200);
    const draftJson = (await draftRes.json()) as { translation: string; target: string };
    expect(draftJson.target).toBe("English");
    expect(draftJson.translation).toBe("Good morning everyone!");
  });

  it("enforces per-user rate limit with HTTP 429", async () => {
    await worker.fetch(
      makeReq("/haven/language", {
        token: SECRET,
        body: { userId: "u3", lang: "Chinese" },
      }),
      env,
      ctx,
    );
    const res = await worker.fetch(
      makeReq("/haven/draft", {
        token: SECRET,
        body: { userId: "u3", text: "hello" },
      }),
      { ...env, USER_LIMIT: { limit: async () => ({ success: false }) } },
      ctx,
    );
    expect(res.status).toBe(429);
  });
});
