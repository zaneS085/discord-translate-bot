# Discord guild translation bot

See [README.md](README.md) for setup and [the design](docs/context-routing.zh-CN.md) for test cases.

- Run `npm run typecheck`, `npm test`, and `npm run eval` locally. Test traffic is intercepted in Miniflare. `npm run eval -- --live` is a paid OpenRouter evaluation.
- `npm run db:local` applies migrations to local D1. Never embed credentials in source or logs. Real command registration, remote migrations and deployment change external resources.
- `scripts/register.ts` upserts two guild commands in a test server by default. Global promotion requires the explicit `--global` flag.
- `src/index.ts` verifies Discord requests, handles private interactions, defers translations, displays reply modals, handles TXT attachments and runs scheduled cleanup.
- `src/discord.ts` checks installation, channel scope and access. Read only messages preceding the selected message. Private thread membership is checked for both participants.
- `src/context.ts` limits the candidate pool and removes references to messages that were dropped. `src/decision.ts` uses OpenRouter Decisions once per nonempty pool. Pass only validated message subsets to the translator.
- `src/translate.ts` preserves automatic direction based on the selected text and the reply language/script contract. A blank form context must stay blank. Do not fetch history during reply submission.
- `src/storage.ts` uses D1 for scoped one-hour records and optional atomic guild quotas. No KV, stored history, shared translation cache or automatic channel listener.
- Keep output ephemeral and disable mention parsing on all webhook edits. Log metrics and error status only. Keep the tests offline.
