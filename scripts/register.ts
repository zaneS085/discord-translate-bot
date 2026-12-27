import { existsSync, readFileSync } from "node:fs";

// Load .dev.vars (KEY=value lines) into process.env if present.
if (existsSync(".dev.vars")) {
  for (const line of readFileSync(".dev.vars", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
  }
}

const APP_ID = process.env.DISCORD_APP_ID;
const TOKEN = process.env.DISCORD_BOT_TOKEN;
if (!APP_ID || !TOKEN) {
  console.error("Set DISCORD_APP_ID and DISCORD_BOT_TOKEN (in .dev.vars or env).");
  process.exit(1);
}

const global = process.argv.includes("--global");
const guild = process.env.DISCORD_TEST_GUILD_ID;
if (!global && !/^\d+$/.test(guild ?? "")) {
  console.error("Set DISCORD_TEST_GUILD_ID for testing or pass --global explicitly.");
  process.exit(1);
}
const scope = global ? { integration_types: [0], contexts: [0] } : {};
const commands = [
  { name: "Translate", type: 3, ...scope },
  {
    name: "translate",
    type: 1,
    description: "Translate text into a target language",
    options: [
      { name: "text", description: "Text to translate", type: 3, required: true, max_length: 4000 },
      {
        name: "target",
        description: "Target language (defaults to English)",
        type: 3,
        required: false,
        max_length: 30,
      },
    ],
    ...scope,
  },
  {
    name: "language",
    type: 1,
    description: "Set your preferred translation language",
    options: [
      {
        name: "lang",
        description: "Preferred language (leave blank to pick from menu)",
        type: 3,
        required: false,
        max_length: 30,
      },
    ],
    ...scope,
  },
];

const url = new URL("https://discord.com/oauth2/authorize");
url.search = new URLSearchParams({
  client_id: APP_ID,
  integration_type: "0",
  scope: "bot applications.commands",
  permissions: String((1 << 10) | (1 << 16)), // VIEW_CHANNEL + READ_MESSAGE_HISTORY
  ...(!global && guild ? { guild_id: guild } : {}),
}).toString();
console.log("Guild installation URL", url.href);
if (!process.argv.includes("--link-only")) {
  const root = `https://discord.com/api/v10/applications/${APP_ID}`;
  const path = global ? "/commands" : `/guilds/${guild}/commands`;
  // Discord upserts a same-name, same-type command without deleting unrelated commands.
  for (const command of commands) {
    const res = await fetch(root + path, {
      method: "POST",
      headers: { Authorization: `Bot ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    if (!res.ok) throw new Error(`Could not register ${command.name} (HTTP ${res.status})`);
    console.log("Registered", command.name, global ? "globally" : "in the test guild");
  }
}
