# Discord 服务器翻译 Bot

Cloudflare Worker 接收服务器内的 Discord 交互。用户主动触发翻译，只有调用者可见。Bot 不监听全部消息，不需要常驻 Gateway。

- **右键消息 → Apps → Translate**。按正文判断翻译方向。启用上下文的频道由 Gemini Decision 2 在单次请求中同时完成上下文筛选和两档难度判断；未启用上下文时仅做轻量化难度判断，自动路由到常规池（Gemma 4 31B / Gemini 3.1 Flash Lite）或困难档（Gemini 3.5 Flash Lite）。
- **Translate a reply**。点击按钮后可以编辑或清空原文，填写回复草稿。目标语言留空时沿用原文语言。两者都为空时需指定语言。
- **`/translate text:… target:…`**。直接翻译草稿，默认使用第二语言。不会附带频道历史。

超长结果用 TXT 附件发送。所有回写禁用提及通知。详情见[架构与验收标准](docs/context-routing.zh-CN.md)和[离线交互示例](docs/context-routing.html)。

## 本地验证

推荐 Node.js 22.20 或更高版本。以下命令使用本地 D1 与模拟的 Discord、Gemini API 响应，不会注册命令或部署。

```sh
npm ci
npm run typecheck
npm test
npm run eval
npm run db:local
npx wrangler deploy --dry-run --outdir dist
```

复制 [.dev.vars.example](.dev.vars.example) 为 `.dev.vars` 后可用 `npm run dev`。本地开发时由 Wrangler 模拟 D1，配置真实密钥后的模型请求可能产生费用。不要将密钥、用户消息或真实测试结果提交进仓库。

## 在测试服务器启用

### 1. Discord 应用与权限

在 [Discord Developer Portal](https://discord.com/developers/applications) 为应用启用 [Guild Install](https://docs.discord.com/developers/quick-start/getting-started)，选择 `bot` 与 `applications.commands`。填好本地 `.dev.vars`。

| 变量 | 来源和用途 |
|---|---|
| `DISCORD_APP_ID`、`DISCORD_PUBLIC_KEY` | General Information 下的 Application ID 和 Public Key |
| `DISCORD_BOT_TOKEN` | Bot 页面生成，用于命令注册和经过授权的历史读取 |
| `DISCORD_TEST_GUILD_ID` | 测试服务器 ID，仅供注册脚本使用 |
| `GEMINI_API_KEY` | [Google AI Studio API 密钥](https://aistudio.google.com/apikey)（[官方 API 参考](https://aistudio.google.com/api-reference)），供两个 Gemini 模型共用；也兼容旧变量名 `LLM_API_KEY` |
| `REPLY_SECRET` | 独立随机值，建议至少 32 个随机字节。可通过密码管理器生成。轮换后旧按钮无法恢复原文 |

先运行 `npm run register -- --link-only` 获取安装链接。完成安装后执行 `npm run register`，只向测试服务器逐条注册这两个命令。准备推广到所有安装服务器时才用 `npm run register -- --global`。脚本会更新同名同类型命令，保留其他命令。完成全局注册后可在开发者工具中移除测试服务器的同名覆盖项。

### 2. 配置上下文

[wrangler.jsonc](wrangler.jsonc) 的 `CONTEXT_CHANNELS` 初始为空，仅翻译点选的正文。管理员确认频道可用后，按 `服务器ID:频道ID` 列出允许的组合，用英文逗号分隔。每个线程需单独列出。例如两个频道可填 `111:222,111:333`。生产配置变更后重新部署。

开启历史需要 [Message Content Intent](https://docs.discord.com/developers/events/gateway#message-content-intent) 和 Discord 可能要求的批准。Bot 与调用者都要拥有 [View Channel 和 Read Message History](https://docs.discord.com/developers/topics/permissions)。私有线程还会核对双方成员身份。不会去其他频道补取历史。

- 每次只读取目标消息之前的 8 条和必要时的一条直接引用。普通候选限 10 分钟内。引用可更早。每条候选最多 240 个 Unicode 码点。
- 最多 6 条候选会连同正文发送到 Google 官方 [Decisions API](https://aistudio.google.com/docs/decisions-api)（`POST https://generativelanguage.googleapis.com/v1beta/decisions`，模型 `gemini-decision-2`）。当配置了 `LLM_HARD_MODEL` 时，同一次请求会顺带评估一个 `hard`（`noul`）两档难度问题；无候选上下文的翻译则发一次单问题 `hard` 请求（失败或超时自动降级常规档）。Worker 只接受预先生成的空集、单条或双条组合。
- 翻译调用 Google 官方 `generateContent` 接口，按**两档 + 长度**自动路由并在遇到 `429 / 503` 时零等待切换下一模型（单实例内存冷却，不额外写入 D1）：
  - **常规档（Standard）**：`LLM_FAST_MODEL`（默认 `gemma-4-31b-it`，高 RPD、显式设置 `thinkingLevel: "MINIMAL"` 节省 16K TPM）与 `LLM_MODEL`（默认 `gemini-3.1-flash-lite`，250K TPM）视为同质量常规池；按正文 + 选中上下文总长度是否超过 `LLM_SHORT_MAX_CHARS`（默认 `450`）自动分流（短句优先 `gemma-4-31b-it → gemini-3.1-flash-lite → gemini-3.5-flash-lite`，长句优先 `gemini-3.1-flash-lite → gemini-3.5-flash-lite → gemma-4-31b-it`）。
  - **困难档（Hard，`hard.noul >= DECISION_HARD_THRESHOLD`，默认 `0.65`）**：优先 `LLM_HARD_MODEL`（默认 `gemini-3.5-flash-lite`），遇限流按长度自动降级到常规池（短句先切 `gemma-4-31b-it`，长句先切 `gemini-3.1-flash-lite`）。
  - 将 `LLM_FAST_MODEL`、`LLM_HARD_MODEL` 留空即可退回纯单模型（`LLM_MODEL`）。
- 两个接口均通过 `x-goog-api-key` 请求头鉴权，默认指向 `https://generativelanguage.googleapis.com/v1beta`。运行日志只保留阶段、路由档位、命中模型、尝试次数、用量、耗时、计数和错误状态。

`PRIMARY_LANG` 与 `SECONDARY_LANG` 控制右键翻译的自动方向（主语言翻成第二语言，其余语言翻成主语言，可用完整英文语言名修改）。

### 3. 创建 D1 并部署

```sh
npx wrangler login
npx wrangler d1 create discord-translate
```

将返回的数据库 ID 填到 [wrangler.jsonc](wrangler.jsonc) 中已有的 `DB` 绑定，替换 `REPLACE_WITH_D1_DATABASE_ID`，避免重复添加绑定。更改 ID 后重新运行 `npm run db:local` 初始化对应的本地库。以下命令会修改远程 Cloudflare 资源。

```sh
npx wrangler d1 migrations apply DB --remote
npx wrangler secret put DISCORD_PUBLIC_KEY
npx wrangler secret put DISCORD_APP_ID
npx wrangler secret put DISCORD_BOT_TOKEN
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put REPLY_SECRET
npm run deploy
```

将 Worker 的 HTTPS 地址设为应用的 Interactions Endpoint URL，保存并通过 PING。用测试服务器验证右键翻译、回复表单和 `/translate`。应用从上游升级时不搬迁 KV，已有按钮可能显示空表单。未删除任何旧 KV 命名空间。

## 配额和故障行为

- 每人每 10 秒最多 3 次，使用 [Workers Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) 做区域级限流。若同一账户中已使用 `61734`，请为此绑定另选独立命名空间编号。
- `GUILD_DAILY_LIMIT` 默认每服务器每天 10,000 次，UTC 零点重置。按进入翻译流程的请求扣减，模型重试不重复扣减。并发请求通过 D1 原子语句计数。开启严格限额时，计数服务不可用会暂停新的翻译。设为 `0` 可关闭日限额及该项写入。
- 只有右键翻译成功后才另外保存原文和译文。写入失败仍发送译文，省略按钮。记录绑定调用者、服务器和频道，一小时后查询失效，每 15 分钟清理。点击时只读取一次，提交时以用户填入的内容为准。D1 有独立的 [Time Travel 备份窗口](https://developers.cloudflare.com/d1/reference/time-travel/)。
- [D1 额度](https://developers.cloudflare.com/d1/platform/pricing/) 按账户共享，插入、删除、索引维护和限额计数均可能产生写入。每服务器设置的日限额不保证账户可承载相同规模。

## 翻译质量评测

[评测脚本](eval/compare.ts) 内置 8 个合成场景，包括同句不同词义、跨话题、短句和提示注入。默认 `npm run eval` 仅离线验证样本。

配置 `GEMINI_API_KEY` 后，`npm run eval -- --live` 会向 Google Gemini 官方 API 发送上述样本并产生 API 费用。默认中英方向，预计 8 次判断与 32 次翻译，另计可能的重试。结果写入被 Git 忽略的 `dist/eval-时间戳/`。先盲评 `blind.json` 中打乱顺序的四份译文，再查看 `key.json`，核对 A 仅正文、B 全候选、C Decision 筛选和 D 人工筛选的对应关系、耗时和模型报告的用量。样本量较小，仅用于初轮检查。

## License

MIT · [LICENSE](LICENSE)
