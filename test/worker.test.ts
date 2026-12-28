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
    for (const file of ["migrations/0001_reply_context.sql", "migrations/0002_user_prefs.sql"]) {
      for (const sql of readFileSync(file, "utf8").split(";")) {
        if (sql.trim()) await db.prepare(sql).run();
      }
    }
    expect((await invoke(1, {}, true)).status).toBe(401);
    expect(await (await invoke(1, {})).json()).toEqual({ type: 1 });

    // First-time user is forced to pick a preferred language before any Discord history or LLM call.
    const firstAck = await invoke(2, {
      type: 3,
      target_id: "106",
      resolved: { messages: { "106": messages[6] } },
    });
    expect(await firstAck.json()).toEqual({ type: 5, data: { flags: 64 } });
    await expect.poll(() => sent, { timeout: 5000 }).toBeDefined();
    expect(sent.components[0].components[0].custom_id).toBe("pick_lang");
    expect(calls).toEqual(["/api/v10/webhooks/44/tok/messages/@original"]);
    expect(await db.prepare("SELECT used FROM guild_usage").first("used")).toBeNull();

    // User picks Chinese from the select menu -> saved to D1 user_prefs.
    sent = undefined;
    calls.length = 0;
    const pickAck = await invoke(3, { custom_id: "pick_lang", values: ["Chinese"] });
    expect(await pickAck.json()).toEqual({ type: 6 });
    await expect.poll(() => sent, { timeout: 5000 }).toBeDefined();
    expect(
      await db.prepare("SELECT primary_lang FROM user_prefs WHERE user_id='33'").first("primary_lang"),
    ).toBe("Chinese");

    // Subsequent Translate runs history + Decision + translation + D1 reply save.
    sent = undefined;
    calls.length = 0;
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

it("load-balances translations across multiple API keys with two-tier routing while keeping Decision on a fixed key", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const script = buildSync({
    entryPoints: ["src/index.ts"],
    write: false,
    bundle: true,
    format: "esm",
    platform: "browser",
  }).outputFiles[0].text;
  const decisions: { key: string; body: any }[] = [];
  const attempts: { path: string; key: string }[] = [];
  let sent: any;
  let nextHard = 0.2;
  let rateLimitKeyA: "none" | "35-only" | "all" = "none";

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
      GEMINI_DECISION_API_KEY: "decision-fixed-key",
      GEMINI_API_KEYS: "key-a,key-b",
      LLM_MODEL: "gemini-3.1-flash-lite",
      LLM_HARD_MODEL: "gemini-3.5-flash-lite",
      DECISION_HARD_THRESHOLD: "0.65",
      PRIMARY_LANG: "Chinese",
      REPLY_SECRET: "test-secret",
      GUILD_DAILY_LIMIT: "10",
      CONTEXT_CHANNELS: "11:22",
    },
    outboundService: async (req: LocalRequest) => {
      const url = new URL(req.url);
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
        decisions.push({
          key: req.headers.get("x-goog-api-key") ?? "",
          body: await req.json(),
        });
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
        const key = req.headers.get("x-goog-api-key") ?? "";
        attempts.push({ path: url.pathname, key });
        if (key === "key-a") {
          if (rateLimitKeyA === "all") return new LocalResponse("quota", { status: 429 });
          if (rateLimitKeyA === "35-only" && url.pathname.includes("gemini-3.5-flash-lite")) {
            return new LocalResponse("quota", { status: 429 });
          }
        }
        return LocalResponse.json({
          candidates: [
            {
              content: { parts: [{ text: "好译文" }] },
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
    for (const file of ["migrations/0001_reply_context.sql", "migrations/0002_user_prefs.sql"]) {
      for (const sql of readFileSync(file, "utf8").split(";")) {
        if (sql.trim()) await db.prepare(sql).run();
      }
    }
    await db
      .prepare("INSERT INTO user_prefs (user_id, primary_lang, updated_at) VALUES ('33', 'Chinese', unixepoch())")
      .run();

    // 1) Two normal calls stay sticky on key-a without touching key-b
    nextHard = 0.2;
    expect((await invoke("101", "Okay.")).content).toBe("好译文");
    expect((await invoke("102", "Sure.")).content).toBe("好译文");
    expect(attempts).toEqual([
      { path: "/v1beta/models/gemini-3.1-flash-lite:generateContent", key: "key-a" },
      { path: "/v1beta/models/gemini-3.1-flash-lite:generateContent", key: "key-a" },
    ]);

    // 2) Hard call hits 429 on (key-a, 3.5) -> tries (key-a, 3.1) on the SAME key first!
    attempts.length = 0;
    nextHard = 0.91;
    rateLimitKeyA = "35-only";
    await invoke("103", "Great. Just great.");
    expect(attempts).toEqual([
      { path: "/v1beta/models/gemini-3.5-flash-lite:generateContent", key: "key-a" },
      { path: "/v1beta/models/gemini-3.1-flash-lite:generateContent", key: "key-a" },
    ]);

    // 3) Once both models on key-a are limited -> spills over to key-b!
    attempts.length = 0;
    rateLimitKeyA = "all";
    await invoke("104", "Another sarcastic remark.");
    expect(attempts).toEqual([
      { path: "/v1beta/models/gemini-3.1-flash-lite:generateContent", key: "key-a" },
      { path: "/v1beta/models/gemini-3.5-flash-lite:generateContent", key: "key-b" },
    ]);

    // Decision always stayed on the single fixed key without load balancing.
    expect(decisions).toHaveLength(4);
    expect(decisions.every((d) => d.key === "decision-fixed-key")).toBe(true);
    expect(Object.keys(decisions[0].body.questions).sort()).toEqual(["evidence", "hard", "useful"]);
  } finally {
    await mf.dispose();
  }
}, 15000);

it("supports /pick multi-select batch translation and 💡 Explain inside the real Miniflare Worker", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const script = buildSync({
    entryPoints: ["src/index.ts"],
    write: false,
    bundle: true,
    format: "esm",
    platform: "browser",
  }).outputFiles[0].text;
  let sent: any;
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
      LLM_HARD_MODEL: "gemini-3.5-flash-lite",
      PRIMARY_LANG: "Chinese",
      REPLY_SECRET: "test-secret",
      GUILD_DAILY_LIMIT: "10",
    },
    outboundService: async (req: LocalRequest) => {
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname.includes("/channels/22/messages")) {
        return LocalResponse.json([
          {
            id: "302",
            channel_id: "22",
            type: 19,
            content: "fr lmaooo",
            timestamp: new Date(1700000002000).toISOString(),
            author: { id: "u2", global_name: "Carlos" },
            message_reference: { message_id: "301" },
          },
          {
            id: "301",
            channel_id: "22",
            type: 0,
            content: "wait really?",
            timestamp: new Date(1700000001000).toISOString(),
            author: { id: "u1", username: "Alice" },
          },
        ]);
      }
      if (url.pathname.endsWith(":generateContent")) {
        return LocalResponse.json({
          candidates: [
            {
              content: { parts: [{ text: '{"1":"等等真的吗？","2":"真的笑死"}' }] },
              finishReason: "STOP",
            },
          ],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 15 },
        });
      }
      if (req.method === "PATCH") {
        sent = await req.json();
        return LocalResponse.json({});
      }
      return new LocalResponse(null, { status: 403 });
    },
  });

  const invoke = async (type: number, data: unknown) => {
    sent = undefined;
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
      body,
      headers: { "X-Signature-Ed25519": signature, "X-Signature-Timestamp": ts },
    });
  };

  try {
    const db = await mf.getD1Database("DB");
    for (const file of ["migrations/0001_reply_context.sql", "migrations/0002_user_prefs.sql"]) {
      for (const sql of readFileSync(file, "utf8").split(";")) {
        if (sql.trim()) await db.prepare(sql).run();
      }
    }
    await db
      .prepare("INSERT INTO user_prefs (user_id, primary_lang, updated_at) VALUES ('33', 'Chinese', unixepoch())")
      .run();

    // /pick opens multi-select menu
    expect((await invoke(2, { type: 1, name: "pick" })).status).toBe(200);
    await expect.poll(() => sent, { timeout: 5000 }).toBeDefined();
    expect(sent.components[0].components[0].custom_id).toBe("pick_msgs");
    expect(sent.components[0].components[0].max_values).toBe(2);

    // Selecting both messages translates them in 1 batch call and updates in place
    const pickRes = await invoke(3, { custom_id: "pick_msgs", values: ["301", "302"] });
    expect(await pickRes.json()).toEqual({ type: 6 });
    await expect.poll(() => sent, { timeout: 5000 }).toBeDefined();
    expect(sent.content).toContain("**Alice**: 等等真的吗？");
    expect(sent.content).toContain("**Carlos** *(↩ Alice)*: 真的笑死");
    expect(await db.prepare("SELECT used FROM guild_usage").first("used")).toBe(1);
  } finally {
    await mf.dispose();
  }
}, 15000);
