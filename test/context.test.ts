import { afterEach, describe, expect, it, vi } from "vitest";
import { buildConversation, protectText, selectedContext, type Message } from "../src/context";
import { combinations, selectEvidence } from "../src/decision";
import { collectHistory, isGuildInteraction } from "../src/discord";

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
});

it("round-trips links and Discord mentions without sending IDs or clobbering literal tokens", () => {
  const original = "[ref1] <@!12345> <#345> <@&456> [spec](https://example.org/xyz?q=1)";
  const protectedText = protectText(original);
  expect(protectedText.text).not.toMatch(/12345|345|456|example/);
  expect(protectedText.restore(protectedText.text)).toBe(original);
});
