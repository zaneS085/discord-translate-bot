CREATE TABLE IF NOT EXISTS user_prefs (
  user_id TEXT PRIMARY KEY NOT NULL,
  primary_lang TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
