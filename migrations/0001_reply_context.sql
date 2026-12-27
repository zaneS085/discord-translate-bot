CREATE TABLE reply_context (
  id TEXT PRIMARY KEY NOT NULL,
  original TEXT NOT NULL,
  translation TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A single counter per active guild, reset lazily on the first request of a UTC day.
CREATE TABLE guild_usage (
  guild TEXT PRIMARY KEY NOT NULL,
  day INTEGER NOT NULL,
  used INTEGER NOT NULL
);
