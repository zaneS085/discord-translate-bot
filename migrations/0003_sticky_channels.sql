CREATE TABLE IF NOT EXISTS sticky_channels (
  channel_id TEXT PRIMARY KEY NOT NULL,
  guild_id TEXT NOT NULL,
  message_id TEXT,
  updated_at INTEGER NOT NULL
);
