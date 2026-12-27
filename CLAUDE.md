# Discord guild translation bot

See [README.md](README.md) for setup and [the design](docs/context-routing.zh-CN.md) for test cases.

- Run `npm run typecheck`, `npm test`, and `npm run eval` locally. Test traffic is intercepted in Miniflare. `npm run eval -- --live` makes paid calls to the official Google Gemini API.
- `npm run db:local` applies migrations to local D1. Never embed credentials in source or logs. Real command registration, remote migrations and deployment change external resources.
- `scripts/register.ts` upserts two guild commands in a test server by default. Global promotion requires the explicit `--global` flag.
- `src/index.ts` verifies Discord requests, handles private interactions, defers translations, displays reply modals, handles TXT attachments and runs scheduled cleanup.
- `src/discord.ts` checks installation, channel scope and access. Read only messages preceding the selected message. Private thread membership is checked for both participants.
- `src/context.ts` limits the candidate pool and removes references to messages that were dropped. `src/decision.ts` calls the official Gemini Decisions API (`/v1beta/decisions`, `gemini-decision-2`) once per nonempty pool (bundling `useful`, `evidence`, and optional two-tier `hard` noul when `LLM_HARD_MODEL` is set), or runs a lightweight `hard`-only classification when no context pool exists. Pass only validated message subsets to the translator.
- `src/translate.ts` calls the official Gemini `generateContent` API (`/v1beta/models/{model}:generateContent`) with `x-goog-api-key`. Standard tier treats `LLM_FAST_MODEL` (`gemma-4-31b-it`, with `thinkingConfig.thinkingLevel = "MINIMAL"`) and `LLM_MODEL` (`gemini-3.1-flash-lite`) as equal quality split by `LLM_SHORT_MAX_CHARS` (default 450); hard tier routes to `LLM_HARD_MODEL` (`gemini-3.5-flash-lite`) when `hard.noul >= DECISION_HARD_THRESHOLD` (default 0.65). Multi-model chains fail over immediately on 429/503/5xx with in-memory cooldowns (zero D1 writes). Preserves automatic direction based on the selected text and the reply language/script contract. A blank form context must stay blank. Do not fetch history during reply submission.
- `src/storage.ts` uses D1 for scoped one-hour records and optional atomic guild quotas. No KV, stored history, shared translation cache or automatic channel listener.
- Keep output ephemeral and disable mention parsing on all webhook edits. Log metrics and error status only. Keep the tests offline.
