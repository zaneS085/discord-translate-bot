import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildConversation,
  extractMessagePayload,
  isTranslatableText,
  protectText,
  selectedContext,
  type Message,
} from "../src/context";
import {
  classifyDifficulty,
  combinations,
  decide,
  needsDifficultyRouting,
  selectDifficulty,
  selectEvidence,
} from "../src/decision";
import { collectHistory, fetchBatchMessages, isGuildInteraction } from "../src/discord";

const now = Date.parse("2026-01-01T10:00:00Z");
function msg(n: number, patch: Partial<Message> = {}): Message {
  return {
    id: String(n),
    channel_id: "22",
    timestamp: new Date(now + n * 1000).toISOString(),
    content: "Line " + n,
    type: 0,
    author: { id: String(800 + n) },
    ...patch,
  };
}
const target = msg(10, { type: 19, message_reference: { message_id: "1" } });
const interaction = {
  token: "tok",
  guild_id: "11",
  channel_id: "22",
  channel: { id: "22", type: 0 },
  member: { user: { id: "33" }, permissions: "66560" },
  app_permissions: "66560",
  authorizing_integration_owners: { "0": "11" },
};
const env = { CONTEXT_CHANNELS: "11:22", DISCORD_APP_ID: "44", DISCORD_BOT_TOKEN: "bot-secret" };
const signal = new AbortController().signal;
afterEach(() => vi.restoreAllMocks());

describe("candidate collection", () => {
  it("pins a direct reply outside the window, orders history and removes dangling links", () => {
    const rows = Array.from({ length: 8 }, (_, i) => msg(9 - i));
    rows.push(msg(1, { timestamp: new Date(now - 3600_000).toISOString() }));
    rows[0] = msg(9, { type: 19, message_reference: { message_id: "6" } });
    const chat = buildConversation("11", target, "Question", rows);
    expect(chat.candidates.map((c) => c.text)).toEqual([1, 5, 6, 7, 8, 9].map((n) => "Line " + n));
    expect(chat.current.reply_to).toBe("m1");
    expect(chat.candidates[5].reply_to).toBe("m3");
    const subset = selectedContext(chat.current, [chat.candidates[5]]);
    expect(subset.current).not.toHaveProperty("reply_to");
    expect(subset.context[0]).not.toHaveProperty("reply_to");
  });

  it("drops unrelated, late, edited, bot, empty and duplicate rows", () => {
    const edited = new Date(now + 12_000).toISOString();
    const rows = [
      msg(1, { guild_id: "other" }),
      msg(2, { channel_id: "33" }),
      msg(3, { edited_timestamp: edited }),
      msg(4, { author: { id: "123", bot: true } }),
      msg(5, { content: "" }),
      msg(6, { timestamp: new Date(now - 660_000).toISOString() }),
      msg(7, { type: 7 }),
      msg(8, { timestamp: edited }),
      msg(9),
      msg(9),
      msg(10),
      msg(11),
    ];
    expect(buildConversation("11", target, "T", rows).candidates).toEqual([
      { id: "m1", text: "Line 9", speaker: "A" },
    ]);
  });

  it("keeps Unicode code points intact and skips unsafe truncations", () => {
    const chars = "😀".repeat(239) + "。";
    const rows = [
      msg(1, { content: chars + "more" }),
      msg(2, { content: "a".repeat(500) }),
      msg(3, { content: "Hi <@1234>" }),
      msg(4, { content: "a. https://example.com/" + chars }),
      msg(5, { content: "https://example.org/123。文字" }),
    ];
    expect(buildConversation("11", target, "T", rows).candidates.map((c) => c.text)).toEqual([
      chars,
      "Hi [mention]",
      "[link]。文字",
    ]);
  });

  it("requires a matching guild installation, two sets of permissions and a channel allowlist", async () => {
    expect(
      isGuildInteraction({ ...interaction, authorizing_integration_owners: { "1": "33" } }),
    ).toBe(false);
    const http = vi.spyOn(globalThis, "fetch");
    for (const [i, config] of [
      [interaction, { ...env, CONTEXT_CHANNELS: "11:222,12:22" }],
      [{ ...interaction, app_permissions: "1024" }, env],
      [{ ...interaction, member: { ...interaction.member, permissions: "65536" } }, env],
      [{ ...interaction, channel: { id: "22", type: 1 } }, env],
      [interaction, { ...env, DISCORD_BOT_TOKEN: "" }],
    ] as const) {
      expect(await collectHistory(i, config, target, "T", signal)).toBeUndefined();
    }
    expect(http).not.toHaveBeenCalled();
  });

  it("checks both private thread memberships before reading", async () => {
    const http = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ id: "22", user_id: "33" }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const i = { ...interaction, channel: { id: "22", type: 12 } };
    expect(await collectHistory(i, env, target, "T", signal)).toBeUndefined();
    expect(http.mock.calls.map(([url]) => String(url).split("/").slice(-2).join("/"))).toEqual([
      "thread-members/33",
      "thread-members/44",
    ]);
  });

  it("never fetches a deleted or cross-channel parent", async () => {
    const http = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json([]));
    for (const t of [
      { ...target, referenced_message: null },
      { ...target, message_reference: { channel_id: "99", message_id: "1" } },
    ]) {
      expect((await collectHistory(interaction, env, t, "T", signal))?.candidates).toEqual([]);
    }
    expect(http).toHaveBeenCalledTimes(2);
  });

  it("resolves a missing parent once within the same thread", async () => {
    const http = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(msg(1)));
    const chat = await collectHistory(interaction, env, target, "T", signal);
    expect(chat?.current.reply_to).toBe("m1");
    expect(http.mock.calls[1][0]).toBe("https://discord.com/api/v10/channels/22/messages/1");
  });
});

describe("Decision contract", () => {
  const { candidates } = buildConversation(
    "11",
    target,
    "T",
    [1, 2, 3, 4, 5, 6].map((n) => msg(n)),
  );
  const options = combinations(candidates);
  const yes = { type: "noul", noul: 0.9 };
  const pair = { type: "choice", choice: "m1_m4", confidence: 0.9 };
  it("constructs exactly the empty, singleton and unordered two-item choices", () => {
    for (let n = 0; n <= 6; n++) {
      expect(combinations(candidates.slice(0, n)).size).toBe(1 + n + (n * (n - 1)) / 2);
    }
    expect(selectEvidence({ answers: { useful: yes, evidence: pair } }, options)).toEqual([
      candidates[0],
      candidates[3],
    ]);
  });
  it("never treats confidence in a no as yes, or uses unknown IDs or low scores", () => {
    for (const answers of [
      {},
      { useful: { type: "noul", noul: 0.01, confidence: 0.99 }, evidence: pair },
      { useful: yes, evidence: { ...pair, type: "refusal" } },
      { useful: yes, evidence: { ...pair, confidence: 0.49 } },
      { useful: yes, evidence: { ...pair, confidence: NaN } },
      ...["m4_m1", "m1_m2_m3", "m7", "empty", "toString"].map((choice) => ({
        useful: yes,
        evidence: { ...pair, choice },
      })),
    ])
      expect(selectEvidence({ answers }, options)).toEqual([]);
  });
  it("evaluates two-tier hard difficulty with noul threshold and rejects invalid answers", () => {
    expect(selectDifficulty({ answers: { hard: { type: "noul", noul: 0.72 } } })).toEqual({
      hard: true,
      hardScore: 0.72,
    });
    expect(selectDifficulty({ answers: { hard: { type: "noul", noul: 0.64 } } })).toEqual({
      hard: false,
      hardScore: 0.64,
    });
    expect(selectDifficulty({ answers: { hard: { type: "noul", noul: 0.72 } } }, 0.8)).toEqual({
      hard: false,
      hardScore: 0.72,
    });
    for (const answers of [
      {},
      { hard: { type: "noul", noul: 0.05, confidence: 0.99 } },
      { hard: { type: "choice", choice: "hard", confidence: 0.99 } },
      { hard: { type: "noul", noul: NaN } },
      { hard: { type: "noul", noul: 1.5 } },
    ]) {
      expect(selectDifficulty({ answers }).hard).toBe(false);
    }
  });
  it("only enables difficulty routing when a distinct hardModel is configured", () => {
    const base = { baseUrl: "https://llm.example/v1beta", model: "gemini-3.1-flash-lite", apiKey: "k" };
    expect(needsDifficultyRouting(base)).toBe(false);
    expect(needsDifficultyRouting({ ...base, hardModel: "gemini-3.1-flash-lite" })).toBe(false);
    expect(needsDifficultyRouting({ ...base, hardModel: "gemini-3.5-flash-lite" })).toBe(true);
  });
  it("bundles hard question into decide() using the fixed Decision key and clips long text in classifyDifficulty()", async () => {
    const payloads: any[] = [];
    const seenKeys: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body)));
      seenKeys.push(String((init?.headers as Record<string, string>)["x-goog-api-key"]));
      return Response.json({
        answers: {
          useful: yes,
          evidence: pair,
          hard: { type: "noul", noul: 0.88 },
        },
      });
    });
    const conv = buildConversation("11", target, "Great. Just great.", [1, 2, 3, 4].map((n) => msg(n)));
    const langs = { primary: "Chinese", secondary: "English" };
    const single = { baseUrl: "https://llm.example/v1beta", model: "gemini-3.1-flash-lite", apiKey: "dec-k" };
    const routed = {
      ...single,
      hardModel: "gemini-3.5-flash-lite",
      apiKeys: ["k1", "k2", "k3"],
    };

    const r1 = await decide(conv, langs, single, signal);
    expect(r1.hard).toBe(false);
    expect(payloads[0].questions).not.toHaveProperty("hard");

    const r2 = await decide(conv, langs, routed, signal);
    expect(r2.hard).toBe(true);
    expect(r2.hardScore).toBe(0.88);
    expect(r2.evidence.map((c) => c.id)).toEqual(["m1", "m4"]);
    expect(payloads[1].questions.hard.type).toBe("noul");

    const diff = await classifyDifficulty(
      { text: "😀".repeat(1600), context: "测".repeat(600), direction: "Translate to English." },
      routed,
      signal,
    );
    expect(diff).toEqual({ hard: true, hardScore: 0.88 });
    expect(Object.keys(payloads[2].questions)).toEqual(["hard"]);
    const parsedInput = JSON.parse(payloads[2].input);
    expect(Array.from(parsedInput.current.text)).toHaveLength(1500);
    expect(Array.from(parsedInput.context)).toHaveLength(480);
    // Decision never load-balances across translation keys.
    expect(seenKeys).toEqual(["dec-k", "dec-k", "dec-k"]);
  });
});

it("round-trips links and Discord mentions without sending IDs or clobbering literal tokens", () => {
  const original = "[ref1] <@!12345> <#345> <@&456> [spec](https://example.org/xyz?q=1)";
  const protectedText = protectText(original);
  expect(protectedText.text).not.toMatch(/12345|345|456|example/);
  expect(protectedText.restore(protectedText.text)).toBe(original);
});

describe("extractMessagePayload, isTranslatableText and fetchBatchMessages", () => {
  it("extracts forwarded snapshots, embeds fallback, and only safe Discord CDN images under 4MB", () => {
    const forwarded = msg(20, {
      content: "",
      message_snapshots: [
        {
          message: {
            content: "Forwarded meme caption",
            attachments: [
              {
                url: "https://cdn.discordapp.com/attachments/1/2/meme.png",
                content_type: "image/png",
                size: 50_000,
              },
              {
                url: "https://evil.example/ssrf.png",
                content_type: "image/png",
                size: 1000,
              },
              {
                url: "https://media.discordapp.net/attachments/1/2/huge.jpg",
                content_type: "image/jpeg",
                size: 5 * 1024 * 1024,
              },
            ],
          },
        },
      ],
    });
    expect(extractMessagePayload(forwarded)).toEqual({
      text: "Forwarded meme caption",
      images: [
        {
          url: "https://cdn.discordapp.com/attachments/1/2/meme.png",
          mimeType: "image/png",
          size: 50_000,
        },
      ],
    });

    const embedOnly = msg(21, {
      content: "",
      embeds: [{ title: "Patch Notes", description: "Fixed crash" }],
    });
    expect(extractMessagePayload(embedOnly)).toEqual({
      text: "Patch Notes\nFixed crash",
      images: [],
    });
  });

  it("filters pure emoji/URL/mention noise while keeping short slang like hhhhh and fr", () => {
    expect(isTranslatableText("😂😂😂")).toBe(false);
    expect(isTranslatableText("https://example.com <@123> <:pepe:999> 12345")).toBe(false);
    expect(isTranslatableText("hhhhh")).toBe(true);
    expect(isTranslatableText("fr")).toBe(true);
    expect(isTranslatableText("草")).toBe(true);
  });

  it("fetches chronological batch messages for recent, after, and selectedIds with permission checks", async () => {
    // Denied without permissions
    expect(
      await fetchBatchMessages(
        { ...interaction, app_permissions: "1024" },
        env,
        { limit: 5 },
        signal,
      ),
    ).toBeNull();

    // Filters bots & emoji-only messages, returns closest 2 after anchor
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json([
        msg(14, { content: "Fourth" }),
        msg(13, { content: "😂😂" }),
        msg(12, { content: "Bot msg", author: { id: "b1", bot: true } }),
        msg(11, { content: "First after" }),
      ]),
    );
    const afterRows = await fetchBatchMessages(
      interaction,
      env,
      { after: "10", limit: 2 },
      signal,
    );
    expect(afterRows?.map((r) => [r.id, r.text])).toEqual([
      ["11", "First after"],
      ["14", "Fourth"],
    ]);

    // Supports selectedIds for /pick
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json([msg(23, { content: "C" }), msg(22, { content: "B" }), msg(21, { content: "A" })]),
    );
    const picked = await fetchBatchMessages(
      interaction,
      env,
      { before: "24", limit: 2, selectedIds: new Set(["21", "23"]) },
      signal,
    );
    expect(picked?.map((r) => r.id)).toEqual(["21", "23"]);
  });
});
