import { readFileSync } from "node:fs";
import { generateKeyPairSync, sign } from "node:crypto";
import { buildSync } from "esbuild";
import { Miniflare, Request as LocalRequest, Response as LocalResponse } from "miniflare";
import { expect, it } from "vitest";

// Run actual Worker code and bindings. All traffic outside the Worker is intercepted.
it("verifies signed commands, selects two messages and restores the original via D1", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const script = buildSync({
    entryPoints: ["src/index.ts"],
    write: false,
    bundle: true,
    format: "esm",
    platform: "browser",
  }).outputFiles[0].text;
  const messages = [
    "Two items to review: #1 label color, #2 bottle weight.",
    "Does the call start at four?",
    "Yes, same link as usual.",
    "Any changes to #1?",
    "I sent the calendar invite.",
    "Thanks, I’ll join on time.",
    "Can you make it lighter?",
  ].map((content, n) => ({
    id: String(100 + n),
    channel_id: "22",
    content,
    timestamp: new Date(1700000000000 + n * 1000).toISOString(),
    author: { id: n === 3 ? "author0" : "author" + n },
    type: n === 3 || n === 6 ? 19 : 0,
    message_reference:
      n === 3 ? { message_id: "100" } : n === 6 ? { message_id: "103" } : undefined,
  }));
  const calls: string[] = [];
  let decision: any, translation: any, sent: any;
  const mf = new Miniflare({
    script,
    modules: true,
    compatibilityDate: "2026-06-12",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"],
    ratelimits: { USER_LIMIT: { simple: { limit: 3, period: 10 } } },
    bindings: {
      DISCORD_PUBLIC_KEY: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString(
        "hex",
      ),
      DISCORD_APP_ID: "44",
      DISCORD_BOT_TOKEN: "bot-secret",
      GEMINI_API_KEY: "ai-secret",
      PRIMARY_LANG: "Chinese",
      REPLY_SECRET: "test-secret",
      GUILD_DAILY_LIMIT: "5",
      CONTEXT_CHANNELS: "11:22",
    },
    outboundService: async (req: LocalRequest) => {
      const url = new URL(req.url);
      calls.push(url.pathname + url.search);
      if (req.method === "GET" && req.headers.get("Authorization") === "Bot bot-secret") {
        return LocalResponse.json(messages.slice(0, 6).reverse());
      }
      if (url.pathname.endsWith("/decisions") && req.headers.get("x-goog-api-key") === "ai-secret") {
        decision = await req.json();
        return LocalResponse.json({
          answers: {
            useful: { type: "noul", noul: 0.94 },
            evidence: { type: "choice", choice: "m1_m4", confidence: 0.86 },
          },
          usage: { total_input_tokens: 180, total_output_tokens: 0 },
        });
      }
      if (
        url.pathname.endsWith(":generateContent") &&
        req.headers.get("x-goog-api-key") === "ai-secret"
      ) {
        translation = await req.json();
        return LocalResponse.json({
          candidates: [
            { content: { parts: [{ text: "能把颜色调浅一点吗？" }] }, finishReason: "STOP" },
          ],
          usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 12 },
        });
      }
      if (req.method === "PATCH") {
        sent = await req.json();
        return LocalResponse.json({});
      }
      return new LocalResponse(null, { status: 403 });
    },
  });
  const invoke = async (type: number, data: unknown, tamper = false) => {
    const body = JSON.stringify({
      type,
      data,
      guild_id: "11",
      channel_id: "22",
      token: "tok",
      channel: { id: "22", type: 0 },
      member: { user: { id: "33" }, permissions: "66560" },
      app_permissions: "66560",
      authorizing_integration_owners: { "0": "11" },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = sign(null, Buffer.from(ts + body), privateKey).toString("hex");
    return mf.dispatchFetch("https://bot.example/", {
      method: "POST",
      body: tamper ? body + " " : body,
      headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": ts },
    });
  };
  try {
    const db = await mf.getD1Database("DB");
    for (const sql of readFileSync("migrations/0001_reply_context.sql", "utf8").split(";")) {
      if (sql.trim()) await db.prepare(sql).run();
    }
    expect((await invoke(1, {}, true)).status).toBe(401);
    expect(await (await invoke(1, {})).json()).toEqual({ type: 1 });
    const ack = await invoke(2, {
      type: 3,
      target_id: "106",
      resolved: { messages: { "106": messages[6] } },
    });
    expect(await ack.json()).toEqual({ type: 5, data: { flags: 64 } });
    await expect.poll(() => sent, { timeout: 5000 }).toBeDefined();
    expect(calls).toEqual([
      "/api/v10/channels/22/messages?before=106&limit=8",
      "/v1beta/decisions",
      "/v1beta/models/gemini-3.1-flash-lite:generateContent",
      "/api/v10/webhooks/44/tok/messages/@original",
    ]);
    expect(decision.model).toBe("gemini-decision-2");
    expect(Object.keys(decision.questions.evidence.criteria)).toHaveLength(22);
    const decisionInput = JSON.parse(decision.input);
    expect(decisionInput.candidates).toHaveLength(6);
    expect(JSON.stringify(decision)).not.toContain("author0");
    expect(JSON.parse(translation.contents[0].parts[0].text)).toEqual({
      current: decisionInput.current,
      context: [decisionInput.candidates[0], decisionInput.candidates[3]],
    });
    expect(JSON.stringify(translation)).not.toContain("calendar");
    expect(sent.content).toBe("能把颜色调浅一点吗？");
    const modal = await invoke(3, { custom_id: sent.components[0].components[0].custom_id });
    expect(await modal.text()).toContain("Can you make it lighter?");
    expect(await db.prepare("SELECT used FROM guild_usage").first("used")).toBe(1);
    expect(await db.prepare("SELECT original FROM reply_context").first("original")).toBe(
      messages[6].content,
    );
    expect(calls).toHaveLength(4);
  } finally {
    await mf.dispose();
  }
}, 15000);

it("routes two-tier difficulty across Gemma 4 31B, Gemini 3.1 Flash Lite and Gemini 3.5 Flash Lite with 429 failover", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const script = buildSync({
    entryPoints: ["src/index.ts"],
    write: false,
    bundle: true,
    format: "esm",
    platform: "browser",
  }).outputFiles[0].text;
  const calls: string[] = [];
  const decisions: any[] = [];
  const bodies: { path: string; body: any }[] = [];
  let sent: any;
  let nextHard = 0.2;
  let rateLimitHard = false;

  const mf = new Miniflare({
    script,
    modules: true,
    compatibilityDate: "2026-06-12",
    compatibilityFlags: ["nodejs_compat"],
    d1Databases: ["DB"],
    ratelimits: { USER_LIMIT: { simple: { limit: 10, period: 10 } } },
    bindings: {
      DISCORD_PUBLIC_KEY: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString(
        "hex",
      ),
      DISCORD_APP_ID: "44",
      DISCORD_BOT_TOKEN: "bot-secret",
      GEMINI_API_KEY: "ai-secret",
      LLM_MODEL: "gemini-3.1-flash-lite",
      LLM_FAST_MODEL: "gemma-4-31b-it",
      LLM_HARD_MODEL: "gemini-3.5-flash-lite",
      LLM_SHORT_MAX_CHARS: "50",
      DECISION_HARD_THRESHOLD: "0.65",
      PRIMARY_LANG: "Chinese",
      REPLY_SECRET: "test-secret",
      GUILD_DAILY_LIMIT: "10",
      CONTEXT_CHANNELS: "11:22",
    },
    outboundService: async (req: LocalRequest) => {
      const url = new URL(req.url);
      calls.push(url.pathname);
      if (req.method === "GET") {
        return LocalResponse.json([
          {
            id: "100",
            channel_id: "22",
            content: "We missed the train.",
            timestamp: new Date(1700000000000).toISOString(),
            author: { id: "a1" },
            type: 0,
          },
        ]);
      }
      if (url.pathname.endsWith("/decisions")) {
        decisions.push(await req.json());
        return LocalResponse.json({
          answers: {
            useful: { type: "noul", noul: 0.9 },
            evidence: { type: "choice", choice: "m1", confidence: 0.9 },
            hard: { type: "noul", noul: nextHard },
          },
          usage: { total_input_tokens: 90, total_output_tokens: 0 },
        });
      }
      if (url.pathname.endsWith(":generateContent")) {
        const body = await req.json();
        bodies.push({ path: url.pathname, body });
        if (rateLimitHard && url.pathname.includes("gemini-3.5-flash-lite")) {
          return new LocalResponse("quota", { status: 429 });
        }
        return LocalResponse.json({
          candidates: [
            {
              content: { parts: [{ text: "<think>brief</think>\n好译文" }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 6 },
        });
      }
      if (req.method === "PATCH") {
        sent = await req.json();
        return LocalResponse.json({});
      }
      return new LocalResponse(null, { status: 403 });
    },
  });

  const invoke = async (id: string, content: string) => {
    sent = undefined;
    const body = JSON.stringify({
      type: 2,
      guild_id: "11",
      channel_id: "22",
      token: "tok",
      channel: { id: "22", type: 0 },
      member: { user: { id: "33" }, permissions: "66560" },
      app_permissions: "66560",
      authorizing_integration_owners: { "0": "11" },
      data: {
        type: 3,
        target_id: id,
        resolved: {
          messages: {
            [id]: {
              id,
              channel_id: "22",
              content,
              timestamp: new Date(1700000005000).toISOString(),
              author: { id: "a2" },
              type: 0,
            },
          },
        },
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = sign(null, Buffer.from(ts + body), privateKey).toString("hex");
    const res = await mf.dispatchFetch("https://bot.example/", {
      method: "POST",
      body,
      headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": ts },
    });
    expect(res.status).toBe(200);
    await expect.poll(() => sent, { timeout: 5000 }).toBeDefined();
    return sent;
  };

  try {
    const db = await mf.getD1Database("DB");
    for (const sql of readFileSync("migrations/0001_reply_context.sql", "utf8").split(";")) {
      if (sql.trim()) await db.prepare(sql).run();
    }

    // 1) Standard + short -> single bundled Decision (useful+evidence+hard) -> Gemma 4 31B with MINIMAL thinking
    nextHard = 0.2;
    const out1 = await invoke("101", "Okay.");
    expect(out1.content).toBe("好译文");
    expect(Object.keys(decisions[0].questions).sort()).toEqual(["evidence", "hard", "useful"]);
    expect(bodies[0].path).toBe("/v1beta/models/gemma-4-31b-it:generateContent");
    expect(bodies[0].body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "MINIMAL" });

    // 2) Hard + short + 3.5 rate-limited -> 3.5 (429) fails over immediately to Gemma 4 31B
    calls.length = 0;
    bodies.length = 0;
    nextHard = 0.91;
    rateLimitHard = true;
    await invoke("102", "Great. Just great.");
    expect(bodies.map((b) => b.path)).toEqual([
      "/v1beta/models/gemini-3.5-flash-lite:generateContent",
      "/v1beta/models/gemma-4-31b-it:generateContent",
    ]);

    // 3) Hard + long (>50 chars) while 3.5 is cooling -> skips 3.5 directly to 3.1 Flash Lite (250K TPM)
    bodies.length = 0;
    await invoke("103", "A".repeat(60));
    expect(bodies.map((b) => b.path)).toEqual([
      "/v1beta/models/gemini-3.1-flash-lite:generateContent",
    ]);
    expect(bodies[0].body.generationConfig.thinkingConfig).toBeUndefined();
  } finally {
    await mf.dispose();
  }
}, 15000);
